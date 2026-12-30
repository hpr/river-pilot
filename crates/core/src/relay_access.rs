//! Access to a build's hosted relays, which admit only devices a computer
//! registered.
//!
//! **Nothing can switch this on yet.** The build setting that names where to
//! register comes last, once a new phone can pair through those relays and n0's
//! step in when they fail. Until then [`access`] is none outside tests, and
//! nothing here makes a request.
//!
//! What it sends then, signed with this computer's Iroh key: the Iroh endpoint
//! ids (public keys) of this computer, of its paired phones and of the
//! computers its owner linked to it. No account, name, use or address, and no
//! computer of another person. It does so when the endpoint is to use those
//! relays, once a day, and when that list changes.
//!
//! One task does it ([`keep`]). As long as this computer is not registered, or
//! none of those relays works ([`watch`]), [`usable`] gives the endpoint others;
//! when that changes, it restarts as after any change of settings. A new pairing
//! code waits for it, for [`PASS_LIMIT`] at most: the phone that will scan it is
//! not registered and needs a pass ([`Held`]). So does a link to another
//! computer, for [`REQUEST_LIMIT`] at most ([`settles`]).
//!
//! `relay-access.json` keeps when this computer last registered, a hash of the
//! address and its own id, and a hash of the list. Missing, damaged, too old,
//! from the future or another key's, it counts for nothing.

