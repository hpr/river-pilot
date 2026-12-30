//! What an account's owner sets about buying credits: a monthly limit,
//! automatic reload, and refund requests. [`crate::provider_billing`] reads
//! their state with the rest of the account.

use anyhow::{Context, Result, bail, ensure};
use reqwest::{Method, StatusCode};
use serde::{Deserialize, Deserializer, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use tracing::debug;

use crate::{
    app::Core,
    provider::{Billing, Preset},
    provider_billing::{Refused, post_redirect, sanitize_text, send_billing_json},
};

/// The backend methods [`call`] answers. Each changes the account or opens a page that can.
pub(crate) const METHODS: [&str; 4] = [
    "provider_billing_set_spend_limit",
    "provider_billing_auto_reload_setup",
    "provider_billing_set_auto_reload",
    "provider_billing_request_refund",
];

const MICRO_USD_PER_CENT: i64 = 10_000;
const MAX_NOTE_CHARS: usize = 500;

/// The cap on credit purchases in a UTC month, before tax.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all(serialize = "camelCase", deserialize = "snake_case"))]
pub struct BillingSpendLimit {
    /// Null for none. Where the service leaves it out it is not known, which is not the same,
    /// so none of this is taken.
    #[serde(deserialize_with = "Option::deserialize")]
    pub monthly_limit_micro_usd: Option<i64>,
    pub month_spent_micro_usd: i64,
    pub remaining_micro_usd: Option<i64>,
    pub resets_at_ms: i64,
}

/// Only `enabled` has to be readable: whatever else is not, an account that is
/// being charged keeps the switch that stops it.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all(serialize = "camelCase", deserialize = "snake_case"))]
pub struct BillingAutoReload {
    /// Whether the account may turn it on. One that has it on can always turn it off.
    #[serde(default, deserialize_with = "or_default")]
    pub eligible: bool,
    pub enabled: bool,
    /// Goes up with every change to it or its card.
    #[serde(default, deserialize_with = "lenient")]
    pub revision: Option<u64>,
    #[serde(default, deserialize_with = "lenient")]
    pub threshold_micro_usd: Option<i64>,
    #[serde(default, deserialize_with = "lenient")]
    pub reload_amount_micro_usd: Option<i64>,
    #[serde(default, deserialize_with = "lenient")]
    pub card: Option<BillingCard>,
    #[serde(default, deserialize_with = "text")]
    pub paused_reason: Option<String>,
    #[serde(default, deserialize_with = "or_default")]
    pub consecutive_failures: u32,
    #[serde(default, deserialize_with = "lenient")]
    pub next_attempt_at_ms: Option<i64>,
    #[serde(default, deserialize_with = "or_default")]
    pub in_flight_reload: bool,
    /// Here whenever `eligible` is true.
    #[serde(default, deserialize_with = "lenient")]
    pub limits: Option<BillingAutoReloadLimits>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all(serialize = "camelCase", deserialize = "snake_case"))]
pub struct BillingAutoReloadLimits {
    pub min_threshold_micro_usd: i64,
    pub min_reload_micro_usd: i64,
    pub max_reload_micro_usd: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all(serialize = "camelCase", deserialize = "snake_case"))]
pub struct BillingCard {
    #[serde(default, deserialize_with = "text")]
    pub brand: Option<String>,
    #[serde(default, deserialize_with = "text")]
    pub last4: Option<String>,
    pub exp_month: Option<u32>,
    pub exp_year: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all(serialize = "camelCase", deserialize = "snake_case"))]
pub struct BillingRefundSummary {
    pub enabled: bool,
    pub eligible: bool,
    pub refundable_micro_usd: i64,
    pub min_refund_micro_usd: i64,
    pub open_request: Option<BillingRefundRequest>,
    /// How the last request ended. An older service has none.
    pub latest_result: Option<BillingRefundResult>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all(serialize = "camelCase", deserialize = "snake_case"))]
