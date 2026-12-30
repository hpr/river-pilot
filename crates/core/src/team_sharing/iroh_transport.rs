//! Outbound `river-pilot/team/1` client (`IrohTeamTransport`): 60-second idle-TTL
//! QUIC pool with atomic authorization/generation registration, sanitized transport
//! errors, `HelloAck` capability negotiation, on-demand single-share `ListWarpThreads`
//! member inspection, brief-route caching, and [`ExternalTeamTransport`].

use std::{
    collections::{HashMap, HashSet},
    net::SocketAddr,
    path::{Path, PathBuf},
    str::FromStr,
    sync::{
        Arc, LazyLock, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use anyhow::{Context, Result, anyhow, bail, ensure};
use futures_util::stream::{FuturesUnordered, StreamExt};
use parking_lot::Mutex;
use river_pilot_net::{
    Close, CloseCode, Dialer, EndpointAddr, EndpointId, RelayUrl, endpoint::STEP_DEADLINE,
    iroh::endpoint::Connection,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{
    sync::{Notify, watch},
    time::timeout,
};
use tracing::warn;

use super::{
    DirectoryShare, ExternalAccessMode, ExternalBrief, ExternalCallerIdentity, ExternalContextKind,
    ExternalReadThreadResponse, ExternalTeamTransport, ExternalThreadSummary, RemoteRequestRoute,
    RemoteRoute, ShareAccessRequest, TEAM_ALPN, TEAM_WIRE_VERSION, TeamReplyOutboxEntry,
    TeamRequest, TeamResponse, TeamSharingDb, evaluate_share_access,
    iroh_protocol::{external_reply_peer_event, read_frame_with_header_timeout, sharing_enabled},
    metrics::{TeamMetrics, inc, shared_metrics},
    routing::ExtFut,
    write_frame,
};
use crate::{
    app::Core,
    delegation::{Caller, PeerKind, SettledEntry},
    phone_endpoint::TeamDialLease,
    records::ThreadView,
};

pub const OUTBOUND_IDLE_TTL: Duration = Duration::from_secs(60);
const ROUTE_LEASE_MS: i64 = 15 * 60 * 1000;
const REQUEST_ROUTE_TTL_MS: i64 = 24 * 60 * 60 * 1000;
const HOSTED_PROBE_BASE: Duration = Duration::from_secs(180);
const HOSTED_PROBE_JITTER_SECS: u64 = 60;
const HOSTED_UNREACHABLE_NOTE_AFTER: Duration = Duration::from_secs(150);
const PROBE_MIN_AGE_MS: i64 = (STEP_DEADLINE.as_millis() as i64) * 2;
const PROBE_MAX_PER_PASS: usize = 16;
static IN_FLIGHT_HOSTED_SENDS: LazyLock<Mutex<HashSet<(PathBuf, String)>>> =
    LazyLock::new(Default::default);
struct InFlightSendGuard((PathBuf, String));
impl Drop for InFlightSendGuard {
    fn drop(&mut self) {
        IN_FLIGHT_HOSTED_SENDS.lock().remove(&self.0);
    }
}
static HOSTED_PROBE_CURSOR: LazyLock<Mutex<HashMap<PathBuf, String>>> =
    LazyLock::new(Default::default);
#[cfg(any(test, feature = "test-support"))]
static TEST_HOSTED_PROBE: LazyLock<Mutex<HashMap<PathBuf, Duration>>> =
    LazyLock::new(Default::default);
#[cfg(any(test, feature = "test-support"))]
pub fn set_hosted_probe_interval_for_test(root: &Path, interval: Option<Duration>) {
    let mut g = TEST_HOSTED_PROBE.lock();
    if let Some(d) = interval {
        g.insert(root.to_path_buf(), d);
    } else {
        g.remove(root);
    }
    drop(g);
    wake_hosted_fence_reaper(root);
}
#[cfg(any(test, feature = "test-support"))]
fn test_probe_delay(root: &Path) -> Option<Duration> {
    TEST_HOSTED_PROBE.lock().get(root).copied()
}
#[cfg(not(any(test, feature = "test-support")))]
fn test_probe_delay(_: &Path) -> Option<Duration> {
    None
}
pub(super) fn has_test_probe_override(root: &Path) -> bool {
    test_probe_delay(root).is_some()
}
pub(super) fn next_hosted_probe_delay(root: &Path) -> Duration {
    test_probe_delay(root).unwrap_or_else(|| {
        let j = u64::from_le_bytes(uuid::Uuid::new_v4().as_bytes()[..8].try_into().unwrap())
            % (HOSTED_PROBE_JITTER_SECS + 1);
        HOSTED_PROBE_BASE + Duration::from_secs(j)
    })
}
pub(super) fn emit_hosted_waits_changed(c: &Core) {
    let _ = c.emit(super::EVENT, json!({"hostedWaitsChanged": true}));
}
const MAX_HINTS: usize = 16;
const OUTBOX_ATTEST_REFRESH_COOLDOWN: Duration = Duration::from_secs(30);
const MAX_REPLY_TEXT_CHARS: usize = 12 * 1024;
const MAX_REPLY_FRAMED_BYTES: usize = crate::delegation::MAX_EVENT_BYTES - 2048;
const NO_REPLY_ERR: &str =
    "Teammate's River Pilot version does not support team request replies yet";
const OLD_PEER_MEMBERS_ERR: &str =
    "This teammate's River Pilot version is too old to show share members";

type DialHook = Arc<dyn Fn() -> Option<Dialer> + Send + Sync>;
type LeaseHook = Arc<dyn Fn() -> Option<TeamDialLease> + Send + Sync>;
type TransportMap = HashMap<(PathBuf, String), Arc<IrohTeamTransport>>;
pub(super) static TRANSPORTS: LazyLock<Mutex<TransportMap>> = LazyLock::new(Default::default);
#[derive(Default)]
struct OutboxState {
    notify: HashMap<PathBuf, Arc<Notify>>,
    workers: HashMap<(PathBuf, String), watch::Sender<bool>>,
    /// Per-root `(wanted_gen, completed_gen)` reconciliation watermark so a concurrent
    /// enqueue failure invalidation can never be overwritten by an older snapshot.
    reconcile_gen: HashMap<PathBuf, (u64, u64)>,
    /// Last outbox-driven attestation invalidation timestamp per root so persistent
    /// peer rejections cannot storm coordinator `/attest` across rapid flushes.
    last_attest_refresh: HashMap<PathBuf, Instant>,
}
static OUTBOX: LazyLock<Mutex<OutboxState>> = LazyLock::new(Default::default);

pub(super) fn invalidate_reconcile(root: &Path) {
    let mut g = OUTBOX.lock();
    let e = g.reconcile_gen.entry(root.to_path_buf()).or_insert((1, 0));
    e.0 = e.0.wrapping_add(1);
    if e.0 == e.1 {
        e.0 = e.0.wrapping_add(1);
    }
}

#[cfg(test)]
type DeliverGate = (Arc<Notify>, Arc<Notify>);
#[cfg(test)]
static BEFORE_DELIVER_SEND_GATE: LazyLock<Mutex<HashMap<String, DeliverGate>>> =
    LazyLock::new(Default::default);
#[cfg(test)]
pub(crate) fn arm_before_deliver_send_gate(host: &str) -> DeliverGate {
    let pair = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    BEFORE_DELIVER_SEND_GATE
        .lock()
        .insert(host.to_owned(), pair.clone());
    pair
}
#[cfg(test)]
static DISCOVERY_HOST_TIMEOUT_GATE: LazyLock<Mutex<HashMap<String, Arc<Notify>>>> =
    LazyLock::new(Default::default);
#[cfg(test)]
pub(crate) fn arm_discovery_host_timeout(host: &str) -> Arc<Notify> {
    let notify = Arc::new(Notify::new());
    DISCOVERY_HOST_TIMEOUT_GATE
        .lock()
        .insert(host.to_owned(), Arc::clone(&notify));
    notify
}
#[cfg(test)]
async fn timeout_at_or_hook<T>(
    deadline: tokio::time::Instant,
    hid: &str,
    fut: impl std::future::Future<Output = T>,
) -> std::result::Result<T, tokio::time::error::Elapsed> {
    let Some(trigger) = DISCOVERY_HOST_TIMEOUT_GATE.lock().remove(hid) else {
        return tokio::time::timeout_at(deadline, fut).await;
    };
    tokio::select! {
        res = tokio::time::timeout_at(deadline, fut) => res,
        () = trigger.notified() => {
            Err(tokio::time::timeout(Duration::ZERO, std::future::pending::<()>())
                .await
                .unwrap_err())
        }
    }
}

/// Resolved hosted teammate dial target (in-memory only).
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TeamPeerRecord {
    pub peer_id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub relays: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub addrs: Vec<String>,
    #[serde(default)]
    pub added_at_ms: i64,
}

fn clean_hint_list<T: FromStr + ToString>(items: Vec<String>, label: &str) -> Result<Vec<String>>
where
    T::Err: std::error::Error + Send + Sync + 'static,
{
    ensure!(
        items.len() <= MAX_HINTS,
        "Too many {label} entries (max {MAX_HINTS})"
    );
    let mut out = Vec::new();
    for raw in items {
        let t = raw.trim();
        if !t.is_empty() {
            let s = t
                .parse::<T>()
                .with_context(|| format!("Invalid {label}"))?
                .to_string();
            if !out.contains(&s) {
                out.push(s);
            }
        }
    }
    Ok(out)
}

pub(crate) fn validate_hints(r: Vec<String>, a: Vec<String>) -> Result<(Vec<String>, Vec<String>)> {
    Ok((
        clean_hint_list::<RelayUrl>(r, "relay URL")?,
        clean_hint_list::<SocketAddr>(a, "socket addr")?,
    ))
}

/// Maps remote wire error codes strictly to fixed local strings so untrusted
/// peer-supplied error text can never prompt-inject a local agent.
pub fn map_remote_error(code: &str) -> &'static str {
    match code {
        "not_found" => "Shared item unavailable",
        "writes_paused" => "Writes are paused on this share",
        "permission_denied" => "Write permission denied",
        "version_stale" => "Share set version is stale",
        "team_off" => "Team sharing is off on teammate's host",
        "revoked" => "Teammate access revoked",
        "attestation_expired" => "Team attestation expired",
        "bad_request" | "bad_hello" | "unsupported_version" => "Invalid team protocol request",
        "busy" => "Teammate host is busy",
        _ => "Teammate request failed",
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct ShareMembersDiscovery {
    pub owner_id: String,
    pub share_id: String,
    pub threads: Vec<ExternalThreadSummary>,
    pub truncated: bool,
    pub errors: Vec<String>,
}

struct CallLease(TeamDialLease, Option<Arc<super::HostedSession>>);
impl CallLease {
    fn ensure_live(&self) -> Result<()> {
        self.1
            .as_deref()
            .map_or(Ok(()), super::HostedSession::ensure_live)
    }
    async fn wait_shutdown(&mut self) {
        match self.1.as_deref() {
            Some(s) => tokio::select! {
                biased;
                () = s.cancelled() => {}
                () = self.0.wait_shutdown() => {}
            },
            None => self.0.wait_shutdown().await,
        }
    }
}

struct PooledConn {
    conn: Connection,
    last_used: Instant,
    supports_reply_delivery: bool,
    attest_digest: Option<[u8; 32]>,
    hosted_session: Option<Arc<super::HostedSession>>,
}

type PoolKey = (EndpointId, bool);
type HostedRelayMap = HashMap<PathBuf, HashMap<EndpointId, (Vec<String>, i64)>>;
const MAX_HOSTED_PEER_HINTS: usize = 256;
static HOSTED_PEER_RELAYS: LazyLock<Mutex<HostedRelayMap>> = LazyLock::new(Default::default);
#[cfg(test)]
type TestPeerAddrMap = HashMap<(PathBuf, EndpointId), Vec<String>>;
#[cfg(test)]
pub(super) static HOSTED_PEER_TEST_ADDRS: LazyLock<Mutex<TestPeerAddrMap>> =
    LazyLock::new(Default::default);

fn attestation_digest(attestation: Option<&str>) -> Option<[u8; 32]> {
    use sha2::Digest as _;
    attestation.map(|tok| sha2::Sha256::digest(tok.as_bytes()).into())
}

pub(crate) async fn record_hosted_peer_relays(
    session: &Arc<super::HostedSession>,
    ep: EndpointId,
    relays: Vec<String>,
) {
    let now = chrono::Utc::now().timestamp_millis();
    {
        let mut g = HOSTED_PEER_RELAYS.lock();
        if !session.is_live() {
            return;
        }
        let map = g.entry(session.root.clone()).or_default();
        if map.len() >= MAX_HOSTED_PEER_HINTS
            && !map.contains_key(&ep)
            && let Some(old) = map.iter().min_by_key(|(_, (_, ts))| *ts).map(|(k, _)| *k)
        {
            map.remove(&old);
        }
        map.insert(ep, (relays.clone(), now));
    }
    let (session, ep_s) = (Arc::clone(session), ep.to_string());
    let _ = tokio::task::spawn_blocking(move || {
        let _g = super::rpcs::lock_share_mutations();
        if session.is_live()
            && let Ok(Some(mut db)) = TeamSharingDb::open_if_exists(&session.root)
        {
            let _ = db.upsert_hosted_peer_relays(&ep_s, &relays);
        }
    })
    .await;
}

async fn hosted_peer_relays_async(root: &Path, ep: EndpointId) -> Vec<String> {
    const HOSTED_RELAY_CACHE_TTL_MS: i64 = 5 * 60 * 1000;
    let now = chrono::Utc::now().timestamp_millis();
    if let Some(c) = HOSTED_PEER_RELAYS
        .lock()
        .get(root)
        .and_then(|m| m.get(&ep))
        .filter(|(_, ts)| now.saturating_sub(*ts) < HOSTED_RELAY_CACHE_TTL_MS)
        .map(|(r, _)| r.clone())
    {
        return c;
    }
    let (root_buf, ep_s) = (root.to_path_buf(), ep.to_string());
    let relays = tokio::task::spawn_blocking(move || {
        TeamSharingDb::open_if_exists_read_only(&root_buf)
            .ok()
            .flatten()
            .and_then(|db| db.hosted_peer_relays(&ep_s).ok())
            .unwrap_or_default()
    })
    .await
    .unwrap_or_default();
    if !relays.is_empty() {
        let mut g = HOSTED_PEER_RELAYS.lock();
        let map = g.entry(root.to_path_buf()).or_default();
        if map.len() >= MAX_HOSTED_PEER_HINTS
            && !map.contains_key(&ep)
            && let Some(old) = map.iter().min_by_key(|(_, (_, ts))| *ts).map(|(k, _)| *k)
        {
            map.remove(&old);
        }
        map.insert(ep, (relays.clone(), now));
    }
    relays
}

fn load_local_ep(root: &Path, host: &str) -> Result<EndpointId> {
    let key = crate::iroh_key::load_or_create(root, host)?;
    Ok(river_pilot_net::SecretKey::from_bytes(key.bytes()).public())
}

async fn mint_hosted_attestation(
    c: &Core,
    session: &Arc<super::HostedSession>,
    ep: EndpointId,
) -> Option<String> {
    for d in super::directories()
        .into_iter()
        .filter(|d| d.is_available(c))
    {
        if let Ok(Some(t)) = session.run(d.mint_attestation(c, ep)).await
            && !t.is_empty()
        {
            return Some(t);
        }
    }
    None
}

fn invalidate_hosted_attestation(c: &Core, ep: EndpointId) {
    for d in super::directories()
        .into_iter()
        .filter(|d| d.is_available(c))
    {
        d.invalidate_attestation(c, ep);
    }
}

#[derive(Default)]
struct PoolState {
    conns: HashMap<PoolKey, PooledConn>,
    peer_gen: HashMap<EndpointId, u64>,
    clear_gen: u64,
}

impl PoolState {
    fn token(&self, peer: &EndpointId) -> (u64, u64) {
        (
            self.clear_gen,
            self.peer_gen.get(peer).copied().unwrap_or(0),
        )
    }

    fn reuse(
        &mut self,
        key: PoolKey,
        digest: Option<[u8; 32]>,
        session: Option<&Arc<super::HostedSession>>,
    ) -> Option<(Connection, bool, bool)> {
        let e = self.conns.get_mut(&key)?;
        let ok = match session {
            Some(s) => s.is_live() && e.hosted_session.as_ref().is_some_and(|x| Arc::ptr_eq(x, s)),
            None => e.hosted_session.is_none(),
        };
        (e.conn.close_reason().is_none() && e.attest_digest == digest && ok).then(|| {
            e.last_used = Instant::now();
            (e.conn.clone(), true, e.supports_reply_delivery)
        })
    }
}

pub struct IrohTeamTransport {
    weak: Weak<Self>,
    root: PathBuf,
    host_id: String,
    core: Option<Core>,
    lease_fn: LeaseHook,
    pool: Mutex<PoolState>,
    dialing: Mutex<HashMap<PoolKey, Arc<tokio::sync::Mutex<()>>>>,
    idle_ttl: Duration,
    metrics: Arc<TeamMetrics>,
    reaper_wake: Arc<Notify>,
    reaper_started: AtomicBool,
}

fn build_addr(ep: EndpointId, relays: &[String], addrs: &[String]) -> EndpointAddr {
    let a = relays
        .iter()
        .filter_map(|r| r.parse::<RelayUrl>().ok())
        .fold(EndpointAddr::new(ep), EndpointAddr::with_relay_url);
    addrs
        .iter()
        .filter_map(|s| s.parse::<SocketAddr>().ok())
        .fold(a, EndpointAddr::with_ip_addr)
}

#[derive(Debug)]
struct PeerAttestationExpired;

impl std::fmt::Display for PeerAttestationExpired {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(map_remote_error("attestation_expired"))
    }
}

impl std::error::Error for PeerAttestationExpired {}

fn is_attestation_expired_err(err: &anyhow::Error) -> bool {
    err.chain().any(|c| c.is::<PeerAttestationExpired>())
}

fn is_rpc_attestation_expired(res: &Result<(TeamResponse, bool)>) -> bool {
    match res {
        Ok((TeamResponse::Error { code, .. }, _)) => code == "attestation_expired",
        Err(err) => is_attestation_expired_err(err),
        _ => false,
    }
}

fn resp_err(resp: TeamResponse, op: &str) -> anyhow::Error {
    match resp {
        TeamResponse::Error { code, .. } if code == "attestation_expired" => {
            anyhow::Error::new(PeerAttestationExpired)
        }
        TeamResponse::Error { code, .. } => anyhow!("{}", map_remote_error(&code)),
        _ => anyhow!("Unexpected {op} response"),
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum DeliverOutcome {
    Delivered,
    PermanentReject,
    TransientError,
    AttestationExpired,
}

async fn exchange_with_timeout(
    conn: &Connection,
    req: &TeamRequest,
    header_wait: Duration,
) -> Result<TeamResponse> {
    let (mut s, mut r) = match timeout(STEP_DEADLINE, conn.open_bi()).await {
        Ok(Ok(pair)) => pair,
        Ok(Err(_)) => bail!("Teammate connection failed"),
        Err(_) => bail!("Teammate stream timed out"),
    };
    if write_frame(&mut s, req).await.is_err() {
        bail!("Teammate write failed");
    }
    read_frame_with_header_timeout(&mut r, header_wait)
        .await
        .map_err(|_| anyhow!("Invalid team protocol response"))
}

async fn exchange_with_lease_timeout(
    conn: &Connection,
    req: &TeamRequest,
    header_wait: Duration,
    lease: &mut CallLease,
) -> Result<TeamResponse> {
    lease.ensure_live()?;
    let resp = tokio::select! {
        biased;
        () = lease.wait_shutdown() => bail!("Team Iroh endpoint shutting down"),
        res = exchange_with_timeout(conn, req, header_wait) => res?,
    };
    lease.ensure_live()?;
    Ok(resp)
}

async fn exchange_with_lease(
    conn: &Connection,
    req: &TeamRequest,
    lease: &mut CallLease,
) -> Result<TeamResponse> {
    exchange_with_lease_timeout(conn, req, STEP_DEADLINE, lease).await
}

fn hosted_peer_from_dir_host(core: &Core, h: super::DirectoryHost) -> Option<TeamPeerRecord> {
    let ep: EndpointId = h.endpoint_id.trim().to_ascii_lowercase().parse().ok()?;
    let (relays, addrs) = validate_hints(h.relays, h.addrs).ok()?;
    Some(TeamPeerRecord {
        peer_id: ep.to_string(),
        name: h.host_name,
        relays: super::iroh_protocol::filter_trusted_hosted_relays(core, relays),
        addrs,
        added_at_ms: h.last_seen_at_ms,
    })
}

impl IrohTeamTransport {
    pub fn new(root: PathBuf, host_id: String, dialer_fn: DialHook) -> Arc<Self> {
        Self::with_idle_ttl(root, host_id, dialer_fn, OUTBOUND_IDLE_TTL)
    }

    pub fn with_idle_ttl(
        root: PathBuf,
        host_id: String,
        dialer_fn: DialHook,
        idle_ttl: Duration,
    ) -> Arc<Self> {
        let lease_fn: LeaseHook = Arc::new(move || dialer_fn().map(TeamDialLease::standalone));
        Self::with_lease_options(root, host_id, None, lease_fn, idle_ttl)
    }

    pub(super) fn with_lease_options(
        root: PathBuf,
        host_id: String,
        core: Option<Core>,
        lease_fn: LeaseHook,
        idle_ttl: Duration,
    ) -> Arc<Self> {
        let metrics = shared_metrics(&root);
        Arc::new_cyclic(|weak| Self {
            weak: weak.clone(),
            root,
            host_id,
            core,
            lease_fn,
            pool: Mutex::default(),
            dialing: Mutex::default(),
            idle_ttl,
            metrics,
            reaper_wake: Arc::new(Notify::new()),
            reaper_started: AtomicBool::new(false),
        })
    }

    pub fn for_daemon(c: &Core) -> Arc<Self> {
        Self::with_lease_options(
            c.state.root.clone(),
            c.state.host.clone(),
            Some(c.clone()),
            Arc::new(crate::phone_endpoint::dialer_for_team),
            OUTBOUND_IDLE_TTL,
        )
    }

    pub fn pooled_count(&self) -> usize {
        self.pool.lock().conns.len()
    }

    fn close_evicted(&self, conn: &Connection, code: CloseCode, reason: &'static str) {
        inc(&self.metrics.outbound_pool_evictions);
        Close::new(code, reason).apply(conn);
    }

    pub fn evict(&self, peer: &EndpointId) {
        let mut removed = Vec::new();
        {
            let mut g = self.pool.lock();
            let v = g.peer_gen.entry(*peer).or_insert(0);
            *v = v.wrapping_add(1);
            for hosted in [false, true] {
                if let Some(e) = g.conns.remove(&(*peer, hosted)) {
                    removed.push(e.conn);
                }
            }
        }
        for c in removed {
            self.close_evicted(&c, CloseCode::TEAM_REVOKED, "Peer removed");
        }
    }

    pub(crate) fn evict_if_same(&self, key: PoolKey, failed: &Connection) {
        let removed = {
            let mut g = self.pool.lock();
            g.conns
                .get(&key)
                .is_some_and(|e| e.conn.stable_id() == failed.stable_id())
                .then(|| g.conns.remove(&key))
                .flatten()
        };
        if let Some(e) = removed {
            self.close_evicted(&e.conn, CloseCode::CANCELLED, "Stale team connection");
        }
    }

    pub(crate) fn evict_hosted_session(&self, session: &super::HostedSession) {
        let mut removed = Vec::new();
        self.pool.lock().conns.retain(|&(_, hosted), e| {
            let drop_it = hosted
                && e.hosted_session
                    .as_ref()
                    .is_none_or(|x| std::ptr::eq(Arc::as_ptr(x), session) || !x.is_live());
            if drop_it {
                removed.push(e.conn.clone());
            }
            !drop_it
        });
        removed
            .iter()
            .for_each(|c| self.close_evicted(c, CloseCode::TEAM_REVOKED, "Hosted session ended"));
    }

    pub fn clear(&self) {
        let drained: Vec<_> = {
            let mut g = self.pool.lock();
            g.clear_gen = g.clear_gen.wrapping_add(1);
            g.conns.drain().map(|(_, e)| e.conn).collect()
        };
        self.dialing
            .lock()
            .retain(|_, lock| Arc::strong_count(lock) > 1);
        for c in drained {
            self.close_evicted(&c, CloseCode::TEAM_OFF, "Team sharing off");
        }
    }

    pub fn sweep_idle(&self) {
        let (now, mut stale) = (Instant::now(), Vec::new());
        self.pool.lock().conns.retain(|_, e| {
            let keep = e.conn.close_reason().is_none()
                && now.saturating_duration_since(e.last_used) < self.idle_ttl;
            if !keep {
                stale.push(e.conn.clone());
            }
            keep
        });
        self.dialing
            .lock()
            .retain(|_, lock| Arc::strong_count(lock) > 1);
        for c in stale {
            self.close_evicted(&c, CloseCode::CANCELLED, "Idle team connection expired");
        }
    }

    fn peer_dial_lock(&self, key: PoolKey) -> Arc<tokio::sync::Mutex<()>> {
        self.dialing
            .lock()
            .entry(key)
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    }

    fn next_idle_wait(&self) -> Option<Duration> {
        let now = Instant::now();
        self.pool
            .lock()
            .conns
            .values()
            .map(|e| {
                self.idle_ttl
                    .saturating_sub(now.saturating_duration_since(e.last_used))
            })
            .min()
    }

    fn schedule_idle_reaper(&self) {
        if !self.reaper_started.swap(true, Ordering::AcqRel) {
            let (weak, wake) = (self.weak.clone(), self.reaper_wake.clone());
            tokio::spawn(async move {
                loop {
                    let Some(tr) = weak.upgrade() else { break };
                    tr.sweep_idle();
                    let wait = tr.next_idle_wait();
                    drop(tr);
                    match wait {
                        Some(d) => tokio::select! {
                            () = wake.notified() => {}
                            () = tokio::time::sleep(d.max(Duration::from_millis(1))) => {}
                        },
                        None => wake.notified().await,
                    }
                }
            });
        }
        self.reaper_wake.notify_one();
    }

    fn acquire_lease(&self, hosted: Option<&Arc<super::HostedSession>>) -> Result<CallLease> {
        hosted
            .map(Arc::as_ref)
            .map_or(Ok(()), super::HostedSession::ensure_live)?;
        let dial = (self.lease_fn)().ok_or_else(|| anyhow!("Team Iroh endpoint is not ready"))?;
        Ok(CallLease(dial, hosted.cloned()))
    }

    async fn dial(&self, addr: EndpointAddr, lease: &mut CallLease) -> Result<Connection> {
        lease.ensure_live()?;
        let dialer = lease.0.dialer.clone();
        let res = tokio::select! {
            biased;
            () = lease.wait_shutdown() => Err(anyhow!("Team Iroh endpoint shutting down")),
            r = timeout(STEP_DEADLINE, dialer.connect(addr, TEAM_ALPN)) => match r {
                Ok(Ok(conn)) if lease.ensure_live().is_ok() => Ok(conn),
                Ok(Ok(conn)) => {
                    Close::new(CloseCode::TEAM_REVOKED, "Hosted session ended").apply(&conn);
                    Err(anyhow!("Hosted session ended"))
                }
                Ok(Err(_)) => Err(anyhow!("Teammate unreachable")),
                Err(_) => Err(anyhow!("Timed out dialing teammate")),
            },
        };
        inc(if res.is_ok() {
            &self.metrics.outbound_dials_ok
        } else {
            &self.metrics.outbound_dials_failed
        });
        res
    }

    async fn connect_target(
        &self,
        peer: &TeamPeerRecord,
        attestation: Option<super::HostedAtt>,
        lease: &mut CallLease,
    ) -> Result<(Connection, bool, bool)> {
        self.sweep_idle();
        let hosted = attestation.is_some();
        let hosted_session = attestation.as_ref().map(|a| Arc::clone(&a.1));
        let cur_digest = attestation_digest(attestation.as_ref().map(|a| a.0.as_str()));
        let id: EndpointId = peer
            .peer_id
            .parse()
            .map_err(|_| anyhow!("Invalid peer endpoint ID"))?;
        let key = (id, hosted);
        let target_ok = || {
            hosted_session.as_ref().is_some_and(|s| {
                s.is_live()
                    && self.core.as_ref().is_some_and(|c| {
                        sharing_enabled(c)
                            && c.state.config.lock().team_sharing.hosted_directory_enabled
                    })
            })
        };
        ensure!(target_ok(), "Teammate access revoked");
        if let Some(hit) = self
            .pool
            .lock()
            .reuse(key, cur_digest, hosted_session.as_ref())
        {
            return Ok(hit);
        }
        // Serialize cold/reconnecting dial+Hello attempts per peer so concurrent RPCs
        // coalesce onto one connection instead of exceeding the server's per-peer admission cap.
        let dial_lock = self.peer_dial_lock(key);
        let _dial_guard = tokio::select! {
            biased;
            () = lease.wait_shutdown() => bail!("Team Iroh endpoint shutting down"),
            g = dial_lock.lock() => g,
        };
        ensure!(target_ok(), "Teammate access revoked");
        let (token_before, replaced_stale) = {
            let mut g = self.pool.lock();
            if let Some(hit) = g.reuse(key, cur_digest, hosted_session.as_ref()) {
                return Ok(hit);
            }
            (g.token(&id), g.conns.remove(&key).map(|e| e.conn))
        };
        if let Some(old) = replaced_stale {
            self.close_evicted(&old, CloseCode::CANCELLED, "Attestation rotated");
        }
        let conn = self
            .dial(build_addr(id, &peer.relays, &peer.addrs), lease)
            .await?;
        let hello = TeamRequest::Hello {
            version: TEAM_WIRE_VERSION,
            host_id: Some(self.host_id.clone()),
            attestation: attestation.map(|a| a.0),
            relays: if hosted {
                super::current_team_relays()
            } else {
                Vec::new()
            },
        };
        let supports_reply_delivery = match exchange_with_lease(&conn, &hello, lease).await? {
            TeamResponse::HelloAck {
                supports_reply_delivery,
                ..
            } => supports_reply_delivery,
            other => {
                Close::new(CloseCode::TEAM_REVOKED, "Hello refused").apply(&conn);
                return Err(resp_err(other, "Hello"));
            }
        };
        let mut g = self.pool.lock();
        if !target_ok() || g.token(&id) != token_before {
            drop(g);
            Close::new(CloseCode::TEAM_REVOKED, "Revoked during connect").apply(&conn);
            bail!("Teammate access revoked");
        }
        if let Some(hit) = g.reuse(key, cur_digest, hosted_session.as_ref()) {
            drop(g);
            Close::new(CloseCode::CANCELLED, "Duplicate team connection").apply(&conn);
            return Ok(hit);
        }
        let old = g.conns.insert(
            key,
            PooledConn {
                conn: conn.clone(),
                last_used: Instant::now(),
                supports_reply_delivery,
                attest_digest: cur_digest,
                hosted_session,
            },
        );
        drop(g);
        if let Some(prev) = old {
            self.close_evicted(&prev.conn, CloseCode::CANCELLED, "Replaced team connection");
        }
        self.schedule_idle_reaper();
        Ok((conn, false, supports_reply_delivery))
    }

    fn retry_allowed(&self, hs: Option<&Arc<super::HostedSession>>) -> bool {
        hs.is_some_and(|s| s.is_live())
    }

    pub(super) async fn rpc_checked(
        &self,
        peer: &TeamPeerRecord,
        attestation: Option<super::HostedAtt>,
        req: &TeamRequest,
        require_reply_delivery: bool,
    ) -> Result<(TeamResponse, bool)> {
        let id: EndpointId = peer
            .peer_id
            .parse()
            .map_err(|_| anyhow!("Invalid peer endpoint ID"))?;
        let key = (id, attestation.is_some());
        let mut lease = self.acquire_lease(attestation.as_ref().map(|a| &a.1))?;
        let (conn, was_pooled, supports_replies) = self
            .connect_target(peer, attestation.clone(), &mut lease)
            .await?;
        ensure!(
            !require_reply_delivery || supports_replies,
            "{NO_REPLY_ERR}"
        );
        let retry_allowed = self.retry_allowed(lease.1.as_ref());
        match exchange_with_lease(&conn, req, &mut lease).await {
            Ok(resp) => {
                if matches!(&resp, TeamResponse::Error { code, .. } if code == "attestation_expired")
                {
                    self.evict_if_same(key, &conn);
                } else if let Some(e) = self.pool.lock().conns.get_mut(&key) {
                    e.last_used = Instant::now();
                }
                Ok((resp, false))
            }
            Err(_) if was_pooled && retry_allowed => {
                self.evict_if_same(key, &conn);
                let (fresh, _, fresh_replies) =
                    self.connect_target(peer, attestation, &mut lease).await?;
                ensure!(!require_reply_delivery || fresh_replies, "{NO_REPLY_ERR}");
                let resp = exchange_with_lease(&fresh, req, &mut lease).await?;
                if matches!(&resp, TeamResponse::Error { code, .. } if code == "attestation_expired")
                {
                    self.evict_if_same(key, &fresh);
                } else if let Some(e) = self.pool.lock().conns.get_mut(&key) {
                    e.last_used = Instant::now();
                }
                Ok((resp, true))
            }
            Err(e) => {
                if was_pooled {
                    self.evict_if_same(key, &conn);
                }
                Err(e)
            }
        }
    }

    async fn deliver_result_outcome(
        &self,
        c: &Core,
        peer: &TeamPeerRecord,
        attestation: Option<super::HostedAtt>,
        msg: OutboxPayload,
    ) -> DeliverOutcome {
        use DeliverOutcome::*;
        let Ok(id) = peer.peer_id.parse::<EndpointId>() else {
            return PermanentReject;
        };
        let key = (id, attestation.is_some());
        let mut msg = msg;
        let req = TeamRequest::DeliverResult {
            request_id: msg.ext_id.clone(),
            share_id: msg.share_id.clone(),
            thread_id: msg.thread_id.clone(),
            payload: std::mem::take(&mut msg.payload),
        };
        let att_sess = attestation.as_ref().map(|a| &a.1);
        let auth = || reply_still_authorized_async(c, &peer.peer_id, &msg, att_sess);
        let hs = att_sess.map(Arc::as_ref);
        for attempt in 0..2 {
            match auth().await {
                Ok(true) => {}
                Ok(false) => return PermanentReject,
                Err(_) => return TransientError,
            }
            let Ok(mut lease) = self.acquire_lease(attestation.as_ref().map(|a| &a.1)) else {
                return TransientError;
            };
            let (conn, pooled, _) = match self
                .connect_target(peer, attestation.clone(), &mut lease)
                .await
            {
                Ok(v) => v,
                Err(err) if is_attestation_expired_err(&err) => return AttestationExpired,
                Err(_) => return TransientError,
            };
            let retry = |p| {
                let again = p && attempt == 0;
                if again {
                    self.evict_if_same(key, &conn);
                }
                again
            };
            let step = tokio::select! {
                biased;
                () = lease.wait_shutdown() => return TransientError,
                res = async {
                    let (mut s, mut r) = timeout(STEP_DEADLINE, conn.open_bi()).await.ok()?.ok()?;
                    #[cfg(test)]
                    {
                        let gate = BEFORE_DELIVER_SEND_GATE.lock().remove(&c.state.host);
                        if let Some((hit, go)) = gate {
                            hit.notify_one();
                            go.notified().await;
                        }
                    }
                    match auth().await {
                        Ok(true) => {}
                        Ok(false) => { let _ = s.reset(0u32.into()); return Some(Err(PermanentReject)); }
                        Err(_) => { let _ = s.reset(0u32.into()); return Some(Err(TransientError)); }
                    }
                    if hs.is_some_and(|s| !s.is_live()) {
                        let _ = s.reset(0u32.into());
                        return Some(Err(TransientError));
                    }
                    write_frame(&mut s, &req).await.ok()?;
                    Some(Ok(read_frame_with_header_timeout(&mut r, STEP_DEADLINE).await.ok()?))
                } => res,
            };
            match step {
                Some(Err(o)) => return o,
                Some(Ok(TeamResponse::ResultDelivered)) => {
                    if let Some(e) = self.pool.lock().conns.get_mut(&key) {
                        e.last_used = Instant::now();
                    }
                    return Delivered;
                }
                Some(Ok(TeamResponse::Error { ref code, .. })) if code == "attestation_expired" => {
                    self.evict_if_same(key, &conn);
                    return AttestationExpired;
                }
                Some(Ok(TeamResponse::Error { ref code, .. }))
                    if matches!(
                        code.as_str(),
                        "not_found" | "revoked" | "bad_request" | "permission_denied"
                    ) =>
                {
                    return PermanentReject;
                }
                _ if retry(pooled) => continue,
                _ => return TransientError,
            }
        }
        TransientError
    }

    /// Inspects one hosted shared warp or thread's authorized member/descendant threads on demand
    /// via `ListWarpThreads`, caching authenticated member routes so `read_thread` and `warp send`
    /// work immediately.
    pub async fn discover_share_members(
        &self,
        route: &RemoteRoute,
        deadline: tokio::time::Instant,
    ) -> Result<ShareMembersDiscovery> {
        ensure!(
            route.namespace.starts_with("dir:"),
            "Hosted directory route required"
        );
        let disc = self.discover_hosted_route_members(route, deadline).await?;
        Ok(ShareMembersDiscovery {
            owner_id: route.owner_id.clone(),
            share_id: route.root_share_id.clone(),
            threads: disc.threads,
            truncated: disc.truncated,
            errors: disc.errors,
        })
    }

    /// Discovers authenticated member/descendant thread routes for a hosted Warp or Thread share
    /// concurrently across ALL permitted active hosts within `deadline` so a stalled host never
    /// starves healthy hosts, saving completed routes immediately and propagating truncation.
    #[cfg(test)]
    pub async fn discover_hosted_share_threads(
        &self,
        share: &DirectoryShare,
        ns: &str,
        deadline: tokio::time::Instant,
    ) -> Result<HostedShareDiscovery> {
        let exp = chrono::Utc::now()
            .timestamp_millis()
            .saturating_add(ROUTE_LEASE_MS);
        let root_route = hosted_share_route(share, ns, exp);
        let share_root = hosted_share_root_route(share, ns, exp);
        save_remote_routes(
            &self.root,
            &self.host_id,
            vec![root_route.clone(), share_root],
        )
        .await?;
        self.discover_hosted_route_members(&root_route, deadline)
            .await
    }

    async fn discover_hosted_route_members(
        &self,
        root_route: &RemoteRoute,
        deadline: tokio::time::Instant,
    ) -> Result<HostedShareDiscovery> {
        let exp = chrono::Utc::now()
            .timestamp_millis()
            .saturating_add(ROUTE_LEASE_MS);
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        ensure!(!rem.is_zero(), "Share discovery timed out");
        let (targets, att, _) = tokio::time::timeout(rem, self.resolve_route_targets(root_route))
            .await
            .map_err(|_| anyhow!("Share discovery timed out"))??;
        let allowed_hosts = super::decode_route_hosts(&root_route.host_id);
        let rank_of = |hid: &str| {
            allowed_hosts
                .iter()
                .position(|h| h == hid)
                .unwrap_or(usize::MAX)
        };
        let resolved_hids: HashSet<&str> = targets.iter().map(|(_, h)| h.as_str()).collect();
        struct DiscoveredMember {
            summary: ExternalThreadSummary,
            summary_rank: usize,
            first_rank: usize,
            first_idx: usize,
            hosts: Vec<String>,
        }
        let mut members: HashMap<String, DiscoveredMember> = HashMap::new();
        let mut errors = Vec::new();
        let (mut any_ok, mut truncated, mut all_revoked, mut root_tid) =
            (false, false, true, None::<String>);
        for hid in &allowed_hosts {
            if !resolved_hids.contains(hid.as_str()) {
                truncated = true;
                all_revoked = false;
                errors.push(format!("{hid}: Host offline or unavailable"));
            }
        }
        let req = TeamRequest::ListWarpThreads {
            share_id: root_route.root_share_id.clone(),
            min_share_set_version: Some(root_route.version),
        };
        let mut fold_resp =
            |hid: String, res: std::result::Result<Result<(TeamResponse, bool)>, _>| match res {
                Ok(Ok((TeamResponse::WarpThreads(wt), _))) => {
                    any_ok = true;
                    all_revoked = false;
                    truncated |= wt.truncated;
                    if wt.target_kind == super::ShareTargetKind::Thread {
                        root_tid = Some(wt.target_id.clone());
                    }
                    let hrank = rank_of(&hid);
                    for (idx, t) in wt.threads.into_iter().enumerate() {
                        match members.entry(t.id.clone()) {
                            std::collections::hash_map::Entry::Vacant(e) => {
                                e.insert(DiscoveredMember {
                                    summary: t,
                                    summary_rank: hrank,
                                    first_rank: hrank,
                                    first_idx: idx,
                                    hosts: vec![hid.clone()],
                                });
                            }
                            std::collections::hash_map::Entry::Occupied(mut e) => {
                                let m = e.get_mut();
                                if !m.hosts.contains(&hid) {
                                    m.hosts.push(hid.clone());
                                }
                                if (hrank, idx) < (m.first_rank, m.first_idx) {
                                    m.first_rank = hrank;
                                    m.first_idx = idx;
                                }
                                if fresher_or_higher_rank(&t, hrank, &m.summary, m.summary_rank) {
                                    m.summary = t;
                                    m.summary_rank = hrank;
                                }
                            }
                        }
                    }
                    #[cfg(test)]
                    super::rpcs::test_hook("after_discovery_host_ok", &hid);
                }
                Ok(Ok((TeamResponse::Error { code, .. }, _)))
                    if is_old_peer_members_code(&code) =>
                {
                    all_revoked = false;
                    truncated = true;
                    errors.push(format!("{hid}: {OLD_PEER_MEMBERS_ERR}"));
                }
                Ok(Ok((TeamResponse::Error { code, .. }, _)))
                    if matches!(code.as_str(), "not_found" | "revoked") =>
                {
                    truncated = true;
                    errors.push(format!("{hid}: {}", map_remote_error(&code)));
                }
                Ok(Ok((other, _))) => {
                    all_revoked = false;
                    truncated = true;
                    errors.push(format!("{hid}: {}", resp_err(other, "ListWarpThreads")));
                }
                Ok(Err(err)) => {
                    all_revoked = false;
                    truncated = true;
                    errors.push(format!("{hid}: {err}"));
                }
                Err(_) => {
                    all_revoked = false;
                    truncated = true;
                    errors.push(format!("{hid}: Share discovery timed out"));
                }
            };
        let remint_cell: Arc<
            tokio::sync::OnceCell<std::result::Result<Option<super::HostedAtt>, String>>,
        > = Arc::new(tokio::sync::OnceCell::new());
        let hs = att.as_ref().map(|a| Arc::clone(&a.1));
        let mut futs = FuturesUnordered::new();
        for (peer, hid) in targets {
            let (att, req, remint_cell, hs) =
                (att.clone(), req.clone(), remint_cell.clone(), hs.clone());
            futs.push(async move {
                #[cfg(test)]
                let res = timeout_at_or_hook(
                    deadline,
                    &hid,
                    self.rpc_checked(&peer, att.clone(), &req, false),
                )
                .await;
                #[cfg(not(test))]
                let res = tokio::time::timeout_at(
                    deadline,
                    self.rpc_checked(&peer, att.clone(), &req, false),
                )
                .await;
                if let Some(ref session) = hs
                    && res.as_ref().is_ok_and(is_rpc_attestation_expired)
                {
                    let refreshed = remint_cell
                        .get_or_init(|| async {
                            let rem =
                                deadline.saturating_duration_since(tokio::time::Instant::now());
                            if rem.is_zero() {
                                return Err("Share discovery timed out".to_owned());
                            }
                            match tokio::time::timeout(
                                rem,
                                self.remint_route_attestation(root_route, session),
                            )
                            .await
                            {
                                Ok(Ok(fresh)) => Ok(fresh),
                                Ok(Err(err)) => Err(err.to_string()),
                                Err(_) => Err("Share discovery timed out".to_owned()),
                            }
                        })
                        .await;
                    let retry_res = match refreshed {
                        Ok(fresh_att) => {
                            tokio::time::timeout_at(
                                deadline,
                                self.rpc_checked(&peer, fresh_att.clone(), &req, false),
                            )
                            .await
                        }
                        Err(msg) => Ok(Err(anyhow!("{msg}"))),
                    };
                    return (hid, retry_res);
                }
                (hid, res)
            });
        }
        while let Some((hid, res)) = futs.next().await {
            fold_resp(hid, res);
        }
        let mut ordered: Vec<DiscoveredMember> = members.into_values().collect();
        ordered.sort_by(|a, b| {
            (a.first_rank, a.first_idx, a.summary.id.as_str()).cmp(&(
                b.first_rank,
                b.first_idx,
                b.summary.id.as_str(),
            ))
        });
        let (mut threads, mut routes) = (
            Vec::with_capacity(ordered.len()),
            Vec::with_capacity(ordered.len()),
        );
        for mut m in ordered {
            m.hosts
                .sort_by(|a, b| (rank_of(a), a.as_str()).cmp(&(rank_of(b), b.as_str())));
            m.hosts.dedup();
            routes.push(RemoteRoute {
                object_kind: "thread".into(),
                object_id: m.summary.id.clone(),
                host_id: super::encode_route_hosts(&m.hosts),
                expires_at_ms: exp,
                ..root_route.clone()
            });
            threads.push(m.summary);
        }
        let (ns, sid, ver) = (
            root_route.namespace.clone(),
            root_route.root_share_id.clone(),
            root_route.version,
        );
        if any_ok {
            let hs = hs.clone();
            with_team_db_mut(&self.root, &self.host_id, move |db| {
                hs.as_deref()
                    .map_or(Ok(()), super::HostedSession::ensure_live)?;
                db.replace_share_member_routes(&super::db::ShareMemberRouteSync {
                    namespace: &ns,
                    root_share_id: &sid,
                    root_thread_id: root_tid.as_deref(),
                    routes: &routes,
                    allowed_hosts: &allowed_hosts,
                    min_version: ver,
                })
            })
            .await?;
            return Ok(HostedShareDiscovery {
                threads,
                truncated,
                errors,
            });
        }
        if all_revoked && !errors.is_empty() {
            let _ = with_team_db_mut(&self.root, &self.host_id, move |db| {
                hs.as_deref()
                    .map_or(Ok(()), super::HostedSession::ensure_live)?;
                db.delete_remote_routes_for_share(&ns, &sid, ver)
            })
            .await;
        }
        bail!(
            "{}",
            errors
                .into_iter()
                .next()
                .unwrap_or_else(|| "No active host found for teammate share".into())
        )
    }

    fn hosted_directory(&self, dir_id: &str) -> Result<(&Core, Arc<dyn super::TeamDirectory>)> {
        let core_ok = self.core.as_ref().is_some_and(|c| {
            sharing_enabled(c) && c.state.config.lock().team_sharing.hosted_directory_enabled
        });
        ensure!(core_ok, "Team sharing is turned off");
        let core = self.core.as_ref().unwrap();
        let dir = super::directories()
            .into_iter()
            .find(|d| d.id() == dir_id && d.is_available(core))
            .context("Team directory is not available")?;
        Ok((core, dir))
    }

    async fn mint_dir_attestation(
        &self,
        core: &Core,
        session: &Arc<super::HostedSession>,
        dir: &dyn super::TeamDirectory,
        invalidate: bool,
    ) -> Result<super::HostedAtt> {
        session.ensure_live()?;
        let (root, host_id) = (self.root.clone(), self.host_id.clone());
        let local_ep = tokio::task::spawn_blocking(move || load_local_ep(&root, &host_id))
            .await
            .context("joining local endpoint key load")??;
        if invalidate {
            dir.invalidate_attestation(core, local_ep);
        }
        let tok = session
            .run(dir.mint_attestation(core, local_ep))
            .await?
            .filter(|t| !t.is_empty())
            .context("Team directory did not return an attestation")?;
        Ok((tok, Arc::clone(session)))
    }

    async fn resolve_route_targets(
        &self,
        r: &RemoteRoute,
    ) -> Result<(
        Vec<(TeamPeerRecord, String)>,
        Option<super::HostedAtt>,
        Option<i64>,
    )> {
        let Some(dir_id) = r.namespace.strip_prefix("dir:") else {
            bail!("Hosted directory route required");
        };
        let (core, dir) = self.hosted_directory(dir_id)?;
        let session =
            super::sync_hosted_session(core).context("Hosted team sharing is not active")?;
        let allowed = super::decode_route_hosts(&r.host_id);
        let host_filter = (allowed.len() == 1).then(|| allowed[0].as_str());
        let mut candidates: Vec<(bool, usize, i64, TeamPeerRecord, String)> = session
            .run(dir.resolve_owner_hosts(core, &r.owner_id, host_filter))
            .await?
            .into_iter()
            .filter_map(|h| {
                let rank = if allowed.is_empty() {
                    0
                } else {
                    allowed.iter().position(|w| w == &h.host_id)?
                };
                let (stale, ver, hid) = (
                    h.applied_version < r.version,
                    h.applied_version,
                    h.host_id.clone(),
                );
                Some((stale, rank, ver, hosted_peer_from_dir_host(core, h)?, hid))
            })
            .collect();
        candidates.sort_by_key(|(stale, rank, ver, p, _)| {
            (
                *stale,
                *rank,
                std::cmp::Reverse(*ver),
                std::cmp::Reverse(p.added_at_ms),
            )
        });
        ensure!(
            !candidates.is_empty(),
            "No active host found for teammate share"
        );
        let att = self
            .mint_dir_attestation(core, &session, &*dir, false)
            .await?;
        Ok((
            candidates
                .into_iter()
                .map(|(_, _, _, p, hid)| (p, hid))
                .collect(),
            Some(att),
            Some(r.version),
        ))
    }

    pub(super) async fn remint_route_attestation(
        &self,
        r: &RemoteRoute,
        session: &Arc<super::HostedSession>,
    ) -> Result<Option<super::HostedAtt>> {
        let Some(dir_id) = r.namespace.strip_prefix("dir:") else {
            return Ok(None);
        };
        let (core, dir) = self.hosted_directory(dir_id)?;
        Ok(Some(
            self.mint_dir_attestation(core, session, &*dir, true)
                .await?,
        ))
    }

    async fn invalidate_route_attestation(&self, r: &RemoteRoute) {
        let Some(dir_id) = r.namespace.strip_prefix("dir:") else {
            return;
        };
        let Ok((core, dir)) = self.hosted_directory(dir_id) else {
            return;
        };
        let (root, host_id) = (self.root.clone(), self.host_id.clone());
        if let Ok(Ok(local_ep)) =
            tokio::task::spawn_blocking(move || load_local_ep(&root, &host_id)).await
        {
            dir.invalidate_attestation(core, local_ep);
        }
    }

    async fn rpc_across_targets(
        &self,
        r: &RemoteRoute,
        req: &TeamRequest,
    ) -> Result<(TeamResponse, String, Option<Arc<super::HostedSession>>)> {
        let (targets, mut att, _) = self.resolve_route_targets(r).await?;
        let hs = att.as_ref().map(|a| Arc::clone(&a.1));
        let mut reminted = false;
        let (mut last_resp, mut last_err) = (None, None);
        for (peer, hid) in targets {
            let mut res = self.rpc_checked(&peer, att.clone(), req, false).await;
            if !reminted
                && let Some(ref s) = hs
                && is_rpc_attestation_expired(&res)
            {
                reminted = true;
                att = self.remint_route_attestation(r, s).await?;
                res = self.rpc_checked(&peer, att.clone(), req, false).await;
            }
            match res {
                Ok((TeamResponse::Error { code, message }, _))
                    if is_retryable_host_refusal(&code) =>
                {
                    last_resp = Some((TeamResponse::Error { code, message }, hid));
                }
                Ok((TeamResponse::Brief { brief: None }, _)) => {
                    last_resp = Some((TeamResponse::Brief { brief: None }, hid));
                }
                Ok((resp, _)) => return Ok((resp, hid, hs)),
                Err(err) => last_err = Some(err),
            }
        }
        if let Some((resp, hid)) = last_resp {
            return Ok((resp, hid, hs));
        }
        Err(last_err.unwrap_or_else(|| anyhow!("No active host found for teammate share")))
    }

    async fn save_pending_request_route(
        &self,
        req_id: &str,
        peer_id: &str,
        from: &str,
        r: &RemoteRoute,
        cand_host_id: &str,
        hosted_session: Option<&Arc<super::HostedSession>>,
    ) -> Result<()> {
        let probe = r.namespace.strip_prefix("dir:").map(|dir_id| {
            (
                dir_id.to_owned(),
                r.owner_id.clone(),
                (!cand_host_id.trim().is_empty()).then(|| cand_host_id.to_owned()),
                (!r.object_id.trim().is_empty()).then(|| r.object_id.clone()),
            )
        });
        let (is_hosted_route, hosted_session) = (hosted_session.is_some(), hosted_session.cloned());
        let (root, host, core_opt) = (self.root.clone(), self.host_id.clone(), self.core.clone());
        let now = chrono::Utc::now().timestamp_millis();
        let route = RemoteRequestRoute {
            request_id: req_id.into(),
            peer_id: peer_id.into(),
            caller_thread_id: from.into(),
            share_id: r.root_share_id.clone(),
            deadline_ms: now.saturating_add(REQUEST_ROUTE_TTL_MS),
            state: if is_hosted_route {
                "pending_hosted"
            } else {
                "pending"
            }
            .into(),
        };
        let rt = tokio::runtime::Handle::current();
        let res = tokio::task::spawn_blocking(move || {
            #[cfg(test)]
            super::rpcs::test_hook("before_save_pending_request_route_lock", &route.request_id);
            let _g = super::rpcs::lock_share_mutations();
            hosted_session
                .as_deref()
                .map_or(Ok(()), super::HostedSession::ensure_live)?;
            if is_hosted_route && let Some(ref core) = core_opt {
                super::set_hosted_outbound_fence_durable(&mut core.state.store.lock(), true)?;
                // Schedule independent expiry/recovery INSIDE the blocking closure right after
                // raising the fence so cancelling the outer tool future cannot strand `uv=10`.
                schedule_hosted_fence_reconcile_on(core, &rt);
            }
            let mut db = TeamSharingDb::open(&root, &host)?;
            db.upsert_hosted_request_route_durable(
                &route,
                hosted_session.as_deref().and_then(|s| s.owner()),
                probe.as_ref(),
            )
            .inspect_err(|_| {
                if is_hosted_route && let Some(ref core) = core_opt {
                    super::lower_hosted_fence_if_idle(core, &db, now);
                }
            })
        })
        .await
        .context("joining request route save")?;
        if res.is_ok()
            && is_hosted_route
            && let Some(ref core) = self.core
        {
            emit_hosted_waits_changed(core);
        }
        res
    }

    async fn cleanup_rejected_request_route(&self, req_id: &str, is_hosted_route: bool) {
        let (root, core_opt, req_id) = (self.root.clone(), self.core.clone(), req_id.to_owned());
        let now = chrono::Utc::now().timestamp_millis();
        let _ = tokio::task::spawn_blocking(move || {
            let _g = super::rpcs::lock_share_mutations();
            if let Ok(Some(mut db)) = TeamSharingDb::open_if_exists(&root) {
                let _ = db.delete_request_route(&req_id);
                if is_hosted_route && let Some(ref core) = core_opt {
                    super::lower_hosted_fence_if_idle(core, &db, now);
                }
            }
        })
        .await;
        if is_hosted_route && let Some(ref core) = self.core {
            emit_hosted_waits_changed(core);
        }
    }

    async fn cache_discovered_brief_routes(
        &self,
        r: &RemoteRoute,
        serving_host: &str,
        rec: &super::ExternalThreadRecords,
        hosted: Option<&Arc<super::HostedSession>>,
    ) {
        let Some(docs) = rec.records.get("artifacts").and_then(Value::as_array) else {
            return;
        };
        let exp = chrono::Utc::now()
            .timestamp_millis()
            .saturating_add(ROUTE_LEASE_MS);
        let ns = r.namespace.clone();
        let brief_host = if serving_host.is_empty() {
            r.host_id.clone()
        } else {
            serving_host.to_owned()
        };
        let brief_routes: Vec<RemoteRoute> = docs
            .iter()
            .filter(|d| d["kind"].as_str() == Some("brief"))
            .filter_map(|d| d["id"].as_str().filter(|s| !s.is_empty()))
            .map(|id| RemoteRoute {
                namespace: ns.clone(),
                root_share_id: r.root_share_id.clone(),
                version: r.version,
                object_kind: "brief".into(),
                object_id: id.to_owned(),
                owner_id: r.owner_id.clone(),
                host_id: brief_host.clone(),
                expires_at_ms: exp,
            })
            .collect();
        if brief_routes.is_empty() {
            return;
        }
        if let Some(s) = hosted.cloned() {
            let _ = with_team_db_mut(&self.root, &self.host_id, move |db| {
                s.ensure_live()?;
                db.upsert_remote_routes_batch(&brief_routes)
            })
            .await;
        }
    }
}

impl ExternalTeamTransport for IrohTeamTransport {
    fn read_thread<'a>(
        &'a self,
        r: &'a RemoteRoute,
        view: ThreadView,
        before: Option<i64>,
    ) -> ExtFut<'a, ExternalReadThreadResponse> {
        Box::pin(async move {
            let min_ver = r.namespace.starts_with("dir:").then_some(r.version);
            let req = TeamRequest::ReadThread {
                share_id: r.root_share_id.clone(),
                thread_id: r.object_id.clone(),
                view,
                before,
                min_share_set_version: min_ver,
            };
            let (resp, serving_host, hosted) = self.rpc_across_targets(r, &req).await?;
            match resp {
                TeamResponse::Thread(resp) => {
                    if let ExternalReadThreadResponse::Records(ref rec) = resp {
                        self.cache_discovered_brief_routes(r, &serving_host, rec, hosted.as_ref())
                            .await;
                    }
                    Ok(resp)
                }
                other => Err(resp_err(other, "ReadThread")),
            }
        })
    }

    fn read_brief<'a>(
        &'a self,
        r: &'a RemoteRoute,
        id: &'a str,
    ) -> ExtFut<'a, Option<ExternalBrief>> {
        Box::pin(async move {
            let min_ver = r.namespace.starts_with("dir:").then_some(r.version);
            let req = TeamRequest::ReadBrief {
                share_id: r.root_share_id.clone(),
                brief_id: id.into(),
                min_share_set_version: min_ver,
            };
            match self.rpc_across_targets(r, &req).await?.0 {
                TeamResponse::Brief { brief } => Ok(brief),
                other => Err(resp_err(other, "ReadBrief")),
            }
        })
    }

    fn warp_send<'a>(
        &'a self,
        r: &'a RemoteRoute,
        from: &'a str,
        req_id: &'a str,
        kind: ExternalContextKind,
        text: &'a str,
    ) -> ExtFut<'a, Value> {
        Box::pin(async move {
            let (targets, mut att, min_ver) = self.resolve_route_targets(r).await?;
            let hosted_session = att.as_ref().map(|a| Arc::clone(&a.1));
            let mut reminted = false;
            let is_request = kind == ExternalContextKind::Request;
            let is_hosted_route = hosted_session.is_some();
            let _in_flight = (is_request && is_hosted_route).then(|| {
                let k = (self.root.clone(), req_id.to_owned());
                IN_FLIGHT_HOSTED_SENDS.lock().insert(k.clone());
                InFlightSendGuard(k)
            });
            let req = TeamRequest::WarpSend {
                share_id: r.root_share_id.clone(),
                thread_id: r.object_id.clone(),
                from_thread_id: from.into(),
                request_id: req_id.into(),
                kind,
                text: text.into(),
                min_share_set_version: min_ver,
            };
            let mut last_err = None;
            for (cand, cand_host_id) in targets {
                let cand_ep: EndpointId = match cand.peer_id.parse() {
                    Ok(ep) => ep,
                    Err(_) => {
                        last_err = Some(anyhow!("Invalid peer endpoint ID"));
                        continue;
                    }
                };
                let key = (cand_ep, att.is_some());
                let mut lease = self.acquire_lease(hosted_session.as_ref())?;
                let mut conn_res = self.connect_target(&cand, att.clone(), &mut lease).await;
                if !reminted
                    && let Some(ref s) = hosted_session
                    && conn_res.as_ref().is_err_and(is_attestation_expired_err)
                {
                    reminted = true;
                    att = self.remint_route_attestation(r, s).await?;
                    conn_res = self.connect_target(&cand, att.clone(), &mut lease).await;
                }
                let mut conn = match conn_res {
                    Ok((_, _, false)) if is_request => {
                        last_err = Some(anyhow!("{NO_REPLY_ERR}"));
                        continue;
                    }
                    Ok((conn, _, _)) => {
                        drop(lease);
                        conn
                    }
                    Err(err) => {
                        last_err = Some(err);
                        continue;
                    }
                };
                if is_request {
                    self.save_pending_request_route(
                        req_id,
                        &cand.peer_id,
                        from,
                        r,
                        &cand_host_id,
                        hosted_session.as_ref(),
                    )
                    .await?;
                }
                let mut lease = match self.acquire_lease(hosted_session.as_ref()) {
                    Ok(l) => l,
                    Err(err) => {
                        if is_request {
                            self.cleanup_rejected_request_route(req_id, is_hosted_route)
                                .await;
                        }
                        return Err(err);
                    }
                };
                // If `conn` closed during `save_pending_request_route` BEFORE writing any byte of
                // `WarpSend`, clean up and reconnect cleanly (preserving single-retry on expiry).
                if conn.close_reason().is_some() {
                    self.evict_if_same(key, &conn);
                    if is_request {
                        self.cleanup_rejected_request_route(req_id, is_hosted_route)
                            .await;
                    }
                    let mut reconn = self.connect_target(&cand, att.clone(), &mut lease).await;
                    if !reminted
                        && let Some(ref s) = hosted_session
                        && reconn.as_ref().is_err_and(is_attestation_expired_err)
                    {
                        reminted = true;
                        att = self.remint_route_attestation(r, s).await?;
                        reconn = self.connect_target(&cand, att.clone(), &mut lease).await;
                    }
                    match reconn {
                        Ok((_, _, false)) if is_request => {
                            last_err = Some(anyhow!("{NO_REPLY_ERR}"));
                            continue;
                        }
                        Ok((fresh, _, _)) => {
                            conn = fresh;
                            if is_request {
                                self.save_pending_request_route(
                                    req_id,
                                    &cand.peer_id,
                                    from,
                                    r,
                                    &cand_host_id,
                                    hosted_session.as_ref(),
                                )
                                .await?;
                            }
                        }
                        Err(err) => {
                            last_err = Some(err);
                            continue;
                        }
                    }
                }
                let retry_allowed = self.retry_allowed(hosted_session.as_ref());
                let mut rpc_res = match exchange_with_lease(&conn, &req, &mut lease).await {
                    Ok(resp) => {
                        if matches!(
                            &resp,
                            TeamResponse::Error { code, .. } if code == "attestation_expired"
                        ) {
                            self.evict_if_same(key, &conn);
                        } else if let Some(e) = self.pool.lock().conns.get_mut(&key) {
                            e.last_used = Instant::now();
                        }
                        (resp, false)
                    }
                    Err(_) if retry_allowed => {
                        self.evict_if_same(key, &conn);
                        let (fresh, _, fresh_replies) =
                            match self.connect_target(&cand, att.clone(), &mut lease).await {
                                Ok(v) => v,
                                Err(err) => {
                                    if att.is_some() && is_attestation_expired_err(&err) {
                                        self.invalidate_route_attestation(r).await;
                                    }
                                    return Err(err);
                                }
                            };
                        ensure!(!is_request || fresh_replies, "{NO_REPLY_ERR}");
                        let resp = exchange_with_lease(&fresh, &req, &mut lease).await?;
                        if matches!(
                            &resp,
                            TeamResponse::Error { code, .. } if code == "attestation_expired"
                        ) {
                            self.evict_if_same(key, &fresh);
                            if att.is_some() {
                                self.invalidate_route_attestation(r).await;
                            }
                        } else if let Some(e) = self.pool.lock().conns.get_mut(&key) {
                            e.last_used = Instant::now();
                        }
                        (resp, true)
                    }
                    Err(err) => {
                        self.evict_if_same(key, &conn);
                        return Err(err);
                    }
                };
                // On a guaranteed pre-acceptance `attestation_expired` refusal (`retried == false`),
                // clean up the pending route, invalidate + re-mint ONCE, reconnect, and retry ONCE.
                if !reminted
                    && let Some(ref s) = hosted_session
                    && matches!(
                        &rpc_res,
                        (TeamResponse::Error { code, .. }, false) if code == "attestation_expired"
                    )
                {
                    if is_request {
                        self.cleanup_rejected_request_route(req_id, is_hosted_route)
                            .await;
                    }
                    reminted = true;
                    att = self.remint_route_attestation(r, s).await?;
                    let mut retry_lease = self.acquire_lease(hosted_session.as_ref())?;
                    let fresh_conn = match self
                        .connect_target(&cand, att.clone(), &mut retry_lease)
                        .await
                    {
                        Ok((_, _, false)) if is_request => {
                            last_err = Some(anyhow!("{NO_REPLY_ERR}"));
                            continue;
                        }
                        Ok((fresh, _, _)) => fresh,
                        Err(err) => {
                            last_err = Some(err);
                            continue;
                        }
                    };
                    if is_request {
                        self.save_pending_request_route(
                            req_id,
                            &cand.peer_id,
                            from,
                            r,
                            &cand_host_id,
                            hosted_session.as_ref(),
                        )
                        .await?;
                    }
                    let resp = exchange_with_lease(&fresh_conn, &req, &mut retry_lease).await?;
                    if matches!(
                        &resp,
                        TeamResponse::Error { code, .. } if code == "attestation_expired"
                    ) {
                        self.evict_if_same(key, &fresh_conn);
                    } else if let Some(e) = self.pool.lock().conns.get_mut(&key) {
                        e.last_used = Instant::now();
                    }
                    rpc_res = (resp, false);
                }
                match rpc_res {
                    (
                        TeamResponse::WarpSent {
                            request_id,
                            queued_id,
                        },
                        _,
                    ) => {
                        ensure!(request_id == req_id, "Unexpected WarpSend response");
                        return Ok(json!({"requestId": request_id, "queuedId": queued_id}));
                    }
                    // Only clean up / fall back when the FIRST attempt received a pre-acceptance
                    // refusal: if `retried` is true, the original pooled attempt may already have
                    // accepted the request before its ACK was lost, so we must keep the reply route.
                    (TeamResponse::Error { code, message }, false)
                        if is_pre_acceptance_refusal(&code) =>
                    {
                        if is_request {
                            self.cleanup_rejected_request_route(req_id, is_hosted_route)
                                .await;
                        }
                        let retryable = is_retryable_host_refusal(&code);
                        let err = resp_err(TeamResponse::Error { code, message }, "WarpSend");
                        if retryable {
                            last_err = Some(err);
                            continue;
                        }
                        return Err(err);
                    }
                    // Ambiguous outcome (pooled retry, `internal` after durable enqueue, or
                    // unexpected variant): preserve pending route/fence and NEVER retry elsewhere.
                    (other, _) => return Err(resp_err(other, "WarpSend")),
                }
            }
            Err(last_err.unwrap_or_else(|| anyhow!("No active host found for teammate share")))
        })
    }
}

