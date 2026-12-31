//! Direct Iroh P2P protocol (`river-pilot/team/1`) for background hosted team context sharing.
//!
//! Serves hosted-attested teammates (with a hard 256 KiB incremental frame cap, bounded
//! streams & blocking RPC concurrency, QUIC-authenticated `EndpointId` identity, race-free
//! revocation re-checks before AND after [`Unwelcomed::welcome`], and per-RPC
//! [`ExternalTeamAuthContext`] + `share_set_version` checks).

use std::{
    collections::HashMap,
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{Arc, LazyLock, Weak},
    time::Duration,
};

use anyhow::{Context, Result, anyhow, ensure};
use futures_util::stream::{FuturesUnordered, StreamExt};
use parking_lot::Mutex;
use river_pilot_net::{
    Close, CloseCode, EndpointId, Pool, Protocol, Unwelcomed, Welcomed,
    endpoint::STEP_DEADLINE,
    iroh::endpoint::{RecvStream, SendStream},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{io::AsyncReadExt as _, sync::Semaphore, time::timeout};
use tracing::{debug, warn};

use super::{
    AuthDenyReason, EXTERNAL_WIRE_MAX_BYTES, ExternalBrief, ExternalCallerIdentity,
    ExternalContextKind, ExternalReadThreadQuery, ExternalReadThreadResponse,
    ExternalTeamAuthContext, ExternalTurnInput, ExternalWarpThreads, HostedSession, TeamSharingDb,
    enqueue_hosted_external_turn, frame_external_context,
    metrics::{
        ConnRefuseReason, FrameRejectReason, RevokeRecheckPoint, TeamMetrics, inc, shared_metrics,
    },
};
use crate::{
    app::Core,
    delegation::{PeerEvent, PeerKind},
    records::ThreadView,
};

pub const TEAM_ALPN: &[u8] = b"river-pilot/team/1";
pub const TEAM_WIRE_VERSION: u32 = 1;
pub const TEAM_MAX_FRAME_BYTES: usize = EXTERNAL_WIRE_MAX_BYTES;
pub const MAX_TEAM_BIDI_STREAMS: u32 = 8;
const MAX_TEAM_BLOCKING_RPCS: usize = 16;

type Serving = Pin<Box<dyn Future<Output = ()> + Send + 'static>>;
type PeerLines = HashMap<EndpointId, Vec<(usize, Weak<Welcomed>)>>;
static LINES: LazyLock<Mutex<HashMap<PathBuf, Arc<TeamLines>>>> = LazyLock::new(Default::default);
static RPC_SEM: LazyLock<Arc<Semaphore>> =
    LazyLock::new(|| Arc::new(Semaphore::new(MAX_TEAM_BLOCKING_RPCS)));

#[cfg(test)]
type Gate = (Arc<tokio::sync::Notify>, Arc<tokio::sync::Notify>);
#[cfg(test)]
static GATES: LazyLock<Mutex<HashMap<(&'static str, String), Gate>>> =
    LazyLock::new(Default::default);
#[cfg(test)]
pub(crate) fn arm_welcome_gate(point: &'static str, host: &str) -> Gate {
    let p = (
        Arc::new(tokio::sync::Notify::new()),
        Arc::new(tokio::sync::Notify::new()),
    );
    GATES.lock().insert((point, host.to_owned()), p.clone());
    p
}
#[cfg(test)]
async fn hit_gate(point: &'static str, host: &str) {
    let g = GATES.lock().remove(&(point, host.to_owned()));
    if let Some((a, b)) = g {
        a.notify_one();
        b.notified().await;
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum TeamRequest {
    Hello {
        version: u32,
        #[serde(default)]
        host_id: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attestation: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        relays: Vec<String>,
    },
    ListWarpThreads {
        share_id: String,
        #[serde(default)]
        min_share_set_version: Option<i64>,
    },
    ReadThread {
        share_id: String,
        thread_id: String,
        view: ThreadView,
        #[serde(default)]
        before: Option<i64>,
        #[serde(default)]
        min_share_set_version: Option<i64>,
    },
    ReadBrief {
        share_id: String,
        brief_id: String,
        #[serde(default)]
        min_share_set_version: Option<i64>,
    },
    WarpSend {
        share_id: String,
        thread_id: String,
        from_thread_id: String,
        request_id: String,
        kind: ExternalContextKind,
        text: String,
        #[serde(default)]
        min_share_set_version: Option<i64>,
    },
    DeliverResult {
        request_id: String,
        share_id: String,
        thread_id: String,
        payload: Value,
    },
    RequestStatus {
        share_id: String,
        request_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thread_id: Option<String>,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TeamResponse {
    HelloAck {
        version: u32,
        host_id: String,
        share_set_version: i64,
        #[serde(default)]
        supports_reply_delivery: bool,
    },
    WarpThreads(ExternalWarpThreads),
    Thread(ExternalReadThreadResponse),
    Brief {
        brief: Option<ExternalBrief>,
    },
    WarpSent {
        request_id: String,
        queued_id: String,
    },
    ResultDelivered,
    RequestStatus {
        status: String,
    },
    Error {
        code: String,
        message: String,
    },
}

fn err_resp(code: &str, msg: impl Into<String>) -> TeamResponse {
    TeamResponse::Error {
        code: code.to_owned(),
        message: msg.into(),
    }
}

async fn reject(send: &mut SendStream, conn: Unwelcomed, code: &str, msg: &str, close: CloseCode) {
    let _ = write_frame(send, &err_resp(code, msg)).await;
    let _ = timeout(Duration::from_millis(200), send.stopped()).await;
    conn.refuse(Close::new(close, msg));
}

/// Reads `[u32 BE len][json]` incrementally (without upfront untrusted 256 KiB allocation),
/// rejecting `0` or `> TEAM_MAX_FRAME_BYTES` before reading any body bytes.
pub async fn read_frame<R: tokio::io::AsyncRead + Unpin, T: serde::de::DeserializeOwned>(
    recv: &mut R,
) -> Result<T> {
    read_frame_counted(recv, None, STEP_DEADLINE).await
}

/// Reads a frame using a custom `header_timeout` for the initial 4-byte length prefix
/// (honoring the full pairing offer TTL while keeping frame bodies bounded to `STEP_DEADLINE`).
pub async fn read_frame_with_header_timeout<
    R: tokio::io::AsyncRead + Unpin,
    T: serde::de::DeserializeOwned,
>(
    recv: &mut R,
    header_timeout: Duration,
) -> Result<T> {
    read_frame_counted(recv, None, header_timeout).await
}

async fn read_frame_counted<R: tokio::io::AsyncRead + Unpin, T: serde::de::DeserializeOwned>(
    recv: &mut R,
    metrics: Option<&TeamMetrics>,
    header_timeout: Duration,
) -> Result<T> {
    let bump = |r| {
        if let Some(m) = metrics {
            m.record_frame_rejected(r);
        }
    };
    let mut len_buf = [0u8; 4];
    timeout(header_timeout, recv.read_exact(&mut len_buf))
        .await
        .map_err(|_| {
            bump(FrameRejectReason::Timeout);
            anyhow!("Frame length timeout")
        })?
        .inspect_err(|_| bump(FrameRejectReason::Truncated))?;
    let len = u32::from_be_bytes(len_buf) as usize;
    if len == 0 || len > TEAM_MAX_FRAME_BYTES {
        bump(if len == 0 {
            FrameRejectReason::Empty
        } else {
            FrameRejectReason::Oversized
        });
        anyhow::bail!("Team frame {len} bytes exceeds {TEAM_MAX_FRAME_BYTES}");
    }
    let mut body = Vec::with_capacity(len.min(8 * 1024));
    timeout(STEP_DEADLINE, recv.take(len as u64).read_to_end(&mut body))
        .await
        .map_err(|_| {
            bump(FrameRejectReason::Timeout);
            anyhow!("Frame body timeout")
        })?
        .inspect_err(|_| bump(FrameRejectReason::Truncated))?;
    if body.len() != len {
        bump(FrameRejectReason::Truncated);
        anyhow::bail!("Truncated team frame ({} of {len} bytes)", body.len());
    }
    serde_json::from_slice(&body)
        .inspect_err(|_| bump(FrameRejectReason::Decode))
        .context("Decoding team frame")
}

/// Writes `[u32 BE len][json]`, enforcing [`TEAM_MAX_FRAME_BYTES`].
pub async fn write_frame<T: Serialize>(send: &mut SendStream, value: &T) -> Result<()> {
    let body = serde_json::to_vec(value).context("Encoding team frame")?;
    ensure!(
        !body.is_empty() && body.len() <= TEAM_MAX_FRAME_BYTES,
        "Team frame {} bytes exceeds cap",
        body.len()
    );
    let len = (body.len() as u32).to_be_bytes();
    timeout(STEP_DEADLINE, async {
        send.write_all(&len).await?;
        send.write_all(&body).await?;
        send.finish()?;
        Ok::<(), anyhow::Error>(())
    })
    .await
    .map_err(|_| anyhow!("Frame write timeout"))??;
    Ok(())
}

type HostedSlots = (usize, HashMap<EndpointId, usize>);
struct HostedSlotGuard(Arc<TeamLines>, EndpointId);

impl Drop for HostedSlotGuard {
    fn drop(&mut self) {
        let mut g = self.0.hosted_slots.lock();
        g.0 = g.0.saturating_sub(1);
        if let Some(n) = g.1.get_mut(&self.1) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                g.1.remove(&self.1);
            }
        }
    }
}

/// Live welcomed `river-pilot/team/1` connections, tracked with weak handles.
#[derive(Default)]
pub struct TeamLines {
    by_peer: Mutex<PeerLines>,
    hosted_slots: Mutex<HostedSlots>,
}

impl TeamLines {
    fn try_reserve_hosted(self: &Arc<Self>, peer: EndpointId) -> Option<HostedSlotGuard> {
        let mut g = self.hosted_slots.lock();
        if g.0 >= river_pilot_net::admission::TEAM_CONNECTIONS
            || g.1.get(&peer).copied().unwrap_or(0)
                >= river_pilot_net::admission::TEAM_CONNECTIONS_PER_ID
        {
            return None;
        }
        g.0 += 1;
        *g.1.entry(peer).or_insert(0) += 1;
        Some(HostedSlotGuard(Arc::clone(self), peer))
    }

    fn insert(&self, peer: EndpointId, w: &Arc<Welcomed>) -> usize {
        let id = w.connection().stable_id();
        let mut m = self.by_peer.lock();
        let e = m.entry(peer).or_default();
        e.retain(|(_, wk)| wk.strong_count() > 0);
        e.push((id, Arc::downgrade(w)));
        id
    }

    fn remove(&self, peer: &EndpointId, id: usize) {
        let mut m = self.by_peer.lock();
        if let Some(e) = m.get_mut(peer) {
            e.retain(|(i, wk)| *i != id && wk.strong_count() > 0);
            if e.is_empty() {
                m.remove(peer);
            }
        }
    }

    pub fn revoke(&self, peer: &EndpointId, close: &Close) {
        let live: Vec<_> = self
            .by_peer
            .lock()
            .remove(peer)
            .into_iter()
            .flatten()
            .filter_map(|(_, w)| w.upgrade())
            .collect();
        for w in live {
            w.close(close);
        }
    }

    pub fn revoke_all(&self, close: &Close) {
        let live: Vec<_> = self
            .by_peer
            .lock()
            .drain()
            .flat_map(|(_, v)| v)
            .filter_map(|(_, w)| w.upgrade())
            .collect();
        for w in live {
            w.close(close);
        }
    }

    pub fn live_count(&self, peer: &EndpointId) -> usize {
        let mut m = self.by_peer.lock();
        let Some(e) = m.get_mut(peer) else {
            return 0;
        };
        e.retain(|(_, wk)| wk.strong_count() > 0);
        let n = e.len();
        if n == 0 {
            m.remove(peer);
        }
        n
    }
}

pub fn shared_lines(root: &Path) -> Arc<TeamLines> {
    LINES.lock().entry(root.to_path_buf()).or_default().clone()
}

pub(crate) fn sharing_enabled(c: &Core) -> bool {
    let cfg = c.state.config.lock();
    !cfg.shared_daemon.enabled
        && !c.state.peers.is_shared()
        && cfg.team_sharing.iroh_enabled != Some(false)
}

/// Reactive `iroh_enabled: None` readiness: off until shares or hosted sharing
/// exist; always off on shared daemons or when `iroh_enabled == Some(false)`.
pub fn team_iroh_wanted(c: &Core) -> bool {
    if !sharing_enabled(c) {
        return false;
    }
    let shares = TeamSharingDb::open_if_exists_read_only(&c.state.root)
        .ok()
        .flatten()
        .and_then(|d| d.has_any_shares().ok())
        .unwrap_or(false);
    let hosted_on = c.state.config.lock().team_sharing.hosted_directory_enabled;
    let hosted = hosted_on && super::directories().iter().any(|d| d.is_available(c));
    c.state
        .config
        .lock()
        .team_sharing
        .iroh_active(shares || hosted)
}

pub(super) type HostedConn = (i64, Arc<HostedSession>);

#[derive(Clone, Copy, PartialEq, Eq)]
enum ConnCheck {
    Ok,
    AttestationExpired,
    Revoked,
}

fn check_conn(c: &Core, attest_exp: Option<&HostedConn>) -> ConnCheck {
    match attest_exp {
        None => ConnCheck::Revoked,
        Some((exp, session)) => {
            let hosted_enabled = c.state.config.lock().team_sharing.hosted_directory_enabled;
            if !session.is_live()
                || !sharing_enabled(c)
                || !hosted_enabled
                || !super::directories().iter().any(|d| d.is_available(c))
            {
                ConnCheck::Revoked
            } else if chrono::Utc::now().timestamp() >= *exp {
                ConnCheck::AttestationExpired
            } else {
                ConnCheck::Ok
            }
        }
    }
}

/// Restricts peer- or directory-supplied relay hints strictly to this daemon's own
/// configured trusted relay URLs (zero arbitrary hostnames, zero DNS rebinding / SSRF).
pub(crate) fn filter_trusted_hosted_relays(c: &Core, relays: Vec<String>) -> Vec<String> {
    let configured = c
        .state
        .config
        .lock()
        .connections
        .as_ref()
        .map_or(river_pilot_net::settings::Relays::Public, |conn| {
            conn.relays.clone()
        });
    let mut allowed: std::collections::HashSet<river_pilot_net::RelayUrl> = configured
        .map()
        .map(|m| m.urls::<std::collections::HashSet<_>>())
        .unwrap_or_default();
    for raw in super::current_team_relays() {
        if let Ok(u) = raw.parse() {
            allowed.insert(u);
        }
    }
    // A teammate may be on another one than this computer is. Whoever chose only
    // relays of their own reaches no other.
    if configured == river_pilot_net::settings::Relays::Public
        || crate::hosted_relays::any_hosted(&configured)
    {
        allowed.extend(crate::hosted_relays::relays().into_iter().flatten());
    }
    relays
        .into_iter()
        .filter(|raw| {
            raw.parse::<river_pilot_net::RelayUrl>()
                .ok()
                .is_some_and(|u| allowed.contains(&u))
        })
        .collect()
}

enum AttestCheck {
    Ok(super::VerifiedAttestation),
    Expired,
    Invalid,
}

async fn verify_inbound_attestation(
    c: &Core,
    remote: EndpointId,
    token: &str,
    metrics: &TeamMetrics,
) -> AttestCheck {
    if !sharing_enabled(c) || !c.state.config.lock().team_sharing.hosted_directory_enabled {
        inc(&metrics.attestation_rejected);
        return AttestCheck::Invalid;
    }
    let mut saw_expired = false;
    for dir in super::directories() {
        if !dir.is_available(c) {
            continue;
        }
        match dir.verify_attestation(c, remote, token).await {
            Ok(Some(verified)) => {
                inc(&metrics.attestation_verified);
                return AttestCheck::Ok(verified);
            }
            Err(e)
                if e.chain()
                    .any(|cause| cause.is::<super::TeamAttestationExpired>()) =>
            {
                saw_expired = true;
            }
            Ok(None) | Err(_) => {}
        }
    }
    inc(&metrics.attestation_rejected);
    if saw_expired {
        AttestCheck::Expired
    } else {
        AttestCheck::Invalid
    }
}

fn deny_resp(r: AuthDenyReason) -> TeamResponse {
    let (code, msg) = match r {
        AuthDenyReason::SharingOff => ("team_off", "Team sharing is off"),
        AuthDenyReason::StaleShareVersion { .. } => ("version_stale", "Share set version is stale"),
        AuthDenyReason::WritesPaused => ("writes_paused", "Writes are paused on this share"),
        AuthDenyReason::PermissionDenied | AuthDenyReason::ThreadDelegateReadOnly => {
            ("permission_denied", "Write permission denied")
        }
        _ => ("not_found", "Unavailable"), // Zero-oracle collapse for missing/excluded/unauthorized targets.
    };
    err_resp(code, msg)
}

#[derive(Clone)]
pub struct TeamProtocol {
    core: Core,
    lines: Arc<TeamLines>,
    metrics: Arc<TeamMetrics>,
}

impl TeamProtocol {
    pub fn for_core(c: &Core) -> Arc<Self> {
        Arc::new(Self {
            core: c.clone(),
            lines: shared_lines(&c.state.root),
            metrics: shared_metrics(&c.state.root),
        })
    }

    async fn serve_conn(self: Arc<Self>, conn: Unwelcomed) {
        let remote = conn.remote_id();
        if !sharing_enabled(&self.core) {
            self.metrics
                .record_connection_refused(ConnRefuseReason::TeamOff);
            return conn.refuse(Close::new(CloseCode::TEAM_OFF, "Team sharing is off"));
        }
        let Ok(Ok((mut send, mut recv))) = timeout(STEP_DEADLINE, conn.accept_stream()).await
        else {
            self.metrics
                .record_connection_refused(ConnRefuseReason::BadHello);
            return conn.refuse(Close::new(CloseCode::BAD_HELLO, "No team hello in time"));
        };
        let Ok(first) =
            read_frame_counted::<_, TeamRequest>(&mut recv, Some(&self.metrics), STEP_DEADLINE)
                .await
        else {
            self.metrics
                .record_connection_refused(ConnRefuseReason::BadHello);
            return conn.refuse(Close::new(CloseCode::BAD_HELLO, "Invalid team frame"));
        };
        match first {
            TeamRequest::Hello {
                version: TEAM_WIRE_VERSION,
                attestation,
                relays,
                ..
            } => {
                self.on_hello(conn, &mut send, remote, attestation, relays)
                    .await;
            }
            TeamRequest::Hello { version, .. } => {
                self.metrics
                    .record_connection_refused(ConnRefuseReason::UnsupportedVersion);
                reject(
                    &mut send,
                    conn,
                    "unsupported_version",
                    &format!("Unsupported version {version}"),
                    CloseCode::BAD_HELLO,
                )
                .await;
            }
            _ => {
                self.metrics
                    .record_connection_refused(ConnRefuseReason::BadHello);
                reject(
                    &mut send,
                    conn,
                    "bad_hello",
                    "Expected hello",
                    CloseCode::BAD_HELLO,
                )
                .await;
            }
        }
    }

    async fn refuse_hello(&self, send: &mut SendStream, conn: Unwelcomed, busy: bool, msg: &str) {
        let (r, code, close) = if busy {
            (ConnRefuseReason::Busy, "busy", CloseCode::RETRY)
        } else {
            (
                ConnRefuseReason::Revoked,
                "revoked",
                CloseCode::TEAM_REVOKED,
            )
        };
        self.metrics.record_connection_refused(r);
        reject(send, conn, code, msg, close).await;
    }

    async fn on_hello(
        self: Arc<Self>,
        conn: Unwelcomed,
        send: &mut SendStream,
        remote: EndpointId,
        attestation: Option<String>,
        relays: Vec<String>,
    ) {
        let peer_str = remote.to_string();
        let (caller, attest_exp, trusted_relays) = if let Some(tok) = attestation.as_deref() {
            let Some(session) = super::sync_hosted_session(&self.core) else {
                inc(&self.metrics.attestation_rejected);
                return self
                    .refuse_hello(send, conn, false, "Peer not authorized")
                    .await;
            };
            let check = tokio::select! {
                biased;
                () = session.cancelled() => AttestCheck::Invalid,
                v = verify_inbound_attestation(&self.core, remote, tok, &self.metrics) => v,
            };
            let v = match check {
                AttestCheck::Ok(v) if session.is_live() => v,
                AttestCheck::Expired => {
                    self.metrics
                        .record_connection_refused(ConnRefuseReason::Revoked);
                    return reject(
                        send,
                        conn,
                        "attestation_expired",
                        "Attestation expired",
                        CloseCode::RETRY,
                    )
                    .await;
                }
                AttestCheck::Ok(_) | AttestCheck::Invalid => {
                    return self
                        .refuse_hello(send, conn, false, "Peer not authorized")
                        .await;
                }
            };
            let trusted = super::validate_hints(relays, Vec::new())
                .map(|(r, _)| filter_trusted_hosted_relays(&self.core, r))
                .unwrap_or_default();
            (v.caller, Some((v.exp, session)), trusted)
        } else {
            return self
                .refuse_hello(send, conn, false, "Peer not authorized")
                .await;
        };
        let Some(slot) = self.lines.try_reserve_hosted(remote) else {
            return self
                .refuse_hello(send, conn, true, "Too many team connections")
                .await;
        };
        let _hosted_slot = slot;
        #[cfg(test)]
        hit_gate("before_welcome", &self.core.state.host).await;
        // Revocation re-check #1: strictly BEFORE `Unwelcomed::welcome`.
        match check_conn(&self.core, attest_exp.as_ref()) {
            ConnCheck::Ok => {}
            ConnCheck::AttestationExpired => {
                self.metrics
                    .record_revocation_recheck(RevokeRecheckPoint::BeforeWelcome);
                self.metrics
                    .record_connection_refused(ConnRefuseReason::Revoked);
                return reject(
                    send,
                    conn,
                    "attestation_expired",
                    "Attestation expired",
                    CloseCode::RETRY,
                )
                .await;
            }
            ConnCheck::Revoked => {
                self.metrics
                    .record_revocation_recheck(RevokeRecheckPoint::BeforeWelcome);
                return self.refuse_hello(send, conn, false, "Peer revoked").await;
            }
        }
        let Ok(w) = conn.welcome(peer_str).map(Arc::new) else {
            return;
        };
        struct Guard(Arc<TeamLines>, EndpointId, usize);
        impl Drop for Guard {
            fn drop(&mut self) {
                self.0.remove(&self.1, self.2);
            }
        }
        let _guard = Guard(self.lines.clone(), remote, self.lines.insert(remote, &w));
        if let Some((_, s)) = attest_exp.as_ref()
            && !s.track_inbound(&w)
        {
            self.metrics
                .record_revocation_recheck(RevokeRecheckPoint::AfterInsert);
            w.close(&Close::new(CloseCode::TEAM_REVOKED, "Hosted session ended"));
            return;
        }
        #[cfg(test)]
        hit_gate("after_insert", &self.core.state.host).await;
        // Revocation re-check #2: strictly AFTER `TeamLines::insert` (closes TOCTOU gap).
        match check_conn(&self.core, attest_exp.as_ref()) {
            ConnCheck::Ok => {}
            ConnCheck::AttestationExpired => {
                self.metrics
                    .record_revocation_recheck(RevokeRecheckPoint::AfterInsert);
                self.metrics
                    .record_connection_refused(ConnRefuseReason::Revoked);
                w.close(&Close::new(CloseCode::RETRY, "Attestation expired"));
                return;
            }
            ConnCheck::Revoked => {
                self.metrics
                    .record_revocation_recheck(RevokeRecheckPoint::AfterInsert);
                self.metrics
                    .record_connection_refused(ConnRefuseReason::Revoked);
                w.close(&Close::new(CloseCode::TEAM_REVOKED, "Peer revoked"));
                return;
            }
        }
        if !trusted_relays.is_empty()
            && let Some((_, s)) = attest_exp.as_ref()
        {
            super::iroh_transport::record_hosted_peer_relays(s, remote, trusted_relays).await;
        }
        inc(&self.metrics.connections_welcomed);
        let ver = TeamSharingDb::open_if_exists_read_only(&self.core.state.root)
            .ok()
            .flatten()
            .and_then(|d| d.share_set_version().ok())
            .unwrap_or(0);
        let ack = TeamResponse::HelloAck {
            version: TEAM_WIRE_VERSION,
            host_id: self.core.state.host.clone(),
            share_set_version: ver,
            supports_reply_delivery: true,
        };
        if attest_exp.as_ref().is_some_and(|(_, s)| !s.is_live())
            || write_frame(send, &ack).await.is_err()
        {
            return;
        }
        let mut inflight = FuturesUnordered::new();
        loop {
            tokio::select! {
                _ = inflight.next(), if !inflight.is_empty() => {}
                s = w.connection().accept_bi(), if inflight.len() < MAX_TEAM_BIDI_STREAMS as usize => {
                    let Ok((tx, rx)) = s else { break; };
                    let (p, w, caller, ae) = (self.clone(), w.clone(), caller.clone(), attest_exp.clone());
                    inflight.push(tokio::spawn(async move { p.on_rpc(w, remote, caller, ae, tx, rx).await; }));
                }
            }
        }
        while inflight.next().await.is_some() {}
    }

    async fn on_rpc(
        &self,
        w: Arc<Welcomed>,
        remote: EndpointId,
        caller: ExternalCallerIdentity,
        attest_exp: Option<HostedConn>,
        mut tx: SendStream,
        mut rx: RecvStream,
    ) {
        match check_conn(&self.core, attest_exp.as_ref()) {
            ConnCheck::Ok => {}
            ConnCheck::AttestationExpired => {
                self.metrics
                    .record_revocation_recheck(RevokeRecheckPoint::OnRpc);
                let _ = write_frame(
                    &mut tx,
                    &err_resp("attestation_expired", "Attestation expired"),
                )
                .await;
                let _ = timeout(Duration::from_millis(200), tx.stopped()).await;
                w.close(&Close::new(CloseCode::RETRY, "Attestation expired"));
                return;
            }
            ConnCheck::Revoked => {
                self.metrics
                    .record_revocation_recheck(RevokeRecheckPoint::OnRpc);
                w.close(&Close::new(CloseCode::TEAM_REVOKED, "Peer revoked"));
                return;
            }
        }
        let req = match read_frame_counted::<_, TeamRequest>(
            &mut rx,
            Some(&self.metrics),
            STEP_DEADLINE,
        )
        .await
        {
            Ok(r) => r,
            Err(e) => {
                debug!(peer = %remote.fmt_short(), error = %format!("{e:#}"), "bad team RPC frame");
                let _ =
                    write_frame(&mut tx, &err_resp("bad_request", "Invalid request frame")).await;
                return;
            }
        };
        let Ok(permit) = timeout(STEP_DEADLINE, RPC_SEM.clone().acquire_owned()).await else {
            let _ = write_frame(&mut tx, &err_resp("busy", "Server busy")).await;
            return;
        };
        #[cfg(test)]
        hit_gate("before_rpc_dispatch", &self.core.state.host).await;
        let (core, metrics, ae) = (self.core.clone(), self.metrics.clone(), attest_exp.clone());
        let resp = match tokio::task::spawn_blocking(move || match check_conn(&core, ae.as_ref()) {
            ConnCheck::Ok => dispatch_rpc(&core, &caller, ae.as_ref().map(|(_, s)| s), req),
            ConnCheck::AttestationExpired => {
                metrics.record_revocation_recheck(RevokeRecheckPoint::OnRpc);
                Ok(err_resp("attestation_expired", "Attestation expired"))
            }
            ConnCheck::Revoked => {
                metrics.record_revocation_recheck(RevokeRecheckPoint::OnRpc);
                Ok(err_resp("revoked", "Peer revoked"))
            }
        })
        .await
        {
            Ok(Ok(r)) => r,
            Ok(Err(e)) => {
                warn!(peer = %remote.fmt_short(), error = %format!("{e:#}"), "team RPC failed");
                err_resp("internal", "Internal error")
            }
            Err(e) => {
                warn!(peer = %remote.fmt_short(), error = %e, "team RPC task panicked");
                err_resp("internal", "Internal error")
            }
        };
        drop(permit);
        #[cfg(test)]
        hit_gate("before_rpc_write", &self.core.state.host).await;
        if attest_exp.as_ref().is_some_and(|(_, s)| !s.is_live()) {
            w.close(&Close::new(CloseCode::TEAM_REVOKED, "Hosted session ended"));
            return;
        }
        let expired =
            matches!(resp, TeamResponse::Error { ref code, .. } if code == "attestation_expired");
        let _ = write_frame(&mut tx, &resp).await;
        if expired {
            let _ = timeout(Duration::from_millis(200), tx.stopped()).await;
            w.close(&Close::new(CloseCode::RETRY, "Attestation expired"));
        }
    }
}

pub(super) fn dispatch_rpc(
    c: &Core,
    caller: &ExternalCallerIdentity,
    hosted: Option<&Arc<HostedSession>>,
    req: TeamRequest,
) -> Result<TeamResponse> {
    if hosted.is_some_and(|s| !s.is_live()) {
        return Ok(err_resp("revoked", "Hosted session ended"));
    }
    let auth = hosted.map_or_else(ExternalTeamAuthContext::default, |s| {
        ExternalTeamAuthContext::hosted(s)
    });
    Ok(match req {
        TeamRequest::ListWarpThreads {
            share_id,
            min_share_set_version,
        } => auth
            .list_warp_threads(c, caller, &share_id, min_share_set_version)?
            .map_or_else(deny_resp, TeamResponse::WarpThreads),
        TeamRequest::ReadThread {
            share_id,
            thread_id,
            view,
            before,
            min_share_set_version,
        } => {
            let q = ExternalReadThreadQuery {
                caller,
                share_id: &share_id,
                thread_id: &thread_id,
                view,
                before,
                min_share_set_version,
            };
            auth.read_thread(c, q)?
                .map_or_else(deny_resp, TeamResponse::Thread)
        }
        TeamRequest::ReadBrief {
            share_id,
            brief_id,
            min_share_set_version,
        } => auth
            .read_brief(c, caller, &share_id, &brief_id, min_share_set_version)?
            .map_or_else(deny_resp, |brief| TeamResponse::Brief { brief }),
        TeamRequest::WarpSend {
            share_id,
            thread_id,
            request_id,
            kind,
            text,
            min_share_set_version,
            ..
        } => {
            let input = ExternalTurnInput {
                caller,
                share_id: &share_id,
                thread_id: &thread_id,
                external_request_id: &request_id,
                kind,
                text: &text,
                min_share_set_version,
            };
            match match hosted {
                Some(s) => enqueue_hosted_external_turn(c, s, input)?,
                None => Err(AuthDenyReason::PeerNotAdmitted),
            } {
                Ok(queued_id) => {
                    if hosted.is_none_or(|s| s.is_live())
                        && let Ok(mut db) = TeamSharingDb::open(&c.state.root, &c.state.host)
                    {
                        let _ = db.record_share_request(
                            &share_id,
                            &caller.peer_id,
                            chrono::Utc::now().timestamp_millis(),
                        );
                    }
                    TeamResponse::WarpSent {
                        request_id,
                        queued_id,
                    }
                }
                Err(r) => deny_resp(r),
            }
        }
        TeamRequest::DeliverResult {
            request_id,
            share_id,
            thread_id,
            payload,
        } => deliver_result_idempotent(
            c,
            caller,
            hosted.map(Arc::as_ref),
            &request_id,
            &share_id,
            &thread_id,
            payload,
        )?,
        TeamRequest::RequestStatus {
            share_id,
            request_id,
            thread_id,
        } => request_status_for_caller(
            c,
            caller,
            hosted.map(Arc::as_ref),
            &share_id,
            &request_id,
            thread_id.as_deref(),
        )?,
        TeamRequest::Hello { .. } => err_resp("bad_request", "Unexpected handshake frame"),
    })
}

fn request_status_for_caller(
    c: &Core,
    caller: &ExternalCallerIdentity,
    hosted: Option<&HostedSession>,
    share_id: &str,
    request_id: &str,
    thread_id: Option<&str>,
) -> Result<TeamResponse> {
    let Some(session) = hosted.filter(|s| s.is_live()) else {
        return Ok(err_resp("revoked", "Hosted session ended"));
    };
    let cfg = c.state.config.lock().team_sharing;
    if cfg.iroh_enabled == Some(false) || !cfg.hosted_directory_enabled {
        return Ok(deny_resp(AuthDenyReason::SharingOff));
    }
    let resp = |s: &str| {
        Ok(TeamResponse::RequestStatus {
            status: s.to_owned(),
        })
    };
    let Some(db) = TeamSharingDb::open_if_exists_read_only(&c.state.root)? else {
        return resp("unknown");
    };
    if db.directory_policy_freshness_error()?.is_some() {
        return Ok(deny_resp(AuthDenyReason::SharingOff));
    }
    let Some(sh) = db
        .get_share(share_id)?
        .filter(|sh| super::share_admits_caller(sh, caller))
    else {
        return resp("unknown");
    };
    let ids = db.share_ids_with_aliases(share_id)?;
    let tid = if sh.target_kind == super::ShareTargetKind::Thread {
        Some(sh.target_id.as_str())
    } else {
        thread_id.map(str::trim).filter(|s| !s.is_empty())
    };
    let st = c.state.reader.lock();
    if !session.is_live() {
        return Ok(err_resp("revoked", "Hosted session ended"));
    }
    if let Some((s, mtid)) = st.external_request_status(
        &caller.peer_id,
        caller.email.as_deref(),
        &ids,
        request_id,
        tid,
        session.owner(),
    )? && let Some(t) = st.find_thread(&mtid)?
        && super::auth::is_shareable_local_thread(&st, &t)?
        && super::auth::share_covers_thread_with_ancestry(&st, &sh, &t)?
    {
        return resp(s);
    }
    resp("unknown")
}

pub(super) fn external_reply_peer_event(
    id: String,
    peer_id: &str,
    share_id: &str,
    request_id: &str,
    kind: PeerKind,
    raw: &str,
) -> PeerEvent {
    PeerEvent {
        id,
        from: format!("external:{peer_id}"),
        request_id: Some(request_id.to_owned()),
        kind,
        text: frame_external_context(ExternalContextKind::Reply, peer_id, share_id, raw),
        at: chrono::Utc::now().to_rfc3339(),
        part: None,
        parts: None,
        delegate: false,
        review: false,
        pr_status: None,
        watch_event: None,
        mandatory: false,
    }
}

pub(super) fn emit_and_wake_peer(
    c: &Core,
    recipient: &str,
    emitted: Option<PeerEvent>,
    wake: bool,
) -> Result<()> {
    if let Some(ev) = emitted {
        crate::delegation::emit_peers(c, recipient, &[ev]);
    }
    if wake && c.state.store.lock().has_pending_peers(recipient)? {
        c.state.agent.wake_peer(c, recipient)?;
    }
    Ok(())
}

pub(super) fn deliver_result_idempotent(
    c: &Core,
    caller: &ExternalCallerIdentity,
    hosted: Option<&HostedSession>,
    request_id: &str,
    share_id: &str,
    remote_thread_id: &str,
    payload: Value,
) -> Result<TeamResponse> {
    let metrics = shared_metrics(&c.state.root);
    let (recipient, emitted, emit_hosted) = {
        let _g = super::rpcs::lock_share_mutations();
        if hosted.is_some_and(|s| !s.is_live()) {
            inc(&metrics.deliver_result_rejected_auth);
            return Ok(err_resp("revoked", "Hosted session ended"));
        }
        let now = chrono::Utc::now().timestamp_millis();
        let Some(mut db) = TeamSharingDb::open_if_exists(&c.state.root)? else {
            inc(&metrics.deliver_result_rejected_auth);
            return Ok(deny_resp(AuthDenyReason::ShareNotFound));
        };
        let Some(mut rt) = db.get_request_route(request_id)? else {
            inc(&metrics.deliver_result_rejected_auth);
            return Ok(deny_resp(AuthDenyReason::ShareNotFound));
        };
        if rt.peer_id != caller.peer_id || rt.share_id != share_id {
            inc(&metrics.deliver_result_rejected_auth);
            return Ok(deny_resp(AuthDenyReason::PeerNotAdmitted));
        }
        // Check `delivered` before deadline so a retry after a lost ACK or failed wake recovers cleanly.
        if rt.state == "delivered" {
            inc(&metrics.deliver_result_idempotent_replay);
            (rt.caller_thread_id, None, false)
        } else {
            let was_hosted = rt.state == "pending_hosted";
            if was_hosted {
                let owner = db.hosted_request_route_owner(request_id)?;
                if !hosted.is_some_and(|s| {
                    s.is_live() && owner.as_deref().is_none_or(|o| s.owner() == Some(o))
                }) {
                    inc(&metrics.deliver_result_rejected_auth);
                    return Ok(err_resp("revoked", "Hosted session ended"));
                }
            }
            if now > rt.deadline_ms {
                if was_hosted {
                    super::lower_hosted_fence_if_idle(c, &db, now);
                    super::iroh_transport::schedule_hosted_fence_reconcile(c);
                }
                inc(&metrics.deliver_result_rejected_auth);
                return Ok(deny_resp(AuthDenyReason::PeerNotAdmitted));
            }
            let raw = serde_json::to_string(
                &json!({"thread": remote_thread_id, "requestId": request_id, "payload": payload}),
            )?;
            let kind = if payload["failed"].as_bool() == Some(true) {
                PeerKind::Failure
            } else {
                PeerKind::Result
            };
            // Synthetic `from` prevents a remote peer from spoofing any local thread ID or
            // triggering local mention/PR expansion in `post_peer`.
            let ev = external_reply_peer_event(
                format!("team-reply:{request_id}"),
                &caller.peer_id,
                share_id,
                request_id,
                kind,
                &raw,
            );
            if ev.text.len() > crate::delegation::MAX_EVENT_BYTES {
                inc(&metrics.deliver_result_rejected_size);
                return Ok(err_resp("bad_request", "Reply exceeds 64 KiB limit"));
            }
            let from = ev.from.clone();
            let expired_id = format!("team-reply-expired:{request_id}");
            // Commit durably under FULL before marking route delivered so a power cut cannot
            // drop an acknowledged reply while leaving the route marked delivered.
            // Bind result before `match` so the `store` MutexGuard drops before lowering the fence.
            #[cfg(test)]
            super::rpcs::test_hook("before_deliver_result_insert", request_id);
            let inserted = {
                let mut store = c.state.store.lock();
                if hosted.is_some_and(|s| !s.is_live()) {
                    inc(&metrics.deliver_result_rejected_auth);
                    return Ok(err_resp("revoked", "Hosted session ended"));
                }
                store.with_durable_commit(|store| {
                    if store.has_peer_event(&rt.caller_thread_id, &expired_id)? {
                        return Ok(false);
                    }
                    store.insert_peer_event(&rt.caller_thread_id, &from, &ev)?;
                    Ok(true)
                })
            };
            let emitted = match inserted {
                Ok(false) => {
                    let _ = db.delete_request_route(request_id);
                    if was_hosted {
                        super::lower_hosted_fence_if_idle(c, &db, now);
                        super::iroh_transport::emit_hosted_waits_changed(c);
                    }
                    inc(&metrics.deliver_result_rejected_auth);
                    return Ok(deny_resp(AuthDenyReason::PeerNotAdmitted));
                }
                Err(error) if error.is::<crate::store::Deleted>() => None,
                inserted => {
                    inserted?;
                    Some(ev)
                }
            };
            rt.state = "delivered".to_owned();
            db.mark_request_route_delivered(&rt)?;
            if was_hosted {
                super::lower_hosted_fence_if_idle(c, &db, now);
            }
            inc(&metrics.deliver_result_delivered);
            (rt.caller_thread_id, emitted, was_hosted)
        }
    };
    if emit_hosted {
        if let Some(s) = hosted {
            s.set_unreachable(request_id, None);
        }
        super::iroh_transport::emit_hosted_waits_changed(c);
    }
    emit_and_wake_peer(
        c,
        &recipient,
        emitted,
        hosted.is_none_or(HostedSession::is_live),
    )?;
    Ok(TeamResponse::ResultDelivered)
}

impl Protocol for TeamProtocol {
    fn alpn(&self) -> &[u8] {
        TEAM_ALPN
    }

    fn knows(&self, _id: &EndpointId) -> bool {
        false
    }

    fn pool_for(&self, _id: &EndpointId) -> Pool {
        Pool::Stranger
    }

    fn after_welcome_bidi_streams(&self) -> u32 {
        MAX_TEAM_BIDI_STREAMS
    }

    fn after_welcome_uni_streams(&self) -> u32 {
        0
    }

    fn serve(&self, conn: Unwelcomed) -> Serving {
        Box::pin(Arc::new(self.clone()).serve_conn(conn))
    }
}
