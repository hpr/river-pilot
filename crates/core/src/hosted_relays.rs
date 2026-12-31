//! A build's hosted relays: Iroh relays of its own, which Settings offers beside
//! n0's public ones. A build has them if it names their addresses
//! (`HostedRelayPreset::from_build_env`).
//!
//! A computer uses them like any others. When it is connected to none of them and
//! others work, it goes to those ([`watch`]), and is back from the next start on.

use std::time::Duration;

use anyhow::Context;
use reqwest::StatusCode;
use river_pilot_net::{
    RelayUrl,
    settings::{Connections, Lookup, RELAYS_ENV, Relays},
};
use tokio::time::sleep;
use tracing::warn;

use crate::app::Core;

/// How long no relay is connected before others are asked whether they work.
const DOWN_FOR: Duration = Duration::from_secs(60);
/// How often a relay is asked at most, and for how long.
const ASK_EVERY: Duration = Duration::from_secs(20);
const ASK_LIMIT: Duration = Duration::from_secs(5);

#[cfg(test)]
pub(crate) static TEST_RELAYS: parking_lot::Mutex<Option<Vec<RelayUrl>>> =
    parking_lot::Mutex::new(None);
/// As if [`RELAYS_ENV`] were set.
#[cfg(test)]
pub(crate) static TEST_OVERRIDE: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// Those of this build, if it has any.
pub(crate) fn relays() -> Option<Vec<RelayUrl>> {
    #[cfg(test)]
    return TEST_RELAYS.lock().clone();
    #[cfg(not(test))]
    {
        static RELAYS: std::sync::LazyLock<Option<Vec<RelayUrl>>> =
            std::sync::LazyLock::new(|| {
                let preset = river_pilot_net::settings::HostedRelayPreset::from_build_env()?;
                preset
                    .inspect_err(|error| warn!(%error, "this build's own relays do not read"))
                    .ok()
                    .map(|preset| preset.relays)
            });
        RELAYS.clone()
    }
}

/// Whether some of `relays` are hosted ones.
pub(crate) fn any_hosted(relays: &Relays) -> bool {
    let hosted = self::relays().unwrap_or_default();
    matches!(relays, Relays::Custom(urls) if urls.iter().any(|url| hosted.contains(url)))
}

/// The chosen relays of which no hosted one worked ([`watch`]).
static DOWN: parking_lot::Mutex<Option<Relays>> = parking_lot::Mutex::new(None);

/// What this computer uses without the hosted ones of `relays`: the others in
/// that list, or else n0's.
fn instead(relays: &Relays) -> Relays {
    let hosted = self::relays().unwrap_or_default();
    let mut others = relays.urls();
    others.retain(|relay| !hosted.contains(relay));
    if !others.is_empty() {
        return Relays::Custom(others);
    }
    #[cfg(test)]
    if let Some(test) = &*crate::hosted_relays_tests::PUBLIC.lock() {
        return test.relays.clone();
    }
    Relays::Public
}

/// The saved settings as everything here reads them. The hosted relays, where
/// they are chosen, are those of this build. With any of them, a lookup that is
/// not set is public, as it is with n0's. Neither is ever saved.
pub(crate) fn read(config: &crate::config::Config) -> Option<Connections> {
    let mut saved = config.connections.clone()?;
    if config.hosted_relays
        && saved.relays == Relays::Public
        && let Some(relays) = relays()
    {
        saved.relays = Relays::Custom(relays);
    }
    if saved.lookup.is_none() && any_hosted(&saved.relays) {
        saved.lookup = Some(Lookup::Public);
    }
    Some(saved)
}

/// Whether no hosted one of `chosen` worked.
fn down(chosen: &Relays) -> bool {
    DOWN.lock().as_ref() == Some(chosen)
}

/// Forgets that relays were down once something else is `chosen`.
pub(crate) fn chose(chosen: &Relays) {
    DOWN.lock().take_if(|down| down != chosen);
}

/// The hosted relays Settings offers, whether they are chosen, and why this
/// computer is without them though its settings ask for them.
pub(crate) fn status(config: &crate::config::Config) -> Option<serde_json::Value> {
    let relays = Relays::Custom(relays()?);
    let without = read(config).filter(|chosen| down(&chosen.relays));
    Some(serde_json::json!({
        "relays": relays,
        "chosen": config.hosted_relays,
        "without": without.map(|_| "down"),
    }))
}