pub struct HostedShareDiscovery {
    pub threads: Vec<ExternalThreadSummary>,
    pub truncated: bool,
    pub errors: Vec<String>,
}

fn fresher_or_higher_rank(
    cand: &ExternalThreadSummary,
    cand_rank: usize,
    cur: &ExternalThreadSummary,
    cur_rank: usize,
) -> bool {
    let parse_ts = |s: &str| {
        chrono::DateTime::parse_from_rfc3339(s)
            .ok()
            .map(|dt| dt.with_timezone(&chrono::Utc))
    };
    match (parse_ts(&cand.updated_at), parse_ts(&cur.updated_at)) {
        (Some(a), Some(b)) if a != b => a > b,
        (Some(_), None) => true,
        (None, Some(_)) => false,
        _ => cand_rank < cur_rank,
    }
}

fn is_pre_acceptance_refusal(code: &str) -> bool {
    matches!(
        code,
        "not_found"
            | "revoked"
            | "attestation_expired"
            | "permission_denied"
            | "version_stale"
            | "writes_paused"
            | "team_off"
            | "bad_request"
            | "busy"
    )
}

fn is_retryable_host_refusal(code: &str) -> bool {
    matches!(code, "version_stale" | "not_found" | "busy")
}

pub(crate) fn hosted_share_route(s: &DirectoryShare, ns: &str, exp: i64) -> RemoteRoute {
    RemoteRoute {
        namespace: ns.to_owned(),
        root_share_id: s.share_id.clone(),
        version: s.version,
        object_kind: s.target_kind.as_str().to_owned(),
        object_id: s.target_id.clone(),
        owner_id: s.owner_id.clone(),
        host_id: super::encode_route_hosts(&s.host_ids),
        expires_at_ms: exp,
    }
}

