//! Tests for the monthly limit, automatic reload and refund requests
//! (`crate::provider_billing_controls`), against a stand-in billing service.

use std::sync::{Arc, Mutex};

use anyhow::Result;
use axum::{
    Json, Router,
    body::Bytes,
    extract::State,
    http::{Method, StatusCode, Uri},
    response::IntoResponse,
    routing::post,
};
use serde_json::{Value, json};

use crate::{
    action::Actor,
    app::Core,
    provider::Preset,
    provider_billing::{checkout_topup_in, read_all_in},
    provider_billing_controls::{METHODS, call_in},
    provider_billing_tests::{billing_preset, core_for_billing},
};

const LIMIT: &str = "provider_billing_set_spend_limit";
const SETUP: &str = "provider_billing_auto_reload_setup";
const RELOAD: &str = "provider_billing_set_auto_reload";
const REFUND: &str = "provider_billing_request_refund";

/// Its account, what it answers a change with, and the changes it was sent.
struct Service {
    account: Value,
    answer: (StatusCode, Value),
    changes: Vec<(String, Value)>,
    /// The revision and the key each change named.
    named: Vec<[Option<String>; 2]>,
    /// What goes wrong with the next change.
    fault: Option<Fault>,
    /// Once set, automatic reload is turned on only from the revision it is at.
    reload: Option<Reload>,
}