/// `chosen` as the endpoint can use it now.
pub(crate) fn usable(mut chosen: Connections) -> Connections {
    if down(&chosen.relays) && !overridden() {
        chosen.lookup = Some(chosen.lookup());
        chosen.relays = instead(&chosen.relays);
    }
    chosen
}

/// Whether [`RELAYS_ENV`] names the relays instead of the settings.
fn overridden() -> bool {
    #[cfg(test)]
    if TEST_OVERRIDE.load(std::sync::atomic::Ordering::Acquire) {
        return true;
    }
    std::env::var(RELAYS_ENV).is_ok_and(|relays| !relays.trim().is_empty())
}

/// The relays chosen now, if this computer is to leave them when no hosted one
/// works. Without lookup it stays: a phone that is away would never find it again.
fn leaves(core: &Core) -> Option<Relays> {
    let chosen = read(&core.state.config.lock())?;
    let may = any_hosted(&chosen.relays) && chosen.lookup() != Lookup::None && !overridden();
    (may && !down(&chosen.relays)).then_some(chosen.relays)
}

/// Has the endpoint leave the hosted relays once it is connected to no relay for
/// a while and others work.
pub(crate) async fn watch(core: Core) {
    if relays().is_none() {
        return;
    }
    let mut status = crate::phone_endpoint::host_status();
    while status.wait_for(|now| now.lost()).await.is_ok() {
        // Other settings come with a change of its status.
        let Some(relays) = leaves(&core) else {
            let _ = status.changed().await;
            continue;
        };
        // Nothing answers an offline computer, so it stays. And twice, or one that
        // is just online again would leave before it is connected.
        let others = instead(&relays).urls();
        let others_work = async {
            sleep(DOWN_FOR).await;
            let once = answer(&others).await;
            sleep(ASK_EVERY).await;
            once && answer(&others).await
        };
        // Connected, or the endpoint restarts, or something else is chosen.
        let settled = async {
            while status.borrow_and_update().lost() && leaves(&core).as_ref() == Some(&relays) {
                if status.changed().await.is_err() {
                    break;
                }
            }
        };
        let leave = tokio::select! {
            biased;
            () = settled => false,
            work = others_work => work,
        };
        if leave {
            leave_if_lost(core.clone(), relays).await;
        }
    }
}

/// Under the lock that every change of settings takes, unless it is connected
/// again by then or something else is chosen.
async fn leave_if_lost(core: Core, relays: Relays) {
    let leave = move || {
        let lost = crate::phone_endpoint::host_status().borrow().lost();
        if lost && leaves(&core).as_ref() == Some(&relays) {
            warn!("no hosted relay works: using others until the next start");
            *DOWN.lock() = Some(relays);
            crate::phones::configure_locked(&core);
            crate::phones::changed(&core);
        }
    };
    // It reads files, and phones are served on this thread.
    let left = tokio::task::spawn_blocking(|| crate::config::with_apply_lock(leave));
    if let Err(error) = left.await {
        warn!(%error, "leaving relays that do not work");
    }
}

/// Whether one of `relays` answers its public `ping` as a relay does, with
/// nothing: a login page or a proxy would say something, or lead elsewhere. The
/// request says nothing about this computer or its owner, and shows a relay less
/// than a connection does.
pub(crate) async fn answer(relays: &[RelayUrl]) -> bool {
    #[cfg(test)]
    if let Some((answer, takes)) = crate::hosted_relays_tests::stand_in(relays) {
        sleep(takes).await;
        return answer;
    }
    let asks = relays.iter().map(async |relay| {
        let client = rustls_provider::http_client()
            .timeout(ASK_LIMIT)
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never());
        let mut answer = client.build()?.get(relay.join("ping")?).send().await?;
        let empty = answer.status() == StatusCode::OK && answer.chunk().await?.is_none();
        empty.then_some(()).context("not a relay's answer")
    });
    futures_util::future::select_ok(asks.map(Box::pin))
        .await
        .is_ok()
}

/// As a new process, which knows of none that is down.
#[cfg(test)]
pub(crate) fn forget_for_test() {
    *DOWN.lock() = None;
}

#[cfg(test)]
pub(crate) fn reset_for_test() {
    *TEST_RELAYS.lock() = None;
    TEST_OVERRIDE.store(false, std::sync::atomic::Ordering::Release);
    forget_for_test();
}