fn is_old_peer_members_code(code: &str) -> bool {
    matches!(code, "bad_request" | "unsupported" | "unsupported_version")
}

async fn with_team_db_mut<T, F>(root: &Path, host: &str, f: F) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce(&mut TeamSharingDb) -> Result<T> + Send + 'static,
{
    let (root, host) = (root.to_path_buf(), host.to_owned());
    tokio::task::spawn_blocking(move || {
        let _g = super::rpcs::lock_share_mutations();
        f(&mut TeamSharingDb::open(&root, &host)?)
    })
    .await
    .context("joining team db update")?
}

pub(crate) fn hosted_share_root_route(s: &DirectoryShare, ns: &str, exp: i64) -> RemoteRoute {
    RemoteRoute {
        object_kind: "share".to_owned(),
        object_id: s.share_id.clone(),
        ..hosted_share_route(s, ns, exp)
    }
}

#[cfg(test)]
pub(crate) async fn sync_hosted_directory_routes(
    root: &Path,
    host: &str,
    namespace: String,
    shares: &[DirectoryShare],
) -> Result<()> {
    let s = super::HostedSession::new_for_test(root.to_path_buf());
    sync_hosted_directory_routes_for_session(root, host, &s, namespace, None, shares).await
}

pub(crate) async fn sync_hosted_directory_routes_for_session(
    root: &Path,
    host: &str,
    session: &Arc<super::HostedSession>,
    namespace: String,
    owner_check: Option<Option<String>>,
    shares: &[DirectoryShare],
) -> Result<()> {
    session.ensure_live()?;
    let session = Arc::clone(session);
    let now = chrono::Utc::now().timestamp_millis();
    let exp = now.saturating_add(ROUTE_LEASE_MS);
    let mut active_shares = Vec::with_capacity(shares.len());
    let mut routes = Vec::with_capacity(shares.len() * 2);
    for s in shares {
        let normalized_hosts = super::decode_route_hosts(&super::encode_route_hosts(&s.host_ids));
        active_shares.push((s.share_id.clone(), s.version, normalized_hosts));
        routes.push(hosted_share_route(s, &namespace, exp));
        routes.push(hosted_share_root_route(s, &namespace, exp));
    }
    with_team_db_mut(root, host, move |db| {
        session.ensure_live()?;
        db.sync_hosted_directory_routes_for_owner(
            &namespace,
            owner_check.as_ref().map(Option::as_deref),
            &active_shares,
            &routes,
            now,
        )
    })
    .await
}