use std::{
    path::PathBuf,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{Method, StatusCode};
use river_pilot_net::{
    RelayUrl, SecretKey,
    settings::{Connections, Lookup, RELAYS_ENV, Relays},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::{
    sync::{Notify, oneshot},
    task::JoinSet,
    time::{Instant, sleep},
};
use tracing::{info, warn};

use crate::app::Core;

const REGISTRATION: &str = "/river-pilot/v1/relay/registration";
const PASSES: &str = "/river-pilot/v1/relay/passes";
pub(crate) const FILE: &str = "relay-access.json";
const LABEL: &str = "relay registration";
/// What the service takes from one computer.
const MAX_DEVICES: usize = 20;
const RENEW_AFTER: Duration = Duration::from_secs(24 * 60 * 60);
/// The service keeps a registration for six to seven days.
const LASTS: Duration = Duration::from_secs(6 * 24 * 60 * 60);
pub(crate) const REQUEST_LIMIT: Duration = Duration::from_secs(10);
const PASS_LIMIT: Duration = Duration::from_secs(3);
/// Phones are back from a restart by then, and hear of the next: the apps wait
/// ten seconds at most between two dials (`maxBackoff`).
const RETRY_FIRST: Duration = Duration::from_secs(30);
const RETRY_MAX: Duration = Duration::from_secs(60 * 60);
/// A timer stands still while the computer sleeps, so none runs for longer.
const LOOK_AT_LEAST_EVERY: Duration = Duration::from_secs(60 * 60);
/// How soon to see whether an open pairing code has ended.
const CODE_ENDS: Duration = Duration::from_secs(5);
/// How long no relay is connected before others are asked whether they work.
const DOWN_FOR: Duration = Duration::from_secs(60);
/// How often a relay is asked at most, and for how long.
const ASK_EVERY: Duration = Duration::from_secs(20);
const ASK_LIMIT: Duration = Duration::from_secs(5);

/// Where computers register, and the relays that ask for it.
#[derive(Clone)]
pub(crate) struct Access {
    pub(crate) url: String,
    pub(crate) relays: Vec<RelayUrl>,
}

#[cfg(test)]
pub(crate) static TEST_ACCESS: parking_lot::Mutex<Option<Access>> = parking_lot::Mutex::new(None);
/// As if [`RELAYS_ENV`] were set.
#[cfg(test)]
pub(crate) static TEST_OVERRIDE: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

fn access() -> Option<Access> {
    #[cfg(test)]
    return TEST_ACCESS.lock().clone();
    #[cfg(not(test))]
    None
}

struct Admission {
    /// Whether this computer is registered.
    registered: bool,
    /// How many pairing links are being made ([`Held`]).
    links: usize,
    /// Whether no hosted relay works ([`watch`]).
    down: bool,
    /// Why this computer is not registered though the settings ask for it, as of
    /// the last decision ([`admit`]). None while it is only a matter of time.
    without: Option<Without>,
}

static ADMISSION: parking_lot::Mutex<Admission> = parking_lot::Mutex::new(Admission {
    registered: false,
    links: 0,
    down: false,
    without: None,
});
static LOOK: Notify = Notify::const_new();

/// Has [`keep`] look again: the settings, the key, the paired phones or the
/// linked computers may have changed.
pub(crate) fn look_again() {
    LOOK.notify_one();
}

/// What this computer uses without the hosted ones of `relays`: the others in
/// that list, or else n0's.
fn instead(relays: &Relays) -> Relays {
    let mut others = relays.urls();
    others.retain(|relay| !hosted(relay));
    if !others.is_empty() {
        return Relays::Custom(others);
    }
    #[cfg(test)]
    if let Some(test) = &*crate::relay_access_tests::PUBLIC.lock() {
        return test.relays.clone();
    }
    Relays::Public
}

/// The settings the service has answered for. Until it has, for one
/// [`REQUEST_LIMIT`] or two if a request is under way, an endpoint that runs
/// stays where it is: it would restart twice in a moment otherwise, on n0's
/// relays and then on the hosted ones, and phones coming back would miss that.
static ANSWERED: parking_lot::Mutex<Option<Connections>> = parking_lot::Mutex::new(None);

pub(crate) fn holds(chosen: &Connections) -> bool {
    usable(chosen.clone()) != *chosen && ANSWERED.lock().as_ref() != Some(chosen)
}

/// The saved settings as everything here reads them. The hosted relays, where
/// they are chosen, are those of this build. With any of them, a lookup that is
/// not set is public, as it is with n0's. Neither is ever saved.
pub(crate) fn read(config: &crate::config::Config) -> Option<Connections> {
    let mut saved = config.connections.clone()?;
    if let Some(access) = access() {
        if config.hosted_relays && saved.relays == Relays::Public {
            saved.relays = Relays::Custom(access.relays.clone());
        }
        if saved.lookup.is_none() && access.guards(&saved.relays) {
            saved.lookup = Some(Lookup::Public);
        }
    }
    Some(saved)
}

fn chosen(core: &Core) -> Connections {
    read(&core.state.config.lock()).unwrap_or_default()
}

/// Whether this build has relays of its own.
pub(crate) fn offered() -> bool {
    access().is_some()
}

/// Why a computer that is to use the hosted relays does not.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Without {
    /// It shares with teammates, who are not registered.
    Team,
    /// It has more than [`MAX_DEVICES`].
    Devices,
    /// None of them works ([`watch`]).
    Down,
    /// The service has not taken it yet.
    Unregistered,
}

/// Whether this computer is registered, or else why not, if that is known.
type Admitted = std::result::Result<(), Option<Without>>;

/// The hosted relays Settings offers, whether they are `chosen`, and why this
/// computer is without them though its settings ask for them.
pub(crate) fn status(chosen: bool) -> Option<serde_json::Value> {
    let relays = Relays::Custom(access()?.relays);
    let without = ADMISSION.lock().without;
    Some(serde_json::json!({"relays": relays, "chosen": chosen, "without": without}))
}

/// Those who wait for [`keep`], and whether they want a pass from it.
static ASKED: parking_lot::Mutex<Vec<(bool, oneshot::Sender<Option<String>>)>> =
    parking_lot::Mutex::new(Vec::new());

/// Keeps the endpoint from moving to the hosted relays while a pairing link is
/// made. Then its open code does: the link names the relays of when it was made.
pub(crate) struct Held {
    /// Admits the first phone that uses it, for as long as a code lasts. It is
    /// kept nowhere but in the link.
    pass: Option<String>,
}

/// A pairing link's relays.
pub(crate) struct Linked {
    pub(crate) relays: Vec<String>,
    /// The only one the link names, if it is just one.
    pub(crate) relay: Option<String>,
    /// The relays admit no new phone, for want of a pass.
    pub(crate) direct_only: bool,
}

/// Whether this computer is to use the hosted relays, now or once registered.
pub(crate) fn applies(core: &Core) -> bool {
    access().is_some_and(|access| access.devices(core).is_ok())
}

/// Whether it does.
pub(crate) fn registered() -> bool {
    ADMISSION.lock().registered
}

fn hosted(url: &RelayUrl) -> bool {
    access().is_some_and(|access| access.relays.contains(url))
}

/// Has [`keep`] look at how things are now, and waits until it has decided. If
/// the endpoint is to move, it has been told to by then.
async fn decided(wants_pass: bool) -> Option<String> {
    let (asked, answer) = oneshot::channel();
    ASKED.lock().push((wants_pass, asked));
    look_again();
    answer.await.ok().flatten()
}

/// Gives this computer time to register, if it is about to, and gets a pass.
pub(crate) async fn hold() -> Held {
    let pass = tokio::time::timeout(PASS_LIMIT, decided(true)).await;
    Held::new(pass.ok().flatten())
}

/// Waits, before a link to another computer is made, until this one is where it
/// stays, and the other one is registered too if it has to be. The key it
/// registers with is there once its endpoint is up.
pub(crate) async fn settles() {
    let settled = async {
        let up = crate::phone_endpoint::wait_for_ready(REQUEST_LIMIT).await;
        if up.is_ok_and(|up| up.state == "ready") {
            decided(false).await;
        }
    };
    if access().is_some() {
        let _ = tokio::time::timeout(REQUEST_LIMIT, settled).await;
    }
}

impl Held {
    pub(crate) fn new(pass: Option<String>) -> Self {
        ADMISSION.lock().links += 1;
        Self { pass }
    }

    pub(crate) fn has_pass(&self) -> bool {
        self.pass.is_some()
    }

    /// How a link names `relays`, the endpoint's now. It names only `home`, the
    /// one this computer is connected to, with the pass if that one asks for it:
    /// four such addresses would make the QR code hard to scan. A new phone can
    /// only come directly if that relay needs a pass which the link lacks. While
    /// it is connected to none, that may be any which needs one.
    pub(crate) fn link(&self, relays: &[String], home: Option<&str>) -> Linked {
        let urls: Vec<RelayUrl> = relays.iter().filter_map(|url| url.parse().ok()).collect();
        let home = home
            .and_then(|home| home.parse().ok())
            .filter(|home| urls.contains(home) && urls.iter().any(hosted));
        let Some(home) = home else {
            return Linked {
                relays: relays.to_vec(),
                relay: None,
                direct_only: urls.iter().any(hosted),
            };
        };
        let address = match &self.pass {
            Some(pass) if hosted(&home) => {
                format!("{}/pass/{pass}/", home.as_str().trim_end_matches('/'))
            }
            _ => home.to_string(),
        };
        let direct_only = hosted(&home) && self.pass.is_none();
        Linked {
            relays: vec![address],
            relay: (!direct_only).then(|| home.to_string()),
            direct_only,
        }
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        ADMISSION.lock().links -= 1;
        look_again();
    }
}

/// `settings` as the endpoint can use them now: the hosted relays turn away a
/// computer that is not registered, so until then it uses n0's. An override is
/// for trying relays out and is taken at its word.
pub(crate) fn usable(mut settings: Connections) -> Connections {
    if !registered()
        && access().is_some_and(|access| access.guards(&settings.relays))
        && !overridden()
    {
        settings.lookup = Some(settings.lookup());
        settings.relays = instead(&settings.relays);
    }
    settings
}

/// Whether [`RELAYS_ENV`] names the relays instead of the settings.
fn overridden() -> bool {
    #[cfg(test)]
    if TEST_OVERRIDE.load(std::sync::atomic::Ordering::Acquire) {
        return true;
    }
    std::env::var(RELAYS_ENV).is_ok_and(|relays| !relays.trim().is_empty())
}

/// Takes up the registration of the last run, so that the endpoint starts on
/// the relays it was on. The settings are in by then.
pub(crate) async fn resume(core: &Core) {
    if let Some(access) = access()
        && access.devices(core).is_ok()
        && on_disk(core, &access.url).await.1.is_some()
    {
        admit(core, Ok(()), chosen(core)).await;
    }
}

/// Keeps this computer registered while its endpoint is to use the hosted
/// relays, and signs it off once it is not.
pub(crate) async fn keep(core: Core) {
    let Some(access) = access() else { return };
    let mut service = Service {
        access,
        signed_at: 0,
        failed: None,
    };
    let mut said = None;
    let mut watched = (None, JoinSet::new());
    loop {
        // Before it looks: one that comes later may be about newer settings.
        let asked = std::mem::take(&mut *ASKED.lock());
        let chosen = chosen(&core);
        let next = match service.access.devices(&core) {
            Ok(devices) => {
                said = None;
                let (registered, next) = service.register(&core, &devices).await;
                // Without lookup, a phone that is away as the endpoint goes back
                // would never find it again.
                let watches =
                    registered.is_ok() && !overridden() && chosen.lookup() != Lookup::None;
                follow(&mut watched, watches.then_some(&chosen.relays)).await;
                match admit(&core, registered, chosen).await {
                    true => next,
                    false => CODE_ENDS,
                }
            }
            Err(why) => {
                if let Some(why) = why
                    && said != Some(why)
                {
                    warn!(?why, "staying on the public relays");
                }
                said = why;
                follow(&mut watched, None).await;
                admit(&core, Err(why), chosen).await;
                service.sign_off(&core).await;
                LOOK_AT_LEAST_EVERY
            }
        };
        for (wants_pass, asked) in asked.into_iter().filter(|(_, asked)| !asked.is_closed()) {
            let pass = if wants_pass && registered() {
                service.pass(&core).await
            } else {
                None
            };
            let _ = asked.send(pass);
        }
        tokio::select! {
            () = LOOK.notified() => {}
            () = tokio::time::sleep(next.min(LOOK_AT_LEAST_EVERY)) => {}
        }
    }
}

/// Has [`watch`] follow `relays`, once the endpoint may use them. One that
/// followed others ends, and what it said is forgotten.
async fn follow(watched: &mut (Option<Relays>, JoinSet<()>), relays: Option<&Relays>) {
    if watched.0.as_ref() != relays {
        watched.1.shutdown().await;
        ADMISSION.lock().down = false;
        watched.0 = relays.filter(|_| registered()).cloned();
        if let Some(relays) = &watched.0 {
            watched.1.spawn(watch(relays.clone()));
        }
    }
}

/// Has the endpoint leave the hosted ones of `relays` once it is connected to
/// none and others work. It is back on them from the next start on.
async fn watch(relays: Relays) {
    let mut status = crate::phone_endpoint::host_status();
    let others = instead(&relays).urls();
    while status.wait_for(|now| now.lost()).await.is_ok() {
        // Nothing answers an offline computer, so it stays. And twice, or one that
        // is just online again would leave before it is connected.
        let others_work = async {
            sleep(DOWN_FOR).await;
            let once = answer(&others).await;
            sleep(ASK_EVERY).await;
            once && answer(&others).await
        };
        let leaves = tokio::select! {
            biased;
            // Connected, or the endpoint restarts.
            _ = status.wait_for(|now| !now.lost()) => false,
            work = others_work => work,
        };
        if leaves {
            ADMISSION.lock().down = true;
            look_again();
            // It restarts to leave, unless it is connected again before that.
            let _ = status.wait_for(|now| !now.lost()).await;
            let mut admission = ADMISSION.lock();
            if !admission.registered {
                warn!("no hosted relay works: using others until the next start");
                return;
            }
            admission.down = false;
        }
    }
}

/// Whether one of `relays` answers its public `ping` as a relay does, with
/// nothing: a login page or a proxy would say something, or lead elsewhere. The
/// request says nothing about this computer or its owner, and shows a relay less
/// than a connection does.
pub(crate) async fn answer(relays: &[RelayUrl]) -> bool {
    #[cfg(test)]
    if let Some((answer, takes)) = crate::relay_access_tests::stand_in(relays) {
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

/// Has the endpoint use the relays that go with `registered`, the answer for
/// `chosen`. Returns whether it may: a pairing link that is being made or is out
/// names the relays of before. A choice that waited for the answer is applied
/// either way, on n0's relays until then.
///
/// Both change at once, under the lock every change of settings takes. A code is
/// opened under it too, so its link never names relays the endpoint is about to
/// leave. The service has answered by now: no request is made under the lock.
async fn admit(core: &Core, registered: Admitted, chosen: Connections) -> bool {
    let core = core.clone();
    let apply = move || {
        let waited = holds(&chosen);
        *ANSWERED.lock() = Some(chosen);
        let mut admission = ADMISSION.lock();
        let down = admission.down.then_some(Without::Down);
        let without = registered.err().unwrap_or(down).filter(|_| !overridden());
        let tell = std::mem::replace(&mut admission.without, without) != without;
        let registered = registered.is_ok() && !admission.down;
        let changes = admission.registered != registered;
        let linked = admission.links > 0 || crate::phones::offers().any_open();
        let may = !(changes && registered && linked);
        if may {
            admission.registered = registered;
        }
        drop(admission);
        if waited || (changes && may) {
            crate::phones::configure_locked(&core);
        }
        if tell {
            crate::phones::changed(&core);
        }
        may
    };
    // It reads files, and phones are served on this thread.
    let applied = tokio::task::spawn_blocking(|| crate::config::with_apply_lock(apply));
    applied.await.unwrap_or_else(|error| {
        warn!(%error, "applying the relays this computer may use");
        false
    })
}

impl Access {
    fn guards(&self, relays: &Relays) -> bool {
        matches!(relays, Relays::Custom(urls) if urls.iter().any(|url| self.relays.contains(url)))
    }

    /// The devices to register: an error if the endpoint is not to use the
    /// hosted relays, or cannot without cutting someone off, and then why.
    fn devices(&self, core: &Core) -> std::result::Result<Vec<String>, Option<Without>> {
        let needs = crate::phone_endpoint::needs().ok_or(None)?;
        // Under an override the endpoint may keep settings from before the last
        // edit, and otherwise it may have been given n0's relays.
        let chosen = if overridden() {
            needs.settings
        } else {
            chosen(core)
        };
        let relays = chosen.resolve_env();
        if !relays.is_ok_and(|resolved| self.guards(&resolved.relays)) {
            return Err(None);
        }
        if needs.team {
            return Err(Some(Without::Team));
        }
        let mut devices = crate::phones::transports().ids();
        devices.extend(crate::ssh_iroh::allowed().ids());
        devices.sort_unstable();
        devices.dedup();
        if devices.len() > MAX_DEVICES {
            return Err(Some(Without::Devices));
        }
        Ok(devices)
    }
}

/// The service computers register with.
struct Service {
    access: Access,
    /// The time of the last request the service took: the next must be later.
    signed_at: u64,
    failed: Option<Failed>,
}

struct Failed {
    computer: String,
    devices: String,
    until: Instant,
    waited: Duration,
}

impl Service {
    /// Registers `devices` if that is due. Returns whether this computer is
    /// registered, with these devices or the ones before, and when to look again.
    async fn register(&mut self, core: &Core, devices: &[String]) -> (Admitted, Duration) {
        // The endpoint makes the key as it first starts, and says so.
        let (Some(key), saved) = on_disk(core, &self.access.url).await else {
            return (Err(None), LOOK_AT_LEAST_EVERY);
        };
        let still = |registered: bool| match registered {
            true => Ok(()),
            false => Err(Some(Without::Unregistered)),
        };
        let computer = computer(&self.access.url, &key);
        let list = hash(&devices.join("\n"));
        if let Some((saved, age)) = &saved
            && saved.devices == list
            && *age < RENEW_AFTER
        {
            return (Ok(()), RENEW_AFTER - *age);
        }
        let mut waited = Duration::ZERO;
        if let Some(failed) = &mut self.failed
            && (&failed.computer, &failed.devices) == (&computer, &list)
        {
            let mut left = failed.until.saturating_duration_since(Instant::now());
            if !left.is_zero() {
                // The endpoint restarts for a new choice now, so not again soon.
                if holds(&chosen(core)) {
                    left = left.max(RETRY_FIRST);
                    failed.until = Instant::now() + left;
                }
                return (still(saved.is_some()), left);
            }
            waited = failed.waited;
        }
        let body = serde_json::json!({ "devices": devices }).to_string();
        let answer = (self.send(&key, Method::PUT, REGISTRATION, body, REQUEST_LIMIT)).await;
        let answer = answer.map(|answer| answer.status());
        if answer.as_ref().is_ok_and(StatusCode::is_success) {
            info!(devices = devices.len(), "registered with the hosted relays");
            self.failed = None;
            let at = now();
            save(
                core,
                Some(Registered {
                    computer,
                    devices: list,
                    at,
                }),
            )
            .await;
            return (Ok(()), RENEW_AFTER);
        }
        let refused = answer.as_ref().is_ok_and(|status| refuses(*status));
        let wait = wait_after(refused, waited);
        warn!(
            answer = %answer.map_or_else(|error| format!("{error:#}"), |status| status.to_string()),
            ?wait,
            "could not register with the hosted relays"
        );
        self.failed = Some(Failed {
            computer,
            devices: list,
            until: Instant::now() + wait,
            waited: wait,
        });
        if refused {
            save(core, None).await;
        }
        (still(saved.is_some() && !refused), wait)
    }

    /// Removes this computer's registration, if it has one. Tried once: offline,
    /// it runs out by itself within seven days.
    async fn sign_off(&mut self, core: &Core) {
        if !crate::private_file::exists(&path(core)) {
            return;
        }
        let found = on_disk(core, &self.access.url).await;
        save(core, None).await;
        if let (Some(key), Some(_)) = found {
            let empty = String::new();
            let answer = self.send(&key, Method::DELETE, REGISTRATION, empty, REQUEST_LIMIT);
            match answer.await.map(|answer| answer.status()) {
                Ok(status) if status.is_success() => info!("signed off from the hosted relays"),
                Ok(status) => warn!(%status, "signing off from the hosted relays"),
                Err(error) => {
                    warn!(error = %format!("{error:#}"), "signing off from the hosted relays");
                }
            }
        }
    }

    async fn pass(&mut self, core: &Core) -> Option<String> {
        #[derive(Deserialize)]
        struct Given {
            pass: String,
        }
        let given = async {
            let (key, _) = on_disk(core, &self.access.url).await;
            let key = key.context("this computer has no connection key")?;
            let answer = (self.send(&key, Method::POST, PASSES, String::new(), PASS_LIMIT)).await?;
            if refuses(answer.status()) {
                // Not registered there any more: find out.
                save(core, None).await;
                look_again();
            }
            let Given { pass } = answer.error_for_status()?.json().await?;
            // It becomes part of an address.
            anyhow::ensure!(
                !pass.is_empty() && pass.bytes().all(|byte| byte.is_ascii_alphanumeric()),
                "the pass does not read"
            );
            anyhow::Ok(pass)
        };
        given
            .await
            .inspect_err(|error| {
                warn!(
                    error = %format!("{error:#}"),
                    "no relay pass: a new phone can only pair over a direct connection"
                );
            })
            .ok()
    }

    /// The answer to one request, signed as the service checks it: with the Iroh
    /// key, over the method, the path, the body's SHA-256 and the time.
    async fn send(
        &mut self,
        key: &SecretKey,
        method: Method,
        path: &str,
        body: String,
        limit: Duration,
    ) -> Result<reqwest::Response> {
        let at = now().max(self.signed_at + 1);
        let digest = hash(&body);
        let text = format!("river-pilot-relay-v1\n{method}\n{path}\n{digest}\n{at}");
        let signature = URL_SAFE_NO_PAD.encode(key.sign(text.as_bytes()).to_bytes());
        let answer = rustls_provider::http_client()
            .timeout(limit)
            .redirect(reqwest::redirect::Policy::none())
            .build()?
            .request(method, format!("{}{path}", self.access.url))
            .header("X-River-Pilot-Relay-Endpoint", key.public().to_string())
            .header("X-River-Pilot-Relay-Signed-At", at.to_string())
            .header("X-River-Pilot-Relay-Signature", signature)
            .body(body)
            .send()
            .await?;
        // A time that was refused, or never arrived, binds nobody: the clock may
        // have been ahead and be set back by the next request.
        self.signed_at = match answer.status() {
            StatusCode::UNAUTHORIZED => 0,
            _ => at,
        };
        Ok(answer)
    }
}

/// Whether asking again would get the same answer. The service takes repeated
/// ones for a mistake in River Pilot.
fn refuses(status: StatusCode) -> bool {
    status.is_client_error() && status != StatusCode::TOO_MANY_REQUESTS
}

fn wait_after(refused: bool, waited: Duration) -> Duration {
    if refused {
        RENEW_AFTER
    } else {
        (waited * 2).clamp(RETRY_FIRST, RETRY_MAX)
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct Registered {
    /// [`computer`]
    computer: String,
    /// A hash of the list.
    devices: String,
    /// Milliseconds since 1970.
    at: u64,
}

impl Registered {
    /// How long ago, if it still holds at `now`.
    fn age(&self, now: u64) -> Option<Duration> {
        let age = Duration::from_millis(now.checked_sub(self.at)?);
        (age < LASTS).then_some(age)
    }
}

/// Which computer, at which address, without naming either.
fn computer(url: &str, key: &SecretKey) -> String {
    hash(&format!("{url}\n{}", key.public()))
}

fn hash(text: &str) -> String {
    hex::encode(Sha256::digest(text))
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |time| time.as_millis() as u64)
}

fn path(core: &Core) -> PathBuf {
    core.state.root.join(FILE)
}

/// This computer's Iroh key, if it has one yet, and its registration at `url`
/// with its age, if that still holds.
async fn on_disk(core: &Core, url: &str) -> (Option<SecretKey>, Option<(Registered, Duration)>) {
    let (root, host, path) = (core.state.root.clone(), core.state.host.clone(), path(core));
    let read = tokio::task::spawn_blocking(move || {
        let key = crate::iroh_key::load_existing(&root, &host)?;
        let saved = crate::private_file::read(&path, LABEL);
        anyhow::Ok((key.map(|key| SecretKey::from_bytes(key.bytes())), saved))
    });
    match read.await.context("joining the read").and_then(|read| read) {
        Ok((Some(key), saved)) => {
            let saved = (saved.ok().flatten())
                .and_then(|bytes| serde_json::from_slice::<Registered>(&bytes).ok())
                .filter(|saved| saved.computer == computer(url, &key))
                .and_then(|saved| saved.age(now()).map(|age| (saved, age)));
            (Some(key), saved)
        }
        Ok((None, _)) => (None, None),
        Err(error) => {
            warn!(error = %format!("{error:#}"), "reading the connection key to register");
            (None, None)
        }
    }
}

/// Without the file this computer registers again, so a failure costs only
/// another request.
async fn save(core: &Core, registered: Option<Registered>) {
    let path = path(core);
    let saved = tokio::task::spawn_blocking(move || match registered {
        Some(registered) => {
            crate::private_file::write(&path, &serde_json::to_vec(&registered)?, LABEL)
        }
        None => crate::private_file::remove(&path, LABEL),
    });
    if let Err(error) = saved
        .await
        .context("joining the write")
        .and_then(|saved| saved)
    {
        warn!(error = %format!("{error:#}"), "saving the relay registration");
    }
}

/// As a new process starts.
#[cfg(test)]
pub(crate) fn forget_admission_for_test() {
    ADMISSION.lock().registered = false;
    ADMISSION.lock().down = false;
    ADMISSION.lock().without = None;
    *ANSWERED.lock() = None;
}

/// Forgets what earlier in-process tests did.
#[cfg(test)]
pub(crate) fn reset_for_test() {
    *TEST_ACCESS.lock() = None;
    TEST_OVERRIDE.store(false, std::sync::atomic::Ordering::Release);
    ASKED.lock().clear();
    forget_admission_for_test();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::share_byo_tests::{MockResp, MockServer};

    /// A clock that was ahead while this computer was offline, or was refused
    /// for it, must not outlast being set right.
    #[tokio::test(flavor = "multi_thread")]
    async fn only_a_request_the_service_took_binds_the_next_ones_time() {
        let server = MockServer::start(|_| MockResp::empty(204)).await;
        let mut service = Service {
            access: Access {
                url: "http://127.0.0.1:1".into(),
                relays: Vec::new(),
            },
            signed_at: 0,
            failed: None,
        };
        let key = SecretKey::generate();
        assert!(
            service
                .send(
                    &key,
                    Method::PUT,
                    REGISTRATION,
                    String::new(),
                    REQUEST_LIMIT
                )
                .await
                .is_err()
        );
        assert_eq!(service.signed_at, 0, "never arrived");
        service.access.url = server.base_url.clone();
        let ahead = now() + 60_000;
        service.signed_at = ahead;
        service
            .send(
                &key,
                Method::PUT,
                REGISTRATION,
                String::new(),
                REQUEST_LIMIT,
            )
            .await
            .unwrap();
        assert_eq!(service.signed_at, ahead + 1, "later than the last");
        server.set_handler(|_| MockResp::empty(401));
        service
            .send(
                &key,
                Method::PUT,
                REGISTRATION,
                String::new(),
                REQUEST_LIMIT,
            )
            .await
            .unwrap();
        assert_eq!(service.signed_at, 0, "refused, perhaps for its time");
    }

    #[test]
    fn waits_grow_to_an_hour_and_a_refusal_waits_a_day() {
        let mut waited = Duration::ZERO;
        let waits: Vec<u64> = (0..9)
            .map(|_| {
                waited = wait_after(false, waited);
                waited.as_secs()
            })
            .collect();
        assert_eq!(waits, [30, 60, 120, 240, 480, 960, 1920, 3600, 3600]);
        assert_eq!(wait_after(true, RETRY_FIRST), RENEW_AFTER);
        assert!([400, 401, 403, 409].map(status).into_iter().all(refuses));
        assert!(![429, 500, 503].map(status).into_iter().any(refuses));
    }

    fn status(code: u16) -> StatusCode {
        StatusCode::from_u16(code).unwrap()
    }

    #[test]
    fn a_registration_holds_for_six_days_and_never_from_the_future() {
        let day = RENEW_AFTER.as_millis() as u64;
        let registered = Registered {
            computer: String::new(),
            devices: String::new(),
            at: 100 * day,
        };
        assert_eq!(registered.age(100 * day), Some(Duration::ZERO));
        assert_eq!(
            registered.age(106 * day - 1),
            Some(6 * RENEW_AFTER - Duration::from_millis(1))
        );
        assert_eq!(registered.age(106 * day), None);
        assert_eq!(registered.age(100 * day - 1), None);
    }
}