#[derive(Clone, Copy, PartialEq)]
enum Fault {
    /// The sign-in's token has expired, so the change is not looked at.
    Expired,
    /// The change is made, and the answer lost on its way back.
    Lost,
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Reload {
    revision: u64,
    enabled: bool,
    charges: u32,
}

impl Service {
    /// Turns automatic reload on or off as the service does.
    fn turn(&mut self, body: &Value, named: &[Option<String>; 2]) -> Option<(StatusCode, Value)> {
        let reload = self.reload.as_mut()?;
        let enabled = body["enabled"] == true;
        if enabled && named[0] != Some(format!("\"{}\"", reload.revision)) {
            let error = json!({ "code": "auto_reload_changed", "message": "revision moved on" });
            return Some((StatusCode::CONFLICT, json!({ "error": error })));
        }
        reload.revision += 1;
        reload.enabled = enabled;
        reload.charges += u32::from(body["charge_immediately"] == true);
        Some((
            StatusCode::OK,
            json!({ "enabled": enabled, "revision": reload.revision }),
        ))
    }
}

struct Fixture {
    _root: tempfile::TempDir,
    core: Core,
    presets: Vec<Preset>,
    service: Arc<Mutex<Service>>,
}

impl Fixture {
    async fn new() -> Result<Self> {
        let service = Arc::new(Mutex::new(Service {
            account: account(),
            answer: (StatusCode::OK, json!({})),
            changes: Vec::new(),
            named: Vec::new(),
            fault: None,
            reload: None,
        }));
        let app = Router::new()
            .route(
                "/oauth/token",
                post(|| async {
                    Json(json!({
                        "access_token": "renewed",
                        "refresh_token": "renewed-refresh",
                        "token_type": "Bearer",
                        "expires_in": 3600
                    }))
                }),
            )
            .fallback(
                |State(service): State<Arc<Mutex<Service>>>,
                 method: Method,
                 uri: Uri,
                 headers: axum::http::HeaderMap,
                 body: Bytes| async move {
                    let mut service = service.lock().unwrap();
                    if method == Method::GET {
                        return Json(service.account.clone()).into_response();
                    }
                    let named = ["if-match", "idempotency-key"].map(|name| {
                        let value = headers.get(name)?;
                        Some(value.to_str().unwrap().to_owned())
                    });
                    let body: Value = serde_json::from_slice(&body).unwrap();
                    service.named.push(named.clone());
                    service
                        .changes
                        .push((format!("{method} {}", uri.path()), body.clone()));
                    let fault = service.fault.take();
                    if fault == Some(Fault::Expired) {
                        let rejected = [("www-authenticate", r#"Bearer error="invalid_token""#)];
                        return (StatusCode::UNAUTHORIZED, rejected, Json(json!({})))
                            .into_response();
                    }
                    let turned = service.turn(&body, &named);
                    let (status, answer) = turned.unwrap_or_else(|| service.answer.clone());
                    if fault == Some(Fault::Lost) {
                        let cut = Err::<Bytes, _>(std::io::Error::other("connection closed"));
                        let cut = futures_util::stream::iter([cut]);
                        return axum::body::Body::from_stream(cut).into_response();
                    }
                    (status, Json(answer)).into_response()
                },
            )
            .with_state(service.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let origin = format!("http://{}", listener.local_addr()?);
        tokio::spawn(async move { axum::serve(listener, app).await });
        let root = tempfile::tempdir()?;
        let presets = vec![billing_preset(&origin)];
        let core = core_for_billing(root.path(), &presets[0], true);
        Ok(Self {
            _root: root,
            core,
            presets,
            service,
        })
    }

    /// The account's billing as the window reads it, or null when it has none to show.
    async fn read(&self) -> Value {
        let read = json!(read_all_in(&self.core, &self.presets).await);
        assert!(read.get("transient").is_none(), "{read}");
        read["billing"][0].clone()
    }

    async fn call(&self, method: &str, mut params: Value) -> Result<Value> {
        if params.get("signIn").is_none() {
            params["signIn"] = self.read().await["signIn"].clone();
        }
        call_in(&self.core, &self.presets, method, "hosted", &params).await
    }

    fn answer(&self, status: StatusCode, body: Value) {
        self.service.lock().unwrap().answer = (status, body);
    }

    fn changes(&self) -> Vec<(String, Value)> {
        std::mem::take(&mut self.service.lock().unwrap().changes)
    }
}

fn account() -> Value {
    json!({
        "stripe_enabled": true,
        "payg_eligible": true,
        "has_billing_history": true,
        "billing_controls_enabled": true,
        "plan": { "plan_id": "free", "display_name": "Free", "price_kind": "free" },
        "wallet": {
            "balance_micro_usd": 20_000_000,
            "purchased_balance_micro_usd": 15_000_000,
            "has_purchased_credits": true,
            "overage_paused": false
        },
        "spend_limit": {
            "monthly_limit_micro_usd": 100_000_000,
            "month_spent_micro_usd": 25_000_000,
            "remaining_micro_usd": 75_000_000,
            "resets_at_ms": 1_798_761_600_000_i64
        },
        "auto_reload": {
            "eligible": true,
            "revision": 41,
            "enabled": false,
            "threshold_micro_usd": null,
            "reload_amount_micro_usd": null,
            "card": { "brand": "visa", "last4": "4242", "exp_month": 8, "exp_year": 2028 },
            "paused_reason": "payment_failed",
            "consecutive_failures": 3,
            "next_attempt_at_ms": null,
            "in_flight_reload": false,
            "consented_at_ms": null,
            "consent_version": null,
            "limits": {
                "min_threshold_micro_usd": 1_000_000,
                "min_reload_micro_usd": 10_000_000,
                "max_reload_micro_usd": 500_000_000,
                "cooldown_secs": 900,
                "max_reloads_per_24h": 3
            }
        },
        "refund_summary": {
            "enabled": true,
            "eligible": true,
            "refundable_micro_usd": 15_000_000,
            "min_refund_micro_usd": 1_000_000,
            "open_request": null,
            "latest_result": {
                "id": "3f1c0f0e-0000-4000-8000-000000000000",
                "requested_micro_usd": 5_000_000,
                "status": "declined",
                "resolved_at_ms": 1_798_000_000_000_i64,
                "customer_message": "  Your bank is already returning this payment. "
            }
        },
        "billing_country_gate": {
            "enforced": true, "allowed": false, "allowed_countries": ["US"],
            "reason": "country_not_supported"
        }
    })
}

#[tokio::test]
async fn reads_what_the_owner_can_set_with_the_rest_of_the_account() -> Result<()> {
    let hosted = Fixture::new().await?;
    let billing = hosted.read().await;
    assert_eq!(
        billing["credits"],
        json!({
            "balanceMicroUsd": 20_000_000,
            "purchasedBalanceMicroUsd": 15_000_000,
            "hasPurchasedCredits": true,
            "overagePaused": false
        })
    );
    assert_eq!(billing["hasBillingHistory"], true);
    assert_eq!(billing["billingControlsEnabled"], true);
    assert_eq!(
        billing["spendLimit"],
        json!({
            "monthlyLimitMicroUsd": 100_000_000,
            "monthSpentMicroUsd": 25_000_000,
            "remainingMicroUsd": 75_000_000,
            "resetsAtMs": 1_798_761_600_000_i64
        })
    );
    assert_eq!(
        billing["autoReload"],
        json!({
            "revision": 41,
            "eligible": true,
            "enabled": false,
            "thresholdMicroUsd": null,
            "reloadAmountMicroUsd": null,
            "card": { "brand": "visa", "last4": "4242", "expMonth": 8, "expYear": 2028 },
            "pausedReason": "payment_failed",
            "consecutiveFailures": 3,
            "nextAttemptAtMs": null,
            "inFlightReload": false,
            "limits": {
                "minThresholdMicroUsd": 1_000_000,
                "minReloadMicroUsd": 10_000_000,
                "maxReloadMicroUsd": 500_000_000
            }
        })
    );
    assert_eq!(
        billing["refundSummary"],
        json!({
            "enabled": true,
            "eligible": true,
            "refundableMicroUsd": 15_000_000,
            "minRefundMicroUsd": 1_000_000,
            "openRequest": null,
            "latestResult": {
                "requestedMicroUsd": 5_000_000,
                "status": "declined",
                "resolvedAtMs": 1_798_000_000_000_i64,
                "customerMessage": "Your bank is already returning this payment."
            }
        })
    );
    assert_eq!(
        billing["billingCountryGate"],
        json!({ "enforced": true, "allowed": false, "reason": "country_not_supported" })
    );
    Ok(())
}

#[tokio::test]
async fn a_part_missing_or_malformed_costs_only_itself() -> Result<()> {
    let hosted = Fixture::new().await?;
    const PARTS: [&str; 6] = [
        "billing_controls_enabled",
        "spend_limit",
        "auto_reload",
        "refund_summary",
        "billing_country_gate",
        "has_billing_history",
    ];
    const SHOWN: [&str; 6] = [
        "billingControlsEnabled",
        "spendLimit",
        "autoReload",
        "refundSummary",
        "billingCountryGate",
        "hasBillingHistory",
    ];
    for (part, shown) in PARTS.iter().zip(SHOWN) {
        for bad in [
            None,
            Some(json!("soon")),
            Some(json!({ "enforced": "yes" })),
        ] {
            let mut changed = account();
            match bad.clone() {
                Some(bad) => changed[part] = bad,
                None => drop(changed.as_object_mut().unwrap().remove(*part)),
            }
            hosted.service.lock().unwrap().account = changed;
            let billing = hosted.read().await;
            assert!(billing.get(shown).is_none(), "{part} {bad:?}: {billing}");
            for other in SHOWN.iter().filter(|other| **other != shown) {
                assert!(billing.get(other).is_some(), "{part} {bad:?} cost {other}");
            }
            assert_eq!(billing["credits"]["balanceMicroUsd"], 20_000_000);
        }
    }
    let mut bad = account();
    bad["wallet"]["purchased_balance_micro_usd"] = json!("15");
    bad["wallet"]["has_purchased_credits"] = json!("yes");
    hosted.service.lock().unwrap().account = bad;
    assert_eq!(
        hosted.read().await["credits"],
        json!({ "balanceMicroUsd": 20_000_000, "overagePaused": false })
    );
    // An older service sends the whole balance alone.
    let mut older = account();
    older["wallet"] = json!({ "balance_micro_usd": 20_000_000, "overage_paused": true });
    hosted.service.lock().unwrap().account = older;
    assert_eq!(
        hosted.read().await["credits"],
        json!({ "balanceMicroUsd": 20_000_000, "overagePaused": true })
    );
    Ok(())
}

#[tokio::test]
async fn a_control_the_preset_cannot_change_is_not_offered() -> Result<()> {
    let mut hosted = Fixture::new().await?;
    let billing = hosted.presets[0].billing.as_mut().unwrap();
    billing.auto_reload_setup_url.clear();
    // With nowhere to save a card, it can still be turned off.
    assert_eq!(hosted.read().await["autoReload"]["eligible"], false);
    let billing = hosted.presets[0].billing.as_mut().unwrap();
    billing.spend_limit_url.clear();
    billing.auto_reload_url.clear();
    billing.refund_requests_url.clear();
    let read = hosted.read().await;
    for shown in ["spendLimit", "autoReload", "refundSummary"] {
        assert!(read.get(shown).is_none(), "{shown}: {read}");
    }
    let refused = hosted
        .call(LIMIT, json!({ "monthlyLimitMicroUsd": null }))
        .await
        .unwrap_err()
        .to_string();
    assert!(refused.contains("not configured"), "{refused}");
    assert_eq!(hosted.changes(), []);
    Ok(())
}

#[tokio::test]
async fn automatic_reload_left_on_stays_in_reach_with_nothing_else_to_show() -> Result<()> {
    let hosted = Fixture::new().await?;
    let mut bare = account();
    bare["stripe_enabled"] = json!(false);
    bare["plan"] = Value::Null;
    bare["wallet"] = json!({ "balance_micro_usd": 0 });
    hosted.service.lock().unwrap().account = bare.clone();
    assert_eq!(hosted.read().await, Value::Null);
    bare["auto_reload"]["enabled"] = json!(true);
    hosted.service.lock().unwrap().account = bare;
    assert_eq!(hosted.read().await["autoReload"]["enabled"], true);
    Ok(())
}

#[tokio::test]
async fn a_monthly_limit_left_out_is_unknown_and_not_none() -> Result<()> {
    let hosted = Fixture::new().await?;
    let mut changed = account();
    changed["spend_limit"]["monthly_limit_micro_usd"] = Value::Null;
    hosted.service.lock().unwrap().account = changed.clone();
    let limit = hosted.read().await["spendLimit"].clone();
    assert_eq!(limit["monthlyLimitMicroUsd"], Value::Null);
    assert_eq!(
        limit["monthSpentMicroUsd"],
        account()["spend_limit"]["month_spent_micro_usd"]
    );
    let limit = changed["spend_limit"].as_object_mut().unwrap();
    limit.remove("monthly_limit_micro_usd");
    hosted.service.lock().unwrap().account = changed;
    assert!(hosted.read().await.get("spendLimit").is_none());
    Ok(())
}

#[tokio::test]
async fn automatic_reload_that_is_on_can_be_turned_off_whatever_else_is_unreadable() -> Result<()> {
    let hosted = Fixture::new().await?;
    let mut on = account();
    on["auto_reload"]["enabled"] = json!(true);
    for (field, bad) in [
        ("eligible", json!("yes")),
        ("threshold_micro_usd", json!("10")),
        ("card", json!("visa")),
        ("paused_reason", json!(7)),
        ("consecutive_failures", json!(-1)),
        ("in_flight_reload", Value::Null),
        ("limits", Value::Null),
        ("limits", json!({ "min_reload_micro_usd": 10_000_000 })),
    ] {
        let mut changed = on.clone();
        changed["auto_reload"][field] = bad.clone();
        hosted.service.lock().unwrap().account = changed;
        let reload = hosted.read().await["autoReload"].clone();
        assert_eq!(reload["enabled"], true, "{field} {bad}");
        // Without its limits there is nothing to turn it on, or change it, with.
        let offered = !matches!(field, "eligible" | "limits");
        assert_eq!(reload["eligible"], offered, "{field} {bad}");
    }
    on["auto_reload"] = json!({ "enabled": true });
    hosted.service.lock().unwrap().account = on;
    assert_eq!(hosted.read().await["autoReload"]["enabled"], true);
    Ok(())
}

#[tokio::test]
async fn sends_each_change_as_the_service_takes_it() -> Result<()> {
    let hosted = Fixture::new().await?;
    let on = json!({
        "enabled": true,
        "thresholdMicroUsd": 10_000_000,
        "reloadAmountMicroUsd": 25_000_000,
        "monthlyLimitMicroUsd": 100_000_000,
        "consentAccepted": true,
        "revision": 41
    });
    let charge = |now: Value| {
        let mut on = on.clone();
        on["chargeImmediately"] = now;
        on
    };
    let sent_on = |now: bool| {
        json!({
            "enabled": true,
            "threshold_micro_usd": 10_000_000,
            "reload_amount_micro_usd": 25_000_000,
            "monthly_limit_micro_usd": 100_000_000,
            "consent_accepted": true,
            "charge_immediately": now
        })
    };
    let (limit, reload, refunds) = (
        "PUT /billing/v1/spend-limit",
        "PUT /billing/v1/auto-reload",
        "POST /billing/v1/credits/refund-requests",
    );
    for (method, params, request, body) in [
        (
            LIMIT,
            json!({ "monthlyLimitMicroUsd": 50_000_000 }),
            limit,
            json!({ "monthly_limit_micro_usd": 50_000_000 }),
        ),
        (
            LIMIT,
            json!({ "monthlyLimitMicroUsd": null }),
            limit,
            json!({ "monthly_limit_micro_usd": null }),
        ),
        (RELOAD, on.clone(), reload, sent_on(false)),
        (RELOAD, charge(json!(false)), reload, sent_on(false)),
        (RELOAD, charge(json!("true")), reload, sent_on(false)),
        (RELOAD, charge(json!(true)), reload, sent_on(true)),
        // Turning it off takes nothing else, whatever comes with it.
        (
            RELOAD,
            json!({ "enabled": false, "chargeImmediately": true }),
            reload,
            json!({ "enabled": false }),
        ),
        (
            REFUND,
            json!({ "requestedMicroUsd": 15_000_000, "note": "  Bought by mistake " }),
            refunds,
            json!({ "requested_micro_usd": 15_000_000, "note": "Bought by mistake" }),
        ),
        (
            REFUND,
            json!({ "requestedMicroUsd": 1_230_000, "note": " " }),
            refunds,
            json!({ "requested_micro_usd": 1_230_000, "note": null }),
        ),
    ] {
        assert_eq!(hosted.call(method, params).await?, json!({}));
        assert_eq!(hosted.changes(), [(request.to_owned(), body)]);
    }
    hosted.answer(
        StatusCode::OK,
        json!({ "monthly_limit_micro_usd": null, "revision": 43 }),
    );
    assert_eq!(
        hosted
            .call(LIMIT, json!({ "monthlyLimitMicroUsd": null }))
            .await?,
        json!({ "revision": 43 })
    );
    hosted.changes();

    hosted.answer(
        StatusCode::OK,
        json!({ "url": "https://checkout.example.com/setup/1" }),
    );
    assert_eq!(
        hosted.call(SETUP, json!({})).await?,
        json!({ "url": "https://checkout.example.com/setup/1" })
    );
    assert_eq!(
        hosted.changes(),
        [("POST /billing/v1/auto-reload/setup".to_owned(), json!({}))]
    );
    hosted.answer(
        StatusCode::OK,
        json!({ "url": "http://checkout.example.com" }),
    );
    let unsafe_page = hosted.call(SETUP, json!({})).await.unwrap_err().to_string();
    assert!(unsafe_page.contains("unsafe redirect"), "{unsafe_page}");
    Ok(())
}

#[tokio::test]
async fn turning_on_names_what_was_agreed_to_and_nothing_stops_turning_off() -> Result<()> {
    let hosted = Fixture::new().await?;
    let named = || hosted.service.lock().unwrap().named.pop().unwrap();
    // What its owner saw, though the account has moved on since.
    let on = |charge: bool| {
        json!({
            "enabled": true,
            "thresholdMicroUsd": 10_000_000,
            "reloadAmountMicroUsd": 25_000_000,
            "monthlyLimitMicroUsd": 100_000_000,
            "consentAccepted": true,
            "chargeImmediately": charge,
            "revision": 40
        })
    };
    let seen = Some("\"40\"".to_owned());
    hosted.call(RELOAD, on(false)).await?;
    assert_eq!(named(), [seen.clone(), None]);
    hosted.call(RELOAD, on(true)).await?;
    let [revision, first] = named();
    assert_eq!(revision, seen);
    hosted.call(RELOAD, on(true)).await?;
    let [revision, second] = named();
    assert_eq!(revision, seen);
    assert!(first.is_some() && second.is_some() && first != second);

    let off = json!({ "enabled": false, "chargeImmediately": true, "revision": 40 });
    hosted.call(RELOAD, off).await?;
    assert_eq!(named(), [None, None]);

    hosted.answer(
        StatusCode::CONFLICT,
        json!({ "error": { "code": "auto_reload_changed", "message": "revision moved on" } }),
    );
    assert_eq!(
        hosted.call(RELOAD, on(true)).await?,
        json!({ "refused": "Automatic reload or its card has changed since you opened this. Check it, then try again." })
    );
    // One that never left is known as well, and one that may have been taken is an error.
    let mut presets = hosted.presets.clone();
    presets[0].billing.as_mut().unwrap().auto_reload_url = "http://127.0.0.1:1/".into();
    let mut unsent = on(true);
    unsent["signIn"] = hosted.read().await["signIn"].clone();
    assert_eq!(
        call_in(&hosted.core, &presets, RELOAD, "hosted", &unsent).await?,
        json!({ "refused": "Couldn’t reach billing. Check your connection, then try again." })
    );
    // The same goes for turning it off, which is then known to be on still.
    let mut unsent_off = json!({ "enabled": false });
    unsent_off["signIn"] = unsent["signIn"].clone();
    assert_eq!(
        call_in(&hosted.core, &presets, RELOAD, "hosted", &unsent_off).await?,
        json!({ "refused": "Couldn’t reach billing. Check your connection, then try again." })
    );
    hosted.answer(StatusCode::NOT_FOUND, json!("nothing here"));
    for change in [on(true), json!({ "enabled": false })] {
        let refused = hosted.call(RELOAD, change).await?;
        assert!(refused["refused"].is_string(), "{refused}");
    }
    // The service fails with its own code even when saving the change is what failed.
    let unavailable = json!({ "error": { "code": "unavailable", "message": "try again" } });
    for (status, answer) in [
        (StatusCode::BAD_GATEWAY, json!("upstream")),
        (StatusCode::REQUEST_TIMEOUT, json!("upstream")),
        (StatusCode::SERVICE_UNAVAILABLE, unavailable),
    ] {
        hosted.answer(status, answer);
        for change in [on(true), json!({ "enabled": false })] {
            let answered = hosted.call(RELOAD, change).await;
            assert!(answered.is_err(), "{status}");
        }
    }

    // Cut off once it was sent, before any answer or in the middle of one.
    for answer in ["", "HTTP/1.1 200 OK\r\ncontent-length: 9\r\n\r\n{"] {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        presets[0].billing.as_mut().unwrap().auto_reload_url =
            format!("http://{}/", listener.local_addr()?);
        let hang_up = async {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let (mut stream, _) = listener.accept().await.unwrap();
            assert!(stream.read(&mut [0; 4096]).await.unwrap() > 0);
            stream.write_all(answer.as_bytes()).await.unwrap();
        };
        let (cut, ()) = tokio::join!(
            call_in(&hosted.core, &presets, RELOAD, "hosted", &unsent),
            hang_up
        );
        let cut = cut.unwrap_err().to_string();
        assert!(cut.contains("may or may not have gone through"), "{cut}");
    }
    Ok(())
}

/// Against a service that takes one turn-on from each revision.
#[tokio::test]
async fn a_charge_is_made_once_however_often_it_is_sent() -> Result<()> {
    let hosted = Fixture::new().await?;
    let sign_in = hosted.read().await["signIn"].clone();
    let charge = |revision: u64| {
        json!({
            "signIn": sign_in,
            "enabled": true,
            "thresholdMicroUsd": 10_000_000,
            "reloadAmountMicroUsd": 25_000_000,
            "monthlyLimitMicroUsd": 100_000_000,
            "consentAccepted": true,
            "chargeImmediately": true,
            "revision": revision
        })
    };
    let state = |revision, enabled, charges| Reload {
        revision,
        enabled,
        charges,
    };
    let at = || hosted.service.lock().unwrap().reload.unwrap();
    let next = |fault| hosted.service.lock().unwrap().fault = Some(fault);
    let named = || std::mem::take(&mut hosted.service.lock().unwrap().named);
    hosted.service.lock().unwrap().reload = Some(state(41, false, 0));

    // The daemon itself sends it again only when the service would not look at it, as the same.
    next(Fault::Expired);
    let answer = hosted.call(RELOAD, charge(41)).await?;
    assert_eq!(answer, json!({ "revision": 42 }));
    let sent = named();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0], sent[1]);
    assert!(sent[0][1].is_some());
    assert_eq!(at(), state(42, true, 1));

    // After no answer it does not, though the charge was made.
    hosted
        .call(RELOAD, json!({ "signIn": sign_in, "enabled": false }))
        .await?;
    named();
    next(Fault::Lost);
    let lost = hosted.call(RELOAD, charge(43)).await.unwrap_err();
    assert!(
        lost.to_string()
            .contains("may or may not have gone through"),
        "{lost}"
    );
    assert_eq!(named().len(), 1);
    assert_eq!(at(), state(44, true, 2));

    // Its owner pressing it again on the same view is refused.
    let refused = |answer: Value| {
        let why = answer["refused"].as_str().unwrap_or_default();
        assert!(why.contains("has changed since"), "{answer}");
    };
    refused(hosted.call(RELOAD, charge(43)).await?);
    assert_eq!(at(), state(44, true, 2));

    // One that arrives after it was turned off neither charges nor turns it on.
    hosted
        .call(RELOAD, json!({ "signIn": sign_in, "enabled": false }))
        .await?;
    refused(hosted.call(RELOAD, charge(43)).await?);
    refused(hosted.call(RELOAD, charge(44)).await?);
    assert_eq!(at(), state(45, false, 2));
    Ok(())
}

#[tokio::test]
async fn refuses_a_change_nobody_agreed_to_or_that_is_not_one() -> Result<()> {
    let hosted = Fixture::new().await?;
    let on = |change: Value| {
        let mut on = json!({
            "enabled": true,
            "thresholdMicroUsd": 10_000_000,
            "reloadAmountMicroUsd": 25_000_000,
            "monthlyLimitMicroUsd": 100_000_000,
            "consentAccepted": true,
            "revision": 41
        });
        for (key, value) in change.as_object().unwrap() {
            on[key] = value.clone();
        }
        on
    };
    for (method, params, why) in [
        (RELOAD, on(json!({ "consentAccepted": false })), "agreement"),
        (
            RELOAD,
            on(json!({ "consentAccepted": "true" })),
            "agreement",
        ),
        (
            RELOAD,
            on(json!({ "monthlyLimitMicroUsd": null })),
            "monthlyLimitMicroUsd",
        ),
        (
            RELOAD,
            on(json!({ "reloadAmountMicroUsd": 25_000_001 })),
            "whole cents",
        ),
        // It cannot be told from a late try without one.
        (RELOAD, on(json!({ "revision": null })), "revision"),
        (RELOAD, json!({}), "enabled"),
        // Removing the limit has to be asked for: leaving it out is a mistake.
        (LIMIT, json!({}), "monthlyLimitMicroUsd"),
        (
            LIMIT,
            json!({ "monthlyLimitMicroUsd": -10_000_000 }),
            "positive",
        ),
        (REFUND, json!({ "requestedMicroUsd": 0 }), "positive"),
        (
            REFUND,
            json!({ "requestedMicroUsd": 1_000_000, "note": "é".repeat(501) }),
            "500 characters",
        ),
        (
            LIMIT,
            json!({ "monthlyLimitMicroUsd": null, "signIn": 99 }),
            "Sign-in changed",
        ),
    ] {
        let refused = hosted.call(method, params.clone()).await.unwrap_err();
        assert!(refused.to_string().contains(why), "{params}: {refused}");
    }
    assert_eq!(hosted.changes(), []);
    Ok(())
}

#[tokio::test]
async fn puts_a_refusal_in_the_readers_words() -> Result<()> {
    let hosted = Fixture::new().await?;
    let off = json!({ "enabled": false });
    for (code, message, shown) in [
        (
            "amount_exceeds_refundable_balance",
            "requested refund amount exceeds refundable unspent purchased credit balance",
            "The amount that can be refunded has changed. Refresh and try again.",
        ),
        (
            "monthly_limit_required",
            "set a monthly spend limit before enabling automatic reload",
            "Automatic reload needs a monthly spend limit. Turn it off before you remove the limit.",
        ),
        (
            "invalid_amount",
            "monthly_limit_micro_usd must be a whole-cent amount between $10.00 and $1,000,000.00",
            "That amount can’t be used here. Refresh and try again.",
        ),
        (
            "amount_below_minimum",
            "minimum refund request amount is $1.00",
            "That’s less than the smallest amount that can be refunded.",
        ),
        (
            "rollout_in_progress",
            "billing spend-limit rollout is still completing across replicas; retry shortly",
            "Billing is briefly unavailable. Try again in a few minutes.",
        ),
        // The service's own words, where they are meant to be read.
        (
            "billing_country_not_supported",
            "Buying credits is only available in the United States for now.",
            "Buying credits is only available in the United States for now.",
        ),
    ] {
        hosted.answer(
            StatusCode::FORBIDDEN,
            json!({ "error": { "code": code, "message": message, "retryable": false } }),
        );
        let refused = hosted.call(RELOAD, off.clone()).await?;
        assert_eq!(refused, json!({ "refused": shown }));
        let refused = hosted.call(SETUP, json!({})).await.unwrap_err();
        assert_eq!(refused.to_string(), shown);
    }
    hosted.answer(StatusCode::BAD_GATEWAY, json!("upstream"));
    assert_eq!(
        hosted.call(RELOAD, off).await.unwrap_err().to_string(),
        "Unable to complete changing automatic reload (HTTP 502)"
    );
    Ok(())
}

#[tokio::test]
async fn says_a_top_up_would_pass_the_monthly_limit_in_the_readers_words() -> Result<()> {
    let hosted = Fixture::new().await?;
    let sign_in = hosted.read().await["signIn"].as_u64().unwrap();
    for (code, message, shown) in [
        (
            "monthly_spend_limit_exceeded",
            "this top-up would exceed your $50.00 monthly PAYG spend limit ($10.00 remaining this month)",
            "That would go over your monthly spend limit. Add less, or raise the limit first.",
        ),
        // Every other refusal keeps the service's own words, as it did.
        (
            "topup_unavailable",
            "Top-ups are paused.",
            "Top-ups are paused.",
        ),
    ] {
        hosted.answer(
            StatusCode::BAD_REQUEST,
            json!({ "error": { "code": code, "message": message, "retryable": false } }),
        );
        let refused = checkout_topup_in(&hosted.core, &hosted.presets, "hosted", sign_in, 2500)
            .await
            .unwrap_err();
        assert_eq!(refused.to_string(), shown);
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread")]
async fn only_this_computers_user_may_change_what_is_bought() -> Result<()> {
    use crate::session::{Request, handle_in};

    let (_root, core) = crate::session_tests::core()?;
    for actor in [
        Actor::RemoteControl,
        Actor::Peer("hub".into()),
        Actor::Agent("thread".into()),
    ] {
        for method in METHODS {
            let ask = Request::Backend {
                method: method.into(),
                params: json!({ "account": "hosted", "signIn": 1 }),
            };
            let refused = handle_in(&core, actor.clone(), ask, None)
                .await
                .unwrap_err()
                .to_string();
            assert!(
                refused.contains("its providers' plans and billing"),
                "{actor:?} {method}: {refused}"
            );
        }
    }
    Ok(())
}