#[cfg(test)]
pub(crate) async fn save_remote_routes(
    root: &Path,
    host: &str,
    routes: Vec<RemoteRoute>,
) -> Result<()> {
    if routes.is_empty() {
        return Ok(());
    }
    with_team_db_mut(root, host, move |db| db.upsert_remote_routes_batch(&routes)).await
}

pub fn shared_transport(c: &Core) -> Arc<IrohTeamTransport> {
    TRANSPORTS
        .lock()
        .entry((c.state.root.clone(), c.state.host.clone()))
        .or_insert_with(|| IrohTeamTransport::for_daemon(c))
        .clone()
}

fn for_root(root: &Path, f: impl Fn(&IrohTeamTransport)) {
    let list: Vec<_> = TRANSPORTS
        .lock()
        .iter()
        .filter(|((r, _), _)| r == root)
        .map(|(_, t)| t.clone())
        .collect();
    list.iter().for_each(|t| f(t));
}

pub(crate) fn evict_hosted_session_for_root(root: &Path, session: &super::HostedSession) {
    for_root(root, |t| t.evict_hosted_session(session));
    HOSTED_PEER_RELAYS.lock().remove(root);
    OUTBOX.lock().last_attest_refresh.remove(root);
}

pub(crate) fn clear_outbound_pool(root: &Path) {
    for_root(root, |t| t.clear());
    HOSTED_PEER_RELAYS.lock().remove(root);
    let stops: Vec<_> = {
        let mut g = OUTBOX.lock();
        g.last_attest_refresh.remove(root);
        let keys: Vec<_> = g
            .workers
            .keys()
            .filter(|(r, _)| r == root)
            .cloned()
            .collect();
        keys.into_iter()
            .filter_map(|k| g.workers.remove(&k))
            .collect()
    };
    for tx in stops {
        let _ = tx.send(true);
    }
}