pub struct BillingRefundRequest {
    pub requested_micro_usd: i64,
    pub created_at_ms: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all(serialize = "camelCase", deserialize = "snake_case"))]
pub struct BillingRefundResult {
    pub requested_micro_usd: i64,
    pub status: String,
    pub resolved_at_ms: i64,
    /// What staff wrote for the customer to read.
    #[serde(default, deserialize_with = "text")]
    pub customer_message: Option<String>,
}

/// Where the service sells credits. One it does not send, or that cannot be
/// read, blocks nothing: the service itself refuses a purchase it won't take.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all(serialize = "camelCase", deserialize = "snake_case"))]
pub struct BillingCountryGate {
    pub enforced: bool,
    pub allowed: bool,
    /// Why not: `country_unavailable` while the service cannot tell the country.
    #[serde(
        default,
        deserialize_with = "text",
        skip_serializing_if = "Option::is_none"
    )]
    pub reason: Option<String>,
}

fn text<'de, D: Deserializer<'de>>(input: D) -> Result<Option<String>, D::Error> {
    Ok(Value::deserialize(input)?.as_str().and_then(sanitize_text))
}

/// Reads an optional part of the account, and none for one that is malformed,
/// so that it costs its own control and not the plan and balance beside it.
pub(crate) fn lenient<'de, D: Deserializer<'de>, T: DeserializeOwned>(
    input: D,
) -> Result<Option<T>, D::Error> {
    let part = Value::deserialize(input)?;
    if part.is_null() {
        return Ok(None);
    }
    Ok(serde_json::from_value(part)
        .inspect_err(|error| {
            let part = std::any::type_name::<T>();
            debug!(%error, part, "billing account part skipped");
        })
        .ok())
}

fn or_default<'de, D: Deserializer<'de>, T: DeserializeOwned + Default>(
    input: D,
) -> Result<T, D::Error> {
    Ok(lenient(input)?.unwrap_or_default())
}

pub(crate) async fn call(
    core: &Core,
    method: &str,
    account: &str,
    params: &Value,
) -> Result<Value> {
    call_in(core, crate::provider::presets(), method, account, params).await
}