fn outbox_notify(root: &Path) -> Arc<Notify> {
    OUTBOX
        .lock()
        .notify
        .entry(root.to_path_buf())
        .or_insert_with(|| Arc::new(Notify::new()))
        .clone()
}

fn build_outbox_entry(
    reply: &crate::delegation::UndeliveredExternalReply,
    now: i64,
) -> TeamReplyOutboxEntry {
    let make_payload = |text: &str, truncated: bool| {
        let mut obj = json!({
            "externalRequestId": reply.external_request_id,
            "shareId": reply.share_id,
            "threadId": reply.thread_id,
            "failed": reply.failed,
            "text": text,
            "truncated": truncated,
        });
        if let Some(e) = &reply.caller_email {
            obj["callerEmail"] = json!(e);
        }
        if let Some(d) = &reply.caller_company_domain {
            obj["callerCompanyDomain"] = json!(d);
        }
        if reply.caller_verified_org {
            obj["callerVerifiedOrg"] = json!(true);
        }
        obj
    };
    let fits = |text: &str, truncated: bool| -> bool {
        let raw = json!({"thread": reply.thread_id, "requestId": reply.external_request_id, "payload": make_payload(text, truncated)}).to_string();
        super::frame_external_context(
            ExternalContextKind::Reply,
            &reply.peer_id,
            &reply.share_id,
            &raw,
        )
        .len()
            <= MAX_REPLY_FRAMED_BYTES
    };
    let mut end = reply
        .text
        .char_indices()
        .nth(MAX_REPLY_TEXT_CHARS)
        .map_or(reply.text.len(), |(i, _)| i);
    let mut truncated_flag = end < reply.text.len();
    if !fits(&reply.text[..end], truncated_flag) {
        truncated_flag = true;
        let (mut lo, mut hi) = (0usize, end);
        while lo < hi {
            let mid = reply.text.floor_char_boundary(lo + (hi - lo).div_ceil(2));
            if mid <= lo {
                break;
            }
            if fits(&reply.text[..mid], true) {
                lo = mid;
            } else {
                hi = reply.text.floor_char_boundary(mid - 1);
            }
        }
        end = lo;
    }
    TeamReplyOutboxEntry {
        request_id: reply.local_request_id.clone(),
        peer_id: reply.peer_id.clone(),
        payload_json: make_payload(&reply.text[..end], truncated_flag).to_string(),
        attempts: 0,
        next_retry_ms: now,
        deadline_ms: now.saturating_add(REQUEST_ROUTE_TTL_MS),
    }
}

static OUTBOX_DB_LOCK: Mutex<()> = Mutex::new(());

pub(crate) fn lock_outbox_db() -> parking_lot::MutexGuard<'static, ()> {
    OUTBOX_DB_LOCK.lock()
}

pub(crate) fn ack_outbox_replies(root: &Path, ids: &[String]) {
    if !ids.is_empty() {
        let _g = lock_outbox_db();
        if let Ok(Some(mut db)) = TeamSharingDb::open_if_exists(root) {
            for id in ids {
                let _ = db.ack_reply(id);
            }
        }
    }
}

pub(crate) fn enqueue_settled_external_replies(root: &Path, settled: &[SettledEntry]) {
    // Exit 4 (post-commit enqueue): verify provenance via `hosted_settlement_may_proceed`.
    let mut host = None;
    let mut replies = Vec::new();
    for e in settled.iter().filter(|e| e.expects_external_reply) {
        if let Caller::ExternalTeam {
            peer_id,
            email,
            company_domain,
            verified_org,
            share_id,
            request_id,
        } = &e.caller
            && !request_id.is_empty()
        {
            if (email.is_some() || *verified_org)
                && !super::hosted_root_may_proceed(root, |s| {
                    s.is_live() && e.hosted_owner.as_deref() == s.owner()
                })
            {
                continue;
            }
            host.get_or_insert(e.host.as_str());
            replies.push(crate::delegation::UndeliveredExternalReply {
                local_request_id: e.request_id.clone(),
                external_request_id: request_id.clone(),
                peer_id: peer_id.clone(),
                caller_email: email.clone(),
                caller_company_domain: company_domain.clone(),
                caller_verified_org: *verified_org,
                share_id: share_id.clone(),
                thread_id: e.thread_id.clone(),
                failed: e.failed,
                text: e.text.clone(),
            });
        }
    }
    let Some(host) = host else { return };
    let now = chrono::Utc::now().timestamp_millis();
    {
        let _g = lock_outbox_db();
        let Ok(mut db) = TeamSharingDb::open(root, host) else {
            invalidate_reconcile(root);
            outbox_notify(root).notify_one();
            warn!("failed opening team-sharing.sqlite to enqueue external replies");
            return;
        };
        for reply in &replies {
            if let Err(err) = db.enqueue_reply(&build_outbox_entry(reply, now)) {
                invalidate_reconcile(root);
                warn!(error = %format!("{err:#}"), "failed enqueuing external reply");
            }
        }
    }
    outbox_notify(root).notify_one();
}

#[derive(Clone, Default)]
pub(super) struct ReplyCaller {
    pub(super) email: Option<String>,
    pub(super) company_domain: Option<String>,
    pub(super) verified_org: bool,
}

impl ReplyCaller {
    fn is_hosted(&self) -> bool {
        self.email.is_some() || self.verified_org
    }
}

#[derive(Clone)]
pub(super) struct OutboxPayload {
    pub(super) local_id: String,
    pub(super) ext_id: String,
    pub(super) share_id: String,
    pub(super) thread_id: String,
    pub(super) caller: ReplyCaller,
    pub(super) payload: Value,
}

pub(super) fn parse_outbox_payload(local_id: &str, raw: &str) -> Option<OutboxPayload> {
    let mut v = serde_json::from_str::<Value>(raw).ok()?;
    let (ext_id, share_id, thread_id) = (
        v["externalRequestId"].as_str()?.to_owned(),
        v["shareId"].as_str()?.to_owned(),
        v["threadId"].as_str()?.to_owned(),
    );
    let m = v.as_object_mut()?;
    let take_str = |m: &mut serde_json::Map<String, Value>, k| {
        m.remove(k).and_then(|x| x.as_str().map(str::to_owned))
    };
    let caller = ReplyCaller {
        email: take_str(m, "callerEmail"),
        company_domain: take_str(m, "callerCompanyDomain"),
        verified_org: m
            .remove("callerVerifiedOrg")
            .and_then(|x| x.as_bool())
            .unwrap_or(false),
    };
    Some(OutboxPayload {
        local_id: local_id.to_owned(),
        ext_id,
        share_id,
        thread_id,
        caller,
        payload: v,
    })
}

fn outbox_may_proceed(
    st: &crate::store::Store,
    msg: &OutboxPayload,
    session: Option<&super::HostedSession>,
) -> Result<bool> {
    if let Some(s) = session
        && (msg.local_id.is_empty() || !super::hosted_may_proceed(st, &msg.local_id, s)?)
    {
        return Ok(false);
    }
    Ok(msg.local_id.is_empty() || st.external_reply_deliverable(&msg.thread_id, &msg.local_id)?)
}

pub(super) async fn reply_still_authorized_async(
    c: &Core,
    peer_id: &str,
    msg: &OutboxPayload,
    hosted_session: Option<&Arc<super::HostedSession>>,
) -> Result<bool> {
    let (core, peer_id, msg, hosted_session) = (
        c.clone(),
        peer_id.to_owned(),
        msg.clone(),
        hosted_session.cloned(),
    );
    tokio::task::spawn_blocking(move || {
        if peer_id.parse::<EndpointId>().is_err() {
            return Ok(false);
        }
        let cfg = core.state.config.lock().team_sharing;
        if !sharing_enabled(&core) {
            return Ok(false);
        }
        let is_hosted = msg.caller.is_hosted();
        let Some(db) = TeamSharingDb::open_if_exists_read_only(&core.state.root)? else {
            return Ok(false);
        };
        if is_hosted {
            if !cfg.hosted_directory_enabled {
                bail!("Hosted directory temporarily disabled");
            }
            if let Some(sub) = super::hosted_owner_check(&core) {
                if sub.is_none() {
                    bail!("Hosted directory session unavailable");
                }
                if let Some(err) = db.directory_owner_block_reason(sub.as_deref())? {
                    bail!("{err}");
                }
            }
            if let Some(err) = db.directory_policy_freshness_error()? {
                bail!("{err}");
            }
        }
        if !is_hosted {
            return Ok(false);
        }
        let ext_caller = ExternalCallerIdentity {
            peer_id,
            email: msg.caller.email.clone(),
            company_domain: msg.caller.company_domain.clone(),
            verified_org: msg.caller.verified_org,
        };
        let st = core.state.reader.lock();
        if hosted_session.as_deref().is_some_and(|s| !s.is_live()) {
            bail!("Hosted session ended");
        }
        if !outbox_may_proceed(&st, &msg, hosted_session.as_deref())? {
            if hosted_session.as_deref().is_some_and(|s| !s.is_live()) {
                bail!("Hosted session ended");
            }
            return Ok(false);
        }
        let req = ShareAccessRequest {
            caller: &ext_caller,
            share_id: &msg.share_id,
            target_thread_id: &msg.thread_id,
            mode: ExternalAccessMode::Read,
            min_share_set_version: None,
        };
        match evaluate_share_access(&st, &db, &cfg, req)? {
            Ok(_) => Ok(true),
            Err(super::AuthDenyReason::SharingOff)
                if is_hosted && cfg.iroh_enabled != Some(false) =>
            {
                bail!("Hosted directory policy expired")
            }
            Err(_) => Ok(false),
        }
    })
    .await
    .context("joining reply authorization re-check")?
}