pub(crate) async fn call_in(
    core: &Core,
    presets: &[Preset],
    method: &str,
    account: &str,
    params: &Value,
) -> Result<Value> {
    let sign_in = params["signIn"].as_u64().context("takes signIn")?;
    if method == "provider_billing_auto_reload_setup" {
        let page = post_redirect(
            core,
            presets,
            account,
            sign_in,
            |b, _| Ok(b.auto_reload_setup_url.clone()),
            json!({}),
            "opening card setup",
            refusal,
        )
        .await?;
        return Ok(json!(page));
    }
    let (verb, url, body, action): (_, fn(&Billing) -> &String, _, _) = match method {
        "provider_billing_set_spend_limit" => (
            Method::PUT,
            |b| &b.spend_limit_url,
            json!({ "monthly_limit_micro_usd": match params.get("monthlyLimitMicroUsd") {
                Some(Value::Null) => None,
                _ => Some(whole_cents(params, "monthlyLimitMicroUsd")?),
            } }),
            "changing the monthly spend limit",
        ),
        "provider_billing_set_auto_reload" => (
            Method::PUT,
            |b| &b.auto_reload_url,
            match params["enabled"].as_bool().context("takes enabled")? {
                false => json!({ "enabled": false }),
                true => {
                    // Only the person who read what it charges can agree to it.
                    ensure!(
                        params["consentAccepted"] == true,
                        "Turning on automatic reload takes your agreement to its charges"
                    );
                    json!({
                        "enabled": true,
                        "threshold_micro_usd": whole_cents(params, "thresholdMicroUsd")?,
                        "reload_amount_micro_usd": whole_cents(params, "reloadAmountMicroUsd")?,
                        "monthly_limit_micro_usd": whole_cents(params, "monthlyLimitMicroUsd")?,
                        "consent_accepted": true,
                        "charge_immediately": params["chargeImmediately"] == true,
                    })
                }
            },
            "changing automatic reload",
        ),
        "provider_billing_request_refund" => {
            let note = params["note"].as_str().unwrap_or_default().trim();
            ensure!(
                note.chars().count() <= MAX_NOTE_CHARS,
                "A refund note can have at most {MAX_NOTE_CHARS} characters"
            );
            (
                Method::POST,
                |b| &b.refund_requests_url,
                json!({
                    "requested_micro_usd": whole_cents(params, "requestedMicroUsd")?,
                    "note": (!note.is_empty()).then_some(note),
                }),
                "requesting a refund",
            )
        }
        _ => bail!("Unknown billing method {method}"),
    };
    let mut headers = Vec::new();
    let turning = method == "provider_billing_set_auto_reload";
    if turning && body["enabled"] == true {
        // The service takes this only while nothing has changed since the owner agreed. So of two
        // tries one at most is taken, and a late one never undoes turning it off, which itself
        // names nothing: it always works.
        let agreed = params["revision"].as_u64().context("takes revision")?;
        headers.push(("If-Match", format!("\"{agreed}\"")));
        if body["charge_immediately"] == true {
            headers.push(("Idempotency-Key", uuid::Uuid::new_v4().to_string()));
        }
    }
    let sent = send_billing_json(
        core,
        presets,
        account,
        sign_in,
        verb,
        |b, _| Ok(url(b).clone()),
        body,
        action,
        refusal,
        &headers,
    )
    .await;
    // The window tells this from no answer, after which it may be turned on, or off, all the same.
    if turning
        && let Err(error) = &sent
        && error.is::<Refused>()
    {
        return Ok(json!({ "refused": error.to_string() }));
    }
    // The window tells by it which is newer: this answer, or what it has read since.
    Ok(match sent?["revision"].as_u64() {
        Some(revision) => json!({ "revision": revision }),
        None => json!({}),
    })
}

fn whole_cents(params: &Value, key: &str) -> Result<i64> {
    params[key]
        .as_i64()
        .filter(|amount| *amount > 0 && amount % MICRO_USD_PER_CENT == 0)
        .with_context(|| format!("takes {key}, a positive amount in whole cents"))
}

/// A refusal in the reader's words, where the service's name its own fields.
fn refusal(code: &str, _: StatusCode) -> Option<&'static str> {
    Some(match code {
        "open_request_exists" => "You already have a refund request open.",
        "refund_request_rate_limited" => {
            "You’ve sent too many refund requests in the last 30 days. Try again later."
        }
        "no_refundable_balance" | "amount_exceeds_refundable_balance" => {
            "The amount that can be refunded has changed. Refresh and try again."
        }
        "amount_below_minimum" => "That’s less than the smallest amount that can be refunded.",
        "account_disputed" => {
            "Refund requests aren’t available while a payment is disputed. Contact support."
        }
        "monthly_limit_required" => {
            "Automatic reload needs a monthly spend limit. Turn it off before you remove the limit."
        }
        "monthly_limit_below_reload_amount" => {
            "Your monthly spend limit must be at least the amount of one reload."
        }
        "auto_reload_changed" => {
            "Automatic reload or its card has changed since you opened this. Check it, then try again."
        }
        "payment_method_required" => "Add a card before you turn on automatic reload.",
        "auto_reload_not_eligible" => "Automatic reload isn’t available for this account.",
        "billing_frozen" => "Billing is currently paused on this account. Contact support.",
        "invalid_amount" => "That amount can’t be used here. Refresh and try again.",
        "billing_upstream_error" => {
            "The payment service couldn’t complete that. Try again, or contact support."
        }
        "rollback_in_progress"
        | "rollout_in_progress"
        | "unavailable"
        | "billing_unavailable"
        | "billing_upstream_indeterminate" => {
            "Billing is briefly unavailable. Try again in a few minutes."
        }
        _ => return None,
    })
}