async fn finish_outbox_entry(
    core: Core,
    local_id: String,
    attempts: i64,
    done: bool,
) -> Result<()> {
    tokio::task::spawn_blocking(move || {
        if done {
            core.state
                .store
                .lock()
                .mark_external_reply_delivered(&local_id)?;
        }
        let _g = lock_outbox_db();
        if let Some(mut db) = TeamSharingDb::open_if_exists(&core.state.root)? {
            if done {
                db.ack_reply(&local_id)?;
            } else {
                let backoff = (5_000_i64 << attempts.min(4)).min(60_000);
                db.mark_reply_attempt(
                    &local_id,
                    chrono::Utc::now()
                        .timestamp_millis()
                        .saturating_add(backoff),
                )?;
            }
        }
        Ok(())
    })
    .await
    .context("joining outbox entry update")?
}

#[derive(Default)]
pub(super) struct FlushAttState {
    cached: Option<(Arc<super::HostedSession>, Option<String>)>,
    refreshed: bool,
}

pub(super) async fn deliver_hosted_outbox_entry(
    c: &Core,
    transport: &IrohTeamTransport,
    session: &Arc<super::HostedSession>,
    local_ep: Option<EndpointId>,
    flush_att: &mut FlushAttState,
    peer_id: &str,
    msg: OutboxPayload,
) -> DeliverOutcome {
    if !sharing_enabled(c) {
        return DeliverOutcome::PermanentReject;
    }
    if !session.is_live() {
        flush_att.cached = None;
        return DeliverOutcome::TransientError;
    }
    match outbox_may_proceed(&c.state.reader.lock(), &msg, Some(session)) {
        Ok(true) => {}
        Ok(false) if !session.is_live() => {
            flush_att.cached = None;
            return DeliverOutcome::TransientError;
        }
        Ok(false) => return DeliverOutcome::PermanentReject,
        Err(_) => return DeliverOutcome::TransientError,
    }
    let Ok(target_ep) = peer_id.parse::<EndpointId>() else {
        return DeliverOutcome::PermanentReject;
    };
    if flush_att
        .cached
        .as_ref()
        .is_none_or(|(s, _)| !s.is_live() || !Arc::ptr_eq(s, session))
    {
        let minted = match local_ep {
            Some(ep) => mint_hosted_attestation(c, session, ep).await,
            None => None,
        };
        if !session.is_live() {
            flush_att.cached = None;
            return DeliverOutcome::TransientError;
        }
        flush_att.cached = Some((Arc::clone(session), minted));
    }
    let Some(tok) = flush_att.cached.as_ref().and_then(|(_, t)| t.clone()) else {
        return DeliverOutcome::TransientError;
    };
    let att = (tok, Arc::clone(session));
    let relays = super::iroh_protocol::filter_trusted_hosted_relays(
        c,
        hosted_peer_relays_async(&c.state.root, target_ep).await,
    );
    #[cfg(test)]
    let addrs = HOSTED_PEER_TEST_ADDRS
        .lock()
        .get(&(c.state.root.clone(), target_ep))
        .cloned()
        .unwrap_or_default();
    #[cfg(not(test))]
    let addrs = Vec::new();
    let peer = TeamPeerRecord {
        peer_id: peer_id.to_owned(),
        name: String::new(),
        relays,
        addrs,
        added_at_ms: 0,
    };
    match transport
        .deliver_result_outcome(c, &peer, Some(att), msg)
        .await
    {
        DeliverOutcome::AttestationExpired => {
            let allow_refresh = !flush_att.refreshed && {
                let mut g = OUTBOX.lock();
                let ready = g
                    .last_attest_refresh
                    .get(&c.state.root)
                    .is_none_or(|last| last.elapsed() >= OUTBOX_ATTEST_REFRESH_COOLDOWN);
                if ready {
                    g.last_attest_refresh
                        .insert(c.state.root.clone(), Instant::now());
                }
                ready
            };
            if allow_refresh {
                flush_att.refreshed = true;
                flush_att.cached = None;
                if let Some(ep) = local_ep {
                    invalidate_hosted_attestation(c, ep);
                }
            }
            DeliverOutcome::TransientError
        }
        other => other,
    }
}

pub async fn flush_reply_outbox_with(c: &Core, transport: &IrohTeamTransport) -> Result<usize> {
    let now = chrono::Utc::now().timestamp_millis();
    let target_gen = {
        let mut g = OUTBOX.lock();
        let e = g
            .reconcile_gen
            .entry(c.state.root.clone())
            .or_insert((1, 0));
        (e.0 != e.1).then_some(e.0)
    };
    let core_rec = c.clone();
    let (due, local_ep) = tokio::task::spawn_blocking(move || {
        if let Some(want_gen) = target_gen {
            let missing = core_rec.state.store.lock().undelivered_external_replies()?;
            if !missing.is_empty() {
                let _g = lock_outbox_db();
                let mut db = TeamSharingDb::open(&core_rec.state.root, &core_rec.state.host)?;
                let have: HashSet<String> = db
                    .due_replies(i64::MAX)?
                    .into_iter()
                    .map(|r| r.request_id)
                    .collect();
                for m in missing
                    .into_iter()
                    .filter(|m| !have.contains(&m.local_request_id))
                {
                    db.enqueue_reply(&build_outbox_entry(&m, now))?;
                }
            }
            let mut g = OUTBOX.lock();
            if let Some(e) = g.reconcile_gen.get_mut(&core_rec.state.root)
                && e.0 == want_gen
            {
                e.1 = want_gen;
            }
        }
        let due = {
            let _g = lock_outbox_db();
            match TeamSharingDb::open_if_exists(&core_rec.state.root)? {
                Some(db) => db.due_replies(now)?,
                None => Vec::new(),
            }
        };
        let local_ep = (!due.is_empty())
            .then(|| load_local_ep(&core_rec.state.root, &core_rec.state.host).ok())
            .flatten();
        Ok::<_, anyhow::Error>((due, local_ep))
    })
    .await
    .context("reading team_reply_outbox")??;

    let (mut delivered, mut finish_err) = (0, None);
    // Mint local hosted attestation once per flush (with at most one bounded refresh on expiry).
    let mut flush_att = FlushAttState::default();
    for entry in due {
        let outcome = match (
            now <= entry.deadline_ms,
            parse_outbox_payload(&entry.request_id, &entry.payload_json),
        ) {
            // Preserve unexpired legacy direct-peer replies byte-for-byte intact (neither acked
            // nor marked `externalReplyDelivered = true`) so an upgrade rollback can still deliver
            // them; once past `deadline_ms`, the `_` arm below cleans them up naturally.
            (true, Some(msg)) if !msg.caller.is_hosted() => continue,
            (true, Some(msg)) => match super::sync_hosted_session(c) {
                Some(s) => {
                    deliver_hosted_outbox_entry(
                        c,
                        transport,
                        &s,
                        local_ep,
                        &mut flush_att,
                        &entry.peer_id,
                        msg,
                    )
                    .await
                }
                None if !sharing_enabled(c) => DeliverOutcome::PermanentReject,
                None => {
                    flush_att.cached = None;
                    DeliverOutcome::TransientError
                }
            },
            _ => DeliverOutcome::PermanentReject,
        };
        let done = matches!(
            outcome,
            DeliverOutcome::Delivered | DeliverOutcome::PermanentReject
        );
        if let Err(err) =
            finish_outbox_entry(c.clone(), entry.request_id, entry.attempts, done).await
        {
            if finish_err.is_none() {
                finish_err = Some(err);
            }
            continue;
        }
        delivered += usize::from(matches!(outcome, DeliverOutcome::Delivered));
    }
    if let Some(err) = finish_err {
        return Err(err);
    }
    Ok(delivered)
}

pub(crate) fn should_park_outbox_worker(flush_ok: bool, root: &Path) -> bool {
    flush_ok
        && OUTBOX
            .lock()
            .reconcile_gen
            .get(root)
            .is_some_and(|(w, d)| w == d)
        && match TeamSharingDb::open_if_exists_read_only(root) {
            Ok(None) => true,
            Ok(Some(db)) => db.due_replies(i64::MAX).is_ok_and(|v| v.is_empty()),
            Err(_) => false,
        }
}

enum FenceReconcile {
    Idle,
    WaitUntil(Duration),
    RetrySoon,
}

type FenceReaperMap = HashMap<PathBuf, (Arc<Notify>, bool)>;
static HOSTED_FENCE_REAPER: LazyLock<Mutex<FenceReaperMap>> = LazyLock::new(Default::default);

const EXPIRED_MSG: &str =
    "The teammate's computer never replied to this request; you can send it again.";
const UNAVAILABLE_MSG: &str =
    "The other computer is no longer available; you can send this request again.";
const DISABLED_MSG: &str =
    "Team sharing has been turned off for now; you can send this request again once it is back on.";

fn is_team_sharing_disabled(err: &anyhow::Error) -> bool {
    err.chain().any(|c| c.is::<super::TeamSharingDisabled>())
}

type ProbeLookupCache =
    HashMap<(String, String, Option<String>), Option<Result<Vec<super::DirectoryHost>, ()>>>;

struct ProbeSweep {
    session: Arc<super::HostedSession>,
    start: tokio::time::Instant,
    dead: HashSet<String>,
    left: usize,
}

fn fail_pending_hosted_route_locked(
    c: &Core,
    db: &mut TeamSharingDb,
    rt: &RemoteRequestRoute,
    msg: &str,
    session: Option<&super::HostedSession>,
    wakes: &mut Vec<(String, Option<crate::delegation::PeerEvent>)>,
) -> Result<()> {
    if let Some(s) = session
        && (!s.is_live()
            || db
                .hosted_request_route_owner(&rt.request_id)?
                .as_deref()
                .is_some_and(|o| s.owner() != Some(o)))
    {
        return Ok(());
    }
    let Some(mut cur) = db.get_request_route(&rt.request_id)?.filter(|cur| {
        cur.state == "pending_hosted" && cur.peer_id == rt.peer_id && cur.share_id == rt.share_id
    }) else {
        return Ok(());
    };
    let raw = json!({"requestId": cur.request_id, "expired": true, "message": msg}).to_string();
    let ev = external_reply_peer_event(
        format!("team-reply-expired:{}", cur.request_id),
        &cur.peer_id,
        &cur.share_id,
        &cur.request_id,
        PeerKind::Failure,
        &raw,
    );
    let reply_id = format!("team-reply:{}", cur.request_id);
    if c.state
        .store
        .lock()
        .has_peer_event(&cur.caller_thread_id, &reply_id)?
    {
        wakes.push((cur.caller_thread_id.clone(), None));
        cur.state = "delivered".into();
        return db.mark_request_route_delivered(&cur);
    }
    if session.is_some_and(|s| !s.is_live()) {
        return Ok(());
    }
    // Persist expiry (`deadline_ms = 0`) BEFORE committing `team-reply-expired:*` so a crash or
    // delete failure followed by rollback to a pre-probe `uv=10` binary still rejects late replies
    // via `now > rt.deadline_ms` and reaps the route idempotently.
    if cur.deadline_ms > chrono::Utc::now().timestamp_millis() {
        db.expire_request_route_durable(&cur.request_id)?;
    }
    let wake = c.state.store.lock().with_durable_commit(|st| {
        if st.find_thread(&cur.caller_thread_id)?.is_none() {
            return Ok(None);
        }
        if st.has_peer_event(&cur.caller_thread_id, &ev.id)? {
            return Ok(Some(None));
        }
        match st.insert_peer_event(&cur.caller_thread_id, &ev.from, &ev) {
            Ok(()) => Ok(Some(Some(ev))),
            Err(e) if e.is::<crate::store::Deleted>() => Ok(None),
            Err(e) => Err(e),
        }
    })?;
    if let Some(ev) = wake {
        wakes.push((cur.caller_thread_id, ev));
    }
    db.delete_request_route(&cur.request_id)?;
    Ok(())
}

pub(super) async fn commit_probed_failure(
    core: &Core,
    session: &Arc<super::HostedSession>,
    rt: RemoteRequestRoute,
    msg: &'static str,
) {
    let (c, s) = (core.clone(), Arc::clone(session));
    let _ = tokio::task::spawn_blocking(move || {
        #[cfg(test)]
        super::rpcs::test_hook("before_probe_fail_commit", &rt.request_id);
        let mut wakes = Vec::new();
        {
            let _g = super::rpcs::lock_share_mutations();
            if let Ok(Some(mut db)) = TeamSharingDb::open_if_exists(&c.state.root) {
                let _ =
                    fail_pending_hosted_route_locked(&c, &mut db, &rt, msg, Some(&s), &mut wakes);
                if matches!(db.next_pending_hosted_route_deadline(), Ok(None)) {
                    let _ =
                        super::set_hosted_outbound_fence_durable(&mut c.state.store.lock(), false);
                }
            }
        }
        for (recipient, ev) in wakes {
            let _ = super::iroh_protocol::emit_and_wake_peer(&c, &recipient, ev, true);
        }
        s.set_unreachable(&rt.request_id, None);
        emit_hosted_waits_changed(&c);
    })
    .await;
}

fn note_hosted_reachability(c: &Core, s: &super::HostedSession, id: &str, ok: bool) {
    let arg = (!ok).then(|| {
        let d = test_probe_delay(&c.state.root).unwrap_or(HOSTED_UNREACHABLE_NOTE_AFTER);
        (
            chrono::Utc::now().timestamp_millis(),
            d.max(Duration::from_millis(1)).as_millis() as i64,
        )
    });
    if s.set_unreachable(id, arg) {
        emit_hosted_waits_changed(c);
    }
}

async fn probe_pending_hosted_routes(
    core: &Core,
    sw: &mut ProbeSweep,
    budget: Option<usize>,
) -> usize {
    let session = &sw.session;
    let dirs: HashMap<_, _> = super::directories()
        .into_iter()
        .filter(|d| d.is_available(core))
        .map(|d| (d.id(), d))
        .collect();
    if dirs.is_empty() {
        return 0;
    }
    let (c, s_owner) = (core.clone(), session.owner().map(str::to_owned));
    let mut candidates = tokio::task::spawn_blocking(move || -> Result<_> {
        let Some(db) = TeamSharingDb::open_if_exists_read_only(&c.state.root)? else {
            return Ok(Vec::new());
        };
        let now = chrono::Utc::now().timestamp_millis();
        let skip_fresh = test_probe_delay(&c.state.root).is_none();
        let max_dl = now.saturating_add(REQUEST_ROUTE_TTL_MS - PROBE_MIN_AGE_MS);
        let mut out = Vec::new();
        for rt in db.pending_hosted_routes(now, false)? {
            if IN_FLIGHT_HOSTED_SENDS
                .lock()
                .contains(&(c.state.root.clone(), rt.request_id.clone()))
                || (skip_fresh && rt.deadline_ms > max_dl)
                || db
                    .hosted_request_route_owner(&rt.request_id)?
                    .as_deref()
                    .is_some_and(|o| s_owner.as_deref() != Some(o))
            {
                continue;
            }
            let probe = db.hosted_request_route_probe(&rt.request_id)?.or_else(|| {
                db.active_remote_routes_for_share(&rt.share_id, i64::MIN)
                    .ok()?
                    .into_iter()
                    .find(|r| {
                        r.object_kind == "share"
                            && r.namespace.starts_with("dir:")
                            && !r.owner_id.trim().is_empty()
                    })
                    .map(|r| (r.namespace[4..].into(), r.owner_id, None, None))
            });
            if let Some(p) = probe {
                out.push((rt, p));
            }
        }
        Ok(out)
    })
    .await
    .ok()
    .and_then(Result::ok)
    .unwrap_or_default();
    if candidates.is_empty() {
        HOSTED_PROBE_CURSOR.lock().remove(&core.state.root);
        return 0;
    }
    candidates.sort_by(|a, b| a.0.request_id.cmp(&b.0.request_id));
    if let Some(last) = HOSTED_PROBE_CURSOR.lock().get(&core.state.root).cloned() {
        let pos = candidates
            .iter()
            .position(|(rt, _)| rt.request_id.as_str() > last.as_str())
            .unwrap_or(0);
        candidates.rotate_left(pos);
    }
    let (mut cache, mut to_dial) = (ProbeLookupCache::new(), Vec::new());
    for (rt, (dir_id, owner_id, host_id, thread_id)) in candidates {
        if !session.is_live() {
            return 0;
        }
        let Some(dir) = dirs.get(dir_id.as_str()) else {
            continue;
        };
        let key = (dir_id, owner_id, host_id);
        let lookup = match cache.get(&key) {
            Some(hit) => hit.clone(),
            None => {
                let f = session.run(dir.probe_owner_hosts(core, &key.1, key.2.as_deref()));
                let r = match timeout(STEP_DEADLINE, f).await {
                    Ok(Ok(Some(hs))) => Some(Ok(hs)),
                    Ok(Err(ref e)) if is_team_sharing_disabled(e) => Some(Err(())),
                    _ => None,
                };
                cache.insert(key, r.clone());
                r
            }
        };
        match lookup {
            Some(Err(())) => commit_probed_failure(core, session, rt, DISABLED_MSG).await,
            Some(Ok(hs)) => match hs
                .into_iter()
                .find(|h| h.endpoint_id.trim().eq_ignore_ascii_case(&rt.peer_id))
            {
                Some(h) => {
                    if let Some(peer) = hosted_peer_from_dir_host(core, h) {
                        to_dial.push((rt, dir, peer, thread_id));
                    }
                }
                None => commit_probed_failure(core, session, rt, UNAVAILABLE_MSG).await,
            },
            None => {}
        }
    }
    let sweep_total = budget.map_or(to_dial.len(), |b| b.min(to_dial.len()));
    let take = sweep_total.min(PROBE_MAX_PER_PASS);
    let mut left = sweep_total.saturating_sub(take);
    to_dial.truncate(take);
    let (tr, mut last_id) = (shared_transport(core), None);
    for (rt, dir, peer, thread_id) in to_dial {
        if !session.is_live() {
            left = 0;
            break;
        }
        last_id = Some(rt.request_id.clone());
        if sw.dead.contains(&rt.peer_id) {
            note_hosted_reachability(core, session, &rt.request_id, false);
            continue;
        }
        match async {
            let has_tid = thread_id.is_some();
            let req = TeamRequest::RequestStatus {
                share_id: rt.share_id.clone(),
                request_id: rt.request_id.clone(),
                thread_id,
            };
            for attempt in 0..2 {
                let mf = tr.mint_dir_attestation(core, session, &**dir, attempt == 1);
                let att = match timeout(STEP_DEADLINE, mf).await {
                    Ok(Ok(a)) => a,
                    Ok(Err(ref e)) if is_team_sharing_disabled(e) => {
                        return Some(Err(DISABLED_MSG));
                    }
                    _ => return None,
                };
                let rpc = session.run(tr.rpc_checked(&peer, Some(att), &req, false));
                let res = timeout(STEP_DEADLINE, rpc).await;
                if attempt == 0 && res.as_ref().is_ok_and(is_rpc_attestation_expired) {
                    note_hosted_reachability(core, session, &rt.request_id, true);
                    continue;
                }
                return match res {
                    Ok(Ok((TeamResponse::RequestStatus { ref status }, _)))
                        if status == "canceled" || (status == "unknown" && has_tid) =>
                    {
                        Some(Err(UNAVAILABLE_MSG))
                    }
                    Ok(Ok(_)) => Some(Ok(true)),
                    Ok(Err(ref e)) if is_attestation_expired_err(e) => Some(Ok(true)),
                    Err(_) | Ok(Err(_)) if session.is_live() => {
                        sw.dead.insert(rt.peer_id.clone());
                        Some(Ok(false))
                    }
                    _ => None,
                };
            }
            None
        }
        .await
        {
            Some(Err(msg)) => commit_probed_failure(core, session, rt, msg).await,
            Some(Ok(ok)) => note_hosted_reachability(core, session, &rt.request_id, ok),
            None => {}
        }
    }
    if !session.is_live() {
        return 0;
    }
    if let Some(id) = last_id {
        HOSTED_PROBE_CURSOR
            .lock()
            .insert(core.state.root.clone(), id);
    }
    left
}

async fn reconcile_hosted_outbound_fence(core: &Core) -> FenceReconcile {
    let c = core.clone();
    tokio::task::spawn_blocking(move || {
        let (res, wakes) = {
            let _g = super::rpcs::lock_share_mutations();
            let (now, mut wakes) = (chrono::Utc::now().timestamp_millis(), Vec::new());
            let mut step = || -> Result<FenceReconcile> {
                let next_dl = match TeamSharingDb::open_if_exists(&c.state.root)? {
                    Some(mut db) => {
                        for rt in db.pending_hosted_routes(now, true)? {
                            fail_pending_hosted_route_locked(
                                &c,
                                &mut db,
                                &rt,
                                EXPIRED_MSG,
                                None,
                                &mut wakes,
                            )?;
                        }
                        db.next_pending_hosted_route_deadline()?
                    }
                    None => None,
                };
                match next_dl {
                    Some(dl) => Ok(FenceReconcile::WaitUntil(Duration::from_millis(
                        (dl - now).max(1) as u64,
                    ))),
                    None => {
                        super::set_hosted_outbound_fence_durable(&mut c.state.store.lock(), false)?;
                        Ok(FenceReconcile::Idle)
                    }
                }
            };
            (step().unwrap_or(FenceReconcile::RetrySoon), wakes)
        };
        let had_wakes = !wakes.is_empty();
        for (recipient, ev) in wakes {
            let _ = super::iroh_protocol::emit_and_wake_peer(&c, &recipient, ev, true);
        }
        if had_wakes {
            emit_hosted_waits_changed(&c);
        }
        res
    })
    .await
    .unwrap_or(FenceReconcile::RetrySoon)
}

pub(crate) fn wake_hosted_fence_reaper(root: &Path) {
    if let Some((n, dirty)) = HOSTED_FENCE_REAPER.lock().get_mut(root) {
        *dirty = true;
        n.notify_one();
    }
}

/// Schedules an independent, self-terminating per-root maintenance task that prunes expired
/// `pending_hosted` routes, recovers from post-fence DB failures with bounded retry backoff,
/// and lowers `HOSTED_OUTBOUND_FENCE_TASK` even after Iroh sharing is disabled and stops the
/// reply outbox worker. Exits cleanly as soon as the fence is idle.
pub(crate) fn schedule_hosted_fence_reconcile(c: &Core) {
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        schedule_hosted_fence_reconcile_on(c, &handle);
    }
}

fn schedule_hosted_fence_reconcile_on(c: &Core, handle: &tokio::runtime::Handle) {
    let root = c.state.root.clone();
    let notify = {
        let mut g = HOSTED_FENCE_REAPER.lock();
        if let Some((n, dirty)) = g.get_mut(&root) {
            *dirty = true;
            n.notify_one();
            return;
        }
        let n = Arc::new(Notify::new());
        g.insert(root.clone(), (n.clone(), false));
        n
    };
    let core = c.clone();
    handle.spawn(async move {
        #[cfg(test)]
        let retry_base = Duration::from_millis(50);
        #[cfg(not(test))]
        let retry_base = Duration::from_secs(5);
        let mut backoff = retry_base;
        let (mut next_probe, mut sweep): (Option<tokio::time::Instant>, Option<ProbeSweep>) =
            (None, None);
        loop {
            if let Some((_, dirty)) = HOSTED_FENCE_REAPER.lock().get_mut(&root) {
                *dirty = false;
            }
            match reconcile_hosted_outbound_fence(&core).await {
                FenceReconcile::Idle => {
                    let mut g = HOSTED_FENCE_REAPER.lock();
                    if g.get(&root).is_some_and(|(_, dirty)| *dirty) {
                        (next_probe, sweep) = (None, None);
                        continue;
                    }
                    g.remove(&root);
                    HOSTED_PROBE_CURSOR.lock().remove(&root);
                    break;
                }
                FenceReconcile::WaitUntil(dur) => {
                    backoff = retry_base;
                    if sweep.is_some()
                        || next_probe.is_some_and(|at| tokio::time::Instant::now() >= at)
                    {
                        let cur = super::sync_hosted_session(&core);
                        if !matches!((&sweep, &cur), (Some(s), Some(c)) if Arc::ptr_eq(&s.session, c))
                        {
                            sweep = None;
                        }
                        if let Some(session) = cur {
                            let budget = sweep.as_ref().map(|s| s.left);
                            let st = sweep.get_or_insert_with(|| ProbeSweep {
                                session,
                                start: tokio::time::Instant::now(),
                                dead: HashSet::new(),
                                left: 0,
                            });
                            st.left = probe_pending_hosted_routes(&core, st, budget).await;
                            #[cfg(test)]
                            super::rpcs::test_hook("after_probe_batch", &root.to_string_lossy());
                            if st.left == 0 {
                                let start = st.start;
                                sweep = None;
                                let delay = next_hosted_probe_delay(&root);
                                let floor = tokio::time::Instant::now()
                                    + delay.min(Duration::from_secs(1));
                                next_probe = Some((start + delay).max(floor));
                            }
                        } else {
                            next_probe = None;
                        }
                        continue;
                    }
                    let cap = tokio::time::Instant::now() + next_hosted_probe_delay(&root);
                    let probe_at = *next_probe.insert(next_probe.map_or(cap, |p| p.min(cap)));
                    let wait =
                        dur.min(probe_at.saturating_duration_since(tokio::time::Instant::now()));
                    tokio::select! {
                        biased;
                        () = notify.notified() => {}
                        () = tokio::time::sleep(wait) => {}
                    }
                }
                FenceReconcile::RetrySoon => {
                    sweep = None;
                    let wait = backoff;
                    backoff = (backoff * 2).min(Duration::from_secs(30));
                    tokio::select! {
                        biased;
                        () = notify.notified() => {}
                        () = tokio::time::sleep(wait) => {}
                    }
                }
            }
        }
    });
}

pub(crate) async fn run_reply_outbox_loop(
    core: Core,
    transport_fn: impl Fn(&Core) -> Arc<IrohTeamTransport>,
    retry_interval: Duration,
    mut stop: watch::Receiver<bool>,
) {
    let notify = outbox_notify(&core.state.root);
    while !*stop.borrow() {
        let tr = transport_fn(&core);
        let flush_ok = flush_reply_outbox_with(&core, &tr).await.is_ok();
        tokio::select! {
            biased;
            _ = stop.changed() => break,
            () = notify.notified() => {}
            () = tokio::time::sleep(retry_interval) => {
                if should_park_outbox_worker(flush_ok, &core.state.root) {
                    tokio::select! {
                        biased;
                        _ = stop.changed() => break,
                        () = notify.notified() => {}
                    }
                }
            }
        }
    }
}

/// Spawns one lightweight per-daemon worker draining `team_reply_outbox` whenever
/// external turns settle (and recovering undelivered settled turns after restart).
pub(crate) fn ensure_reply_outbox_worker(c: &Core) {
    let key = (c.state.root.clone(), c.state.host.clone());
    let rx = {
        let mut g = OUTBOX.lock();
        if g.workers.contains_key(&key) {
            return;
        }
        let (tx, rx) = watch::channel(false);
        g.workers.insert(key, tx);
        rx
    };
    let core = c.clone();
    tokio::spawn(run_reply_outbox_loop(
        core,
        shared_transport,
        Duration::from_secs(10),
        rx,
    ));
}
