//! One connection of a link from the client's side: the transport child or
//! native QUIC stream carrying it, its chunked reader, and its liveness.

use std::{
    collections::{HashMap, VecDeque},
    pin::Pin,
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    task::{Context as TaskContext, Poll, ready},
    time::{Duration, Instant},
};

use anyhow::{Context, Result, anyhow};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader, Lines, ReadBuf},
    process::{Child, ChildStderr, ChildStdin, ChildStdout},
    sync::oneshot,
    task::JoinHandle,
};
use zstd::stream::raw::{self, DParameter, InBuffer, Operation, OutBuffer};

/// Outbound `river-pilot/ssh/1` tunnel configuration for a [`Transport::Ssh`] link.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct IrohProxy {
    /// Target daemon's Iroh `EndpointId`.
    pub endpoint: String,
    /// Pre-quoted OpenSSH `ProxyCommand` invoking `iroh-proxy`.
    pub command: String,
    /// When `true`, an Iroh failure before `ssh::READY` automatically falls
    /// back to direct SSH on the next reconnect attempt.
    pub fallback_ssh: bool,
}

/// How a client reaches its daemon. Each connection of a link is one
/// independent run of the transport, so each has its own TCP queue, except
/// over a native link, where both are streams of one QUIC connection.
#[derive(Clone, Debug)]
pub enum Transport {
    /// `<program> -T <destination> <link>`, where `program` is `ssh` or
    /// `RIVER_PILOT_SSH`, `link` the remote command that bridges stdio to the
    /// daemon's socket (`river-pilot-daemon link`) and `attach` the one a daemon
    /// that predates the split serves. Both are built with `ssh::bridge`,
    /// so the remote prints `ssh::READY` once it runs them.
    Ssh {
        program: std::ffi::OsString,
        destination: String,
        link: String,
        attach: String,
        iroh_proxy: Option<IrohProxy>,
        /// With `iroh_proxy`, each connection first dials the daemon at its
        /// endpoint natively, as a `river-pilot/link/1` stream from this
        /// process's own Iroh endpoint (`phone_endpoint`), with no ssh; a
        /// far end that serves no `river-pilot/link/1` (a daemon from before
        /// it) is reached through `iroh_proxy` as before. Only a daemon,
        /// which runs that endpoint, sets it.
        native: bool,
    },
    /// A program whose stdio is the connection; tests and isolated daemons.
    /// A trailing `attach` or `link` word of the last argument names the
    /// subcommand and is swapped for the one the connection needs.
    Command { argv: Vec<String> },
}

impl Transport {
    /// Returns the Iroh proxy configuration when this is an Iroh-enabled SSH
    /// transport.
    pub(crate) fn iroh_proxy(&self) -> Option<&IrohProxy> {
        match self {
            Transport::Ssh { iroh_proxy, .. } => iroh_proxy.as_ref(),
            Transport::Command { .. } => None,
        }
    }

    /// The endpoint and `[[dial]]` host a connection dials natively over
    /// `river-pilot/link/1` before `iroh_proxy`, when it does.
    pub(crate) fn native(&self) -> Option<(&str, &str)> {
        match self {
            Transport::Ssh {
                destination,
                iroh_proxy: Some(proxy),
                native: true,
                ..
            } => Some((&proxy.endpoint, destination)),
            Transport::Ssh { .. } | Transport::Command { .. } => None,
        }
    }

    /// Whether a connection's hello deadline waits for `ssh::READY`. Over
    /// ssh it starts only once the remote runs the bridge: ssh's own setup
    /// (connect, key exchange, authentication, the login shell) can take
    /// many seconds on a slow link that works, and ssh bounds it itself
    /// (`ssh::options`). A command is a local program, a second daemon on
    /// this machine or a test (`config::Host::command`), with no setup of
    /// its own to wait out, so its deadline starts when it starts and a
    /// wedged daemon there is still given up on and dialed again.
    pub(crate) fn readies(&self) -> bool {
        matches!(self, Transport::Ssh { .. })
    }

    /// Whether a connection of this transport offers `DATA_ZSTD` on its
    /// data connection: a native `river-pilot/link/1` stream and a command's
    /// stdio carry the link's bytes as they are, while ssh compresses them
    /// itself (`Compression=yes`).
    pub(crate) fn offers_data_zstd(&self, native: bool) -> bool {
        native || matches!(self, Transport::Command { .. })
    }

    #[expect(
        clippy::disallowed_methods,
        clippy::disallowed_types,
        reason = "held: the link's transport runs as long as its connection, which kills it alone (`kill_on_drop`); an ssh is never signalled as a group (#405), and a group of its own is #448"
    )]
    async fn command(
        &self,
        legacy: bool,
        use_iroh: bool,
        strict_host_key: bool,
    ) -> Result<tokio::process::Command> {
        river_pilot_harness::environment::may_spawn();
        let command = match self {
            Transport::Command { argv } => {
                let mut argv = argv.clone();
                if let Some(last) = argv.last_mut() {
                    let want = if legacy { "attach" } else { "link" };
                    for named in ["attach", "link"] {
                        if let Some(rest) = last
                            .strip_suffix(named)
                            .filter(|rest| rest.is_empty() || rest.ends_with(' '))
                        {
                            *last = format!("{rest}{want}");
                            break;
                        }
                    }
                }
                let (program, args) = argv.split_first().context("the link command is empty")?;
                let mut command = tokio::process::Command::new(program);
                command.args(args);
                command
            }
            Transport::Ssh {
                program,
                destination,
                link,
                attach,
                iroh_proxy,
                ..
            } => {
                let remote = if legacy { attach } else { link };
                let mut command = tokio::process::Command::new(program);
                command.args(crate::ssh::options(program, &[], destination).await);
                // Nothing of this machine's goes with the link: no agent,
                // no X11, and none of the forwardings `~/.ssh/config` may
                // name for the host. The link's own pings decide when a
                // connection is dead; ssh's alive checks are only a
                // backstop. No connection sharing: each connection must be
                // its own TCP stream.
                command.args([
                    "-o",
                    "ForwardAgent=no",
                    "-o",
                    "ForwardX11=no",
                    "-o",
                    "ClearAllForwardings=yes",
                    "-o",
                    "ServerAliveInterval=15",
                    "-o",
                    "ServerAliveCountMax=4",
                    "-o",
                    "TCPKeepAlive=yes",
                    "-o",
                    "Compression=yes",
                    "-o",
                    "ControlMaster=no",
                    "-o",
                    "ControlPath=none",
                ]);
                if strict_host_key {
                    // Override any permissive ambient `StrictHostKeyChecking=no`
                    // or `accept-new` in `~/.ssh/config` so Iroh links and
                    // direct-SSH fallback after an Iroh security refusal never
                    // silently trust an unknown or changed host key.
                    command.args(["-o", "StrictHostKeyChecking=yes"]);
                }
                if use_iroh && let Some(proxy) = iroh_proxy {
                    // OpenSSH runs `ProxyCommand` through `$SHELL -c`: force
                    // POSIX `/bin/sh` so non-POSIX login shells (like `fish`)
                    // interpret `river_pilot_core::ssh::quote`'s single quotes cleanly.
                    command.env("SHELL", "/bin/sh");
                    // OpenSSH first-option-wins: passing ProxyCommand and
                    // ProxyJump=none before destination overrides any
                    // ProxyJump/ProxyCommand in ~/.ssh/config cleanly.
                    command.args([
                        "-o",
                        &format!("ProxyCommand={}", proxy.command),
                        "-o",
                        "ProxyJump=none",
                    ]);
                }
                command.arg("--").arg(destination).arg(remote);
                command
            }
        };
        #[cfg(windows)]
        let mut command = command;
        #[cfg(windows)]
        river_pilot_harness::environment::own_group(command.as_std_mut());
        Ok(command)
    }

    /// Starts one connection's child with piped stdio; `legacy` dials a
    /// daemon that predates the split, `use_iroh` selects whether an attached
    /// [`IrohProxy`] is passed to `ssh`, and `strict_host_key` enforces
    /// `-o StrictHostKeyChecking=yes` ahead of `~/.ssh/config`.
    pub async fn spawn(
        &self,
        label: &str,
        legacy: bool,
        use_iroh: bool,
        strict_host_key: bool,
    ) -> Result<Opened> {
        let mut command = self.command(legacy, use_iroh, strict_host_key).await?;
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = command
            .spawn()
            .with_context(|| format!("starting a connection to {label}"))?;
        let stdin = child.stdin.take().context("the connection has no stdin")?;
        let stdout = child
            .stdout
            .take()
            .context("the connection has no stdout")?;
        let stderr = child
            .stderr
            .take()
            .context("the connection has no stderr")?;
        Ok(Opened::child(child, stdin, stdout, stderr))
    }
}

/// A running connection of a link: the ssh or command child carrying it, or
/// the task moving a native `river-pilot/link/1` stream's bytes.
#[derive(Debug)]
pub enum Running {
    /// Boxed: a Windows `Child` is several times the size of a `Native`.
    Child(Box<Child>),
    Native(Native),
}

impl Running {
    /// Waits for the connection to end, and says how it did.
    pub async fn wait(&mut self) -> String {
        match self {
            Running::Child(child) => match child.wait().await {
                Ok(status) => format!("the connection ended with {status}"),
                Err(error) => format!("the connection could not be waited on: {error:#}"),
            },
            Running::Native(native) => native.wait().await,
        }
    }

    /// Ends the connection; `wait` then returns at once.
    pub fn start_kill(&mut self) -> std::io::Result<()> {
        match self {
            Running::Child(child) => child.start_kill(),
            Running::Native(native) => {
                if let Some(kill) = native.kill.take() {
                    let _ = kill.send(());
                }
                Ok(())
            }
        }
    }

    /// Whether the far end refused this native stream's connection as a
    /// computer it lets reach `river-pilot/ssh/1` but grants no native
    /// links (`CloseCode::NOT_LINKED`).
    pub fn not_linked(&self) -> bool {
        match self {
            Running::Child(_) => false,
            Running::Native(native) => native.not_linked.load(Ordering::Acquire),
        }
    }

    /// Whether this end closed this native stream's connection: this
    /// daemon's endpoint restarting, or a warm connection evicted, which
    /// says nothing about whether the far end can be reached.
    pub fn closed_here(&self) -> bool {
        match self {
            Running::Child(_) => false,
            Running::Native(native) => native.closed_here.load(Ordering::Acquire),
        }
    }

    /// Whether this is a native `river-pilot/link/1` stream.
    pub fn is_native(&self) -> bool {
        matches!(self, Running::Native(_))
    }
}

/// A native `river-pilot/link/1` stream's pump (`open_native`).
#[derive(Debug)]
pub struct Native {
    /// Told to reset the stream both ways and end.
    kill: Option<oneshot::Sender<()>>,
    pump: JoinHandle<String>,
    /// How the pump ended, once `wait` saw it.
    ended: Option<String>,
    /// Set by the pump when the far end closed the connection as one it
    /// grants no native links (`Running::not_linked`).
    not_linked: Arc<AtomicBool>,
    /// Set by the pump when this end closed the connection
    /// (`Running::closed_here`).
    closed_here: Arc<AtomicBool>,
}

impl Native {
    async fn wait(&mut self) -> String {
        if let Some(ended) = &self.ended {
            return ended.clone();
        }
        let ended = match (&mut self.pump).await {
            Ok(ended) => ended,
            Err(error) => format!("the link stream's task failed: {error}"),
        };
        self.ended = Some(ended.clone());
        ended
    }
}

/// One connection, opened: what runs it, and its stdio.
pub struct Opened {
    pub running: Running,
    pub stdin: Box<dyn AsyncWrite + Send + Unpin>,
    pub stdout: Box<dyn AsyncRead + Send + Unpin>,
    /// A child's stderr, for why it gave up; a native stream has none.
    pub stderr: Option<ChildStderr>,
}

impl Opened {
    fn child(child: Child, stdin: ChildStdin, stdout: ChildStdout, stderr: ChildStderr) -> Self {
        Self {
            running: Running::Child(Box::new(child)),
            stdin: Box::new(stdin),
            stdout: Box::new(stdout),
            stderr: Some(stderr),
        }
    }
}

/// Why a native `river-pilot/link/1` connection did not open.
#[derive(Debug)]
pub enum NativeFailure {
    /// The far end serves no `river-pilot/link/1` (a daemon from before it),
    /// or grants this computer none: it is reached through
    /// `river-pilot/ssh/1` instead.
    Unserved(anyhow::Error),
    /// The far end, or this daemon's endpoint, could not be reached.
    Failed(anyhow::Error),
}

/// The bytes a native stream's pump holds each way between the link and
/// the stream.
const NATIVE_PIPE: usize = 256 * 1024;

/// Opens one connection of a link as a `river-pilot/link/1` stream to
/// `endpoint` from this daemon's Iroh endpoint, with the relay and address
/// hints `iroh-hosts.toml` names for `destination`. Every such stream to one
/// endpoint shares one QUIC connection (`phone_endpoint::open_link_stream`).
pub(crate) async fn open_native(
    endpoint: &str,
    destination: &str,
) -> std::result::Result<Opened, NativeFailure> {
    let target = crate::iroh_hosts::parse_endpoint_id(endpoint).map_err(NativeFailure::Failed)?;
    let destination = destination.to_owned();
    let (relays, addrs) = tokio::task::spawn_blocking(move || {
        let hosts = crate::iroh_hosts::IrohHosts::load().unwrap_or_default();
        hosts
            .dial_for(&destination)
            .filter(|dial| dial.endpoint == target.to_string())
            .map(|dial| {
                (
                    crate::iroh_hosts::parse_relay_hints(&dial.relays).unwrap_or_default(),
                    crate::iroh_hosts::parse_addr_hints(&dial.addrs).unwrap_or_default(),
                )
            })
            .unwrap_or_default()
    })
    .await
    .map_err(|error| NativeFailure::Failed(anyhow!("reading iroh-hosts.toml: {error}")))?;
    let stream = crate::phone_endpoint::open_link_stream(target, &relays, &addrs)
        .await
        .map_err(|error| {
            if river_pilot_net::alpn_unserved(&error) || not_linked(&error) {
                NativeFailure::Unserved(error)
            } else {
                NativeFailure::Failed(error)
            }
        })?;
    let (ours, theirs) = tokio::io::duplex(NATIVE_PIPE);
    let (kill, killed) = oneshot::channel();
    let not_linked = Arc::new(AtomicBool::new(false));
    let closed_here = Arc::new(AtomicBool::new(false));
    let pump = tokio::spawn(pump(
        stream,
        theirs,
        killed,
        Closed {
            not_linked: not_linked.clone(),
            here: closed_here.clone(),
        },
    ));
    let (stdout, stdin) = tokio::io::split(ours);
    Ok(Opened {
        running: Running::Native(Native {
            kill: Some(kill),
            pump,
            ended: None,
            not_linked,
            closed_here,
        }),
        stdin: Box::new(stdin),
        stdout: Box::new(stdout),
        stderr: None,
    })
}

/// Whether `error` says the far end lets this computer reach
/// `river-pilot/ssh/1` but grants it no native links.
fn not_linked(error: &anyhow::Error) -> bool {
    river_pilot_net::closed_with(error, river_pilot_net::CloseCode::NOT_LINKED)
}

/// How a native stream's connection closed, as its pump saw it.
struct Closed {
    /// The far end grants this computer no native links.
    not_linked: Arc<AtomicBool>,
    /// This end closed it.
    here: Arc<AtomicBool>,
}

/// Moves a native stream's bytes between it and `link` until the far end
/// finishes or resets it, its connection closes, this daemon's endpoint
/// shuts down, or `killed` is told (which resets the stream both ways).
/// Returns how it ended. Dropping `stream` here, never later, lets the
/// endpoint shut its sockets (`OpenedSshStream`).
async fn pump(
    mut stream: crate::phone_endpoint::OpenedSshStream,
    link: tokio::io::DuplexStream,
    mut killed: oneshot::Receiver<()>,
    closed: Closed,
) -> String {
    let mut shutdown = stream.shutdown.clone();
    let (mut from_link, mut to_link) = tokio::io::split(link);
    let mut was_killed = false;
    let ended = {
        let send = &mut stream.send;
        let recv = &mut stream.recv;
        let up = async {
            match tokio::io::copy(&mut from_link, send).await {
                Ok(_) => {
                    let _ = send.finish();
                }
                Err(_) => {
                    let _ = send.reset(0u32.into());
                }
            }
        };
        let down = async {
            let copied = tokio::io::copy(recv, &mut to_link).await;
            let _ = to_link.shutdown().await;
            copied
        };
        tokio::pin!(up, down);
        let mut up_done = false;
        loop {
            tokio::select! {
                biased;
                _ = &mut killed => {
                    was_killed = true;
                    break "the connection was closed".to_owned();
                }
                () = shutdown.wait() => {
                    break "this daemon's Iroh endpoint is shutting down".to_owned();
                }
                copied = &mut down => break match copied {
                    Ok(_) => "the far end closed the link stream".to_owned(),
                    Err(error) => {
                        let error = anyhow::Error::from(error);
                        if not_linked(&error) {
                            closed.not_linked.store(true, Ordering::Release);
                        }
                        format!("the link stream failed: {error:#}")
                    }
                },
                () = &mut up, if !up_done => up_done = true,
            }
        }
    };
    if was_killed {
        let _ = stream.send.reset(0u32.into());
        let _ = stream.recv.stop(0u32.into());
    }
    // However the stream ended, how its connection closed says why.
    match stream.connection.close_reason() {
        Some(reason)
            if river_pilot_net::CloseCode::of(&reason)
                == Some(river_pilot_net::CloseCode::NOT_LINKED) =>
        {
            closed.not_linked.store(true, Ordering::Release);
        }
        Some(river_pilot_net::iroh::endpoint::ConnectionError::LocallyClosed) => {
            closed.here.store(true, Ordering::Release);
        }
        _ => {}
    }
    ended
}

pub(crate) fn max_line_bytes() -> usize {
    // Allow a full supported manifest plus its enclosing link message.
    crate::machine_memory::share()
        .saturating_mul(2)
        .max(128 * 1024 * 1024)
}

/// Reads lines from `stdout`, calling `arriving` as bytes come in,
/// even mid-line, and each complete line goes to `line`. Stops early when
/// either returns `false`. Once `line` sets `zstd`, the bytes after that
/// line are read as one zstd stream, and the limit holds on its lines.
pub async fn read_lines(
    stdout: impl AsyncRead + Unpin,
    zstd: &AtomicBool,
    current: impl FnMut() -> bool,
    arriving: impl FnMut(bool),
    line: impl FnMut(&str) -> bool,
) -> Result<()> {
    read_lines_with_limit(stdout, zstd, current, arriving, line, max_line_bytes()).await
}

async fn read_lines_with_limit(
    stdout: impl AsyncRead + Unpin,
    zstd: &AtomicBool,
    mut current: impl FnMut() -> bool,
    mut arriving: impl FnMut(bool),
    mut line: impl FnMut(&str) -> bool,
    max_bytes: usize,
) -> Result<()> {
    let mut stdout = ZstdReader::new(stdout, Vec::new());
    let mut buffer = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    loop {
        let read = {
            let mut filled = ReadBuf::new(&mut chunk);
            match std::future::poll_fn(|cx| stdout.poll_decode(cx, &mut filled)).await? {
                Decoded::Output => Some(filled.filled().len()),
                Decoded::Input => None,
            }
        };
        let Some(read) = read else {
            arriving(true);
            continue;
        };
        if read == 0 || !current() {
            return Ok(());
        }
        let start = buffer.len();
        buffer.extend_from_slice(&chunk[..read]);
        let mut consumed = 0;
        let mut from = start;
        while let Some(end) = buffer[from..].iter().position(|&b| b == b'\n') {
            let end = from + end;
            anyhow::ensure!(
                end - consumed <= max_bytes,
                "link line exceeded {max_bytes} bytes"
            );
            if !line(&String::from_utf8_lossy(&buffer[consumed..end])) {
                return Ok(());
            }
            consumed = end + 1;
            from = consumed;
            if zstd.load(Ordering::Acquire) && !stdout.started() {
                stdout
                    .start(buffer.split_off(consumed))
                    .context("starting the link's zstd stream")?;
                break;
            }
        }
        buffer.drain(..consumed);
        anyhow::ensure!(
            buffer.len() <= max_bytes,
            "link line exceeded {max_bytes} bytes"
        );
        arriving(!buffer.is_empty());
    }
}

/// The zstd level of a data connection's streams: the link's JSON lines
/// compress about as well at 1 as at 3, for less time and memory.
const ZSTD_LEVEL: i32 = 1;
/// The largest window a data connection's decoder takes (8 MiB), past what
/// `ZSTD_LEVEL` writes, so a hostile frame cannot make it hold more.
const ZSTD_WINDOW_LOG_MAX: u32 = 23;
/// Bytes compressed or read from the connection at a time.
const ZSTD_CHUNK: usize = 64 * 1024;

/// A connection's reader: its bytes as they came until `start`, then one
/// zstd stream. Each read decodes at most what the caller's buffer holds,
/// so a line limit on what it reads bounds what a frame can expand to.
pub(crate) struct ZstdReader<R> {
    inner: R,
    /// Bytes read from `inner` and not yet passed on or decoded, from `at`.
    input: Vec<u8>,
    at: usize,
    decoder: Option<Box<raw::Decoder<'static>>>,
    /// The decoder filled the last buffer it was given, so it may hold more
    /// output with no input. zstd fails a stream run again and again with
    /// neither, so it is run without input only then.
    draining: bool,
}

/// What one step of `ZstdReader::poll_decode` did.
enum Decoded {
    /// Bytes went into the caller's buffer, or none at the end of the stream.
    Output,
    /// Compressed bytes went into the decoder and none decoded yet: a block
    /// still arriving.
    Input,
}

impl<R> ZstdReader<R> {
    /// Reads `buffered`, already read from `inner`, before `inner`.
    pub(crate) fn new(inner: R, buffered: Vec<u8>) -> Self {
        Self {
            inner,
            input: buffered,
            at: 0,
            decoder: None,
            draining: false,
        }
    }

    pub(crate) fn started(&self) -> bool {
        self.decoder.is_some()
    }

    /// Decodes everything from here on as zstd, starting with `buffered`:
    /// what the caller already read past the line that started it.
    pub(crate) fn start(&mut self, mut buffered: Vec<u8>) -> std::io::Result<()> {
        let mut decoder = raw::Decoder::new()?;
        decoder.set_parameter(DParameter::WindowLogMax(ZSTD_WINDOW_LOG_MAX))?;
        buffered.extend_from_slice(&self.input[self.at..]);
        self.input = buffered;
        self.at = 0;
        self.decoder = Some(Box::new(decoder));
        Ok(())
    }
}

impl<R: AsyncRead + Unpin> ZstdReader<R> {
    /// Reads into `buf`, as `poll_read` does, but also says when compressed
    /// bytes came in that decode to nothing yet.
    fn poll_decode(
        &mut self,
        cx: &mut TaskContext<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<Decoded>> {
        if buf.remaining() == 0 {
            return Poll::Ready(Ok(Decoded::Output));
        }
        let Some(decoder) = self.decoder.as_mut() else {
            if self.at < self.input.len() {
                let take = buf.remaining().min(self.input.len() - self.at);
                buf.put_slice(&self.input[self.at..self.at + take]);
                self.at += take;
                return Poll::Ready(Ok(Decoded::Output));
            }
            return Pin::new(&mut self.inner)
                .poll_read(cx, buf)
                .map_ok(|()| Decoded::Output);
        };
        let mut consumed = false;
        loop {
            if self.at < self.input.len() || self.draining {
                let (written, room) = {
                    let mut input = InBuffer::around(&self.input[self.at..]);
                    let mut output = OutBuffer::around(buf.initialize_unfilled());
                    decoder.run(&mut input, &mut output)?;
                    self.at += input.pos();
                    consumed |= input.pos() > 0;
                    (output.pos(), output.capacity())
                };
                self.draining = written == room;
                if written > 0 {
                    buf.advance(written);
                    return Poll::Ready(Ok(Decoded::Output));
                }
                if self.at < self.input.len() {
                    continue;
                }
            }
            if consumed {
                return Poll::Ready(Ok(Decoded::Input));
            }
            self.input.clear();
            self.input.resize(ZSTD_CHUNK, 0);
            self.at = 0;
            let mut read = ReadBuf::new(&mut self.input);
            let polled = Pin::new(&mut self.inner).poll_read(cx, &mut read);
            let filled = read.filled().len();
            self.input.truncate(filled);
            ready!(polled)?;
            if filled == 0 {
                return Poll::Ready(Ok(Decoded::Output));
            }
        }
    }
}

impl<R: AsyncRead + Unpin> AsyncRead for ZstdReader<R> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let this = self.get_mut();
        loop {
            match ready!(this.poll_decode(cx, buf))? {
                Decoded::Output => return Poll::Ready(Ok(())),
                Decoded::Input => {}
            }
        }
    }
}

/// A connection's writer: its bytes as they are until `start`, then one
/// zstd stream, with everything written so far put out on each `flush`.
/// The stream's window lasts across flushes, so each line compresses
/// against the ones before it.
pub(crate) struct ZstdWriter<W> {
    inner: W,
    encoder: Option<Box<raw::Encoder<'static>>>,
    compressed: Compressed,
    /// Bytes went into `encoder` since it last flushed.
    unflushed: bool,
}

/// Compressed bytes not yet written, from `at`.
#[derive(Default)]
struct Compressed {
    bytes: Vec<u8>,
    at: usize,
}

impl Compressed {
    fn poll_write_to<W: AsyncWrite + Unpin>(
        &mut self,
        inner: &mut W,
        cx: &mut TaskContext<'_>,
    ) -> Poll<std::io::Result<()>> {
        while self.at < self.bytes.len() {
            let written = ready!(Pin::new(&mut *inner).poll_write(cx, &self.bytes[self.at..]))?;
            if written == 0 {
                return Poll::Ready(Err(std::io::ErrorKind::WriteZero.into()));
            }
            self.at += written;
        }
        self.bytes.clear();
        self.at = 0;
        Poll::Ready(Ok(()))
    }

    /// Room for `encoder` to put out at least `ZSTD_CHUNK` more bytes.
    fn spare(&mut self) -> OutBuffer<'_, Vec<u8>> {
        self.bytes.reserve(ZSTD_CHUNK);
        let end = self.bytes.len();
        OutBuffer::around_pos(&mut self.bytes, end)
    }
}

impl<W> ZstdWriter<W> {
    pub(crate) fn new(inner: W) -> Self {
        Self {
            inner,
            encoder: None,
            compressed: Compressed::default(),
            unflushed: false,
        }
    }

    /// Compresses everything written from here on.
    pub(crate) fn start(&mut self) -> std::io::Result<()> {
        self.encoder = Some(Box::new(raw::Encoder::new(ZSTD_LEVEL)?));
        Ok(())
    }
}

impl<W: AsyncWrite + Unpin> AsyncWrite for ZstdWriter<W> {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        let this = self.get_mut();
        let Some(encoder) = this.encoder.as_mut() else {
            return Pin::new(&mut this.inner).poll_write(cx, buf);
        };
        // A full connection takes nothing more, as it would plain.
        ready!(this.compressed.poll_write_to(&mut this.inner, cx))?;
        let mut input = InBuffer::around(&buf[..buf.len().min(ZSTD_CHUNK)]);
        while input.pos() < input.src.len() {
            encoder.run(&mut input, &mut this.compressed.spare())?;
        }
        this.unflushed = true;
        Poll::Ready(Ok(input.pos()))
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<std::io::Result<()>> {
        let this = self.get_mut();
        if let Some(encoder) = this.encoder.as_mut() {
            while this.unflushed {
                ready!(this.compressed.poll_write_to(&mut this.inner, cx))?;
                this.unflushed = encoder.flush(&mut this.compressed.spare())? > 0;
            }
            ready!(this.compressed.poll_write_to(&mut this.inner, cx))?;
        }
        Pin::new(&mut this.inner).poll_flush(cx)
    }

    fn poll_shutdown(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
    ) -> Poll<std::io::Result<()>> {
        ready!(self.as_mut().poll_flush(cx))?;
        Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }
}

/// `lines` read on through a `ZstdReader`, as one zstd stream from here on
/// when `zstd` is set, keeping what `lines` already buffered past the line
/// it last read.
pub(crate) fn zstd_lines<R: AsyncRead + Unpin>(
    lines: Lines<BufReader<R>>,
    zstd: bool,
) -> std::io::Result<Lines<BufReader<ZstdReader<R>>>> {
    let reader = lines.into_inner();
    let buffered = reader.buffer().to_vec();
    let mut reader = ZstdReader::new(reader.into_inner(), buffered);
    if zstd {
        reader.start(Vec::new())?;
    }
    Ok(BufReader::new(reader).lines())
}

/// Keeps the last 4 KB `stderr` printed, which names why ssh or the remote
/// command gave up, and records the first SSH host-key or authentication error
/// line in `auth_or_host_key` before the 4 KB cap can truncate it.
pub async fn keep_stderr(
    stderr: ChildStderr,
    label: String,
    kept: std::sync::Arc<parking_lot::Mutex<String>>,
    auth_or_host_key: std::sync::Arc<parking_lot::Mutex<Option<String>>>,
) {
    let mut lines = BufReader::new(stderr).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        tracing::warn!(host = %label, "ssh: {line}");
        if crate::ssh::is_ssh_auth_or_host_key_error(&line) {
            let is_host_key = crate::ssh::is_ssh_host_key_error(&line);
            let mut slot = auth_or_host_key.lock();
            if slot.is_none()
                || (is_host_key
                    && slot
                        .as_deref()
                        .is_some_and(|prev| !crate::ssh::is_ssh_host_key_error(prev)))
            {
                *slot = Some(line.clone());
            }
        }
        let mut kept = kept.lock();
        if !kept.is_empty() {
            kept.push('\n');
        }
        kept.push_str(&line);
        if kept.len() > 4096 {
            let cut = (kept.len() - 4096..kept.len())
                .find(|index| kept.is_char_boundary(*index))
                .unwrap_or(kept.len());
            kept.drain(..cut);
        }
    }
}

const RTT_SAMPLES: usize = 60;
/// Unanswered pings remembered at once; a connection silent this long is
/// replaced well before the oldest is forgotten.
const PINGS_KEPT: usize = 64;
/// The shown round trip is the smallest of this many recent ones, one a
/// second: the link's own latency without a moment a pong waited behind
/// data, and a link that slows shows it within these seconds.
const RTT_WINDOW: usize = 5;

/// What one connection's bytes say about whether it is alive.
#[derive(Default)]
pub struct Liveness {
    samples: VecDeque<u32>,
    answered: u64,
    pings: HashMap<u64, Instant>,
    /// When the first ping since the last pong or reply went out.
    silent_since: Option<Instant>,
    /// When the connection must have answered or be replaced.
    deadline: Option<Instant>,
    /// The silence limit of the last ping.
    limit: Duration,
    arriving: Option<tokio::time::Instant>,
}

impl Liveness {
    pub fn ping(&mut self, seq: u64, limit: Duration) {
        let now = Instant::now();
        if self.pings.len() >= PINGS_KEPT
            && let Some(oldest) = self.pings.keys().min().copied()
        {
            self.pings.remove(&oldest);
        }
        self.pings.insert(seq, now);
        self.silent_since.get_or_insert(now);
        self.limit = limit;
        let deadline = now + limit;
        self.deadline = Some(self.deadline.map_or(deadline, |old| old.min(deadline)));
    }

    /// When ping `seq` went out, while it waits for its pong.
    pub fn sent_at(&self, seq: u64) -> Option<Instant> {
        self.pings.get(&seq).copied()
    }

    /// A pong or a reply came back: the connection carries round trips.
    pub fn replied(&mut self) {
        self.silent_since = None;
        self.deadline = None;
    }

    /// Bytes came in; `partial` while they end inside a line.
    pub fn arriving(&mut self, partial: bool) {
        self.arriving = partial.then(tokio::time::Instant::now);
    }

    /// Bytes of a line came in within the last ping's silence limit.
    pub fn receiving(&self) -> bool {
        self.arriving
            .is_some_and(|last| last.elapsed() < self.limit)
    }

    pub fn is_ping(&self, seq: u64) -> bool {
        self.pings.contains_key(&seq)
    }

    /// Records a pong; `true` when the shown round trip changed.
    pub fn pong(&mut self, seq: u64) -> bool {
        let Some(sent) = self.pings.remove(&seq) else {
            return false;
        };
        let before = self.shown();
        self.samples
            .push_back(u32::try_from(sent.elapsed().as_millis()).unwrap_or(u32::MAX));
        self.answered += 1;
        while self.samples.len() > RTT_SAMPLES {
            self.samples.pop_front();
        }
        before != self.shown()
    }

    /// How long the connection has gone unanswered past a ping's deadline,
    /// unless a line still arriving or an upload until `excused` explains it.
    pub fn silent_past_deadline(&self, excused: Instant) -> Option<Duration> {
        let deadline = self.deadline?;
        let since = self.silent_since?;
        let now = Instant::now();
        (now >= deadline && now >= excused && !self.receiving()).then(|| since.elapsed())
    }

    /// How long the oldest unanswered ping has waited.
    pub fn quiet_for(&self) -> Option<Duration> {
        self.silent_since.map(|since| since.elapsed())
    }

    pub fn shown(&self) -> Option<u32> {
        self.samples.iter().rev().take(RTT_WINDOW).min().copied()
    }

    pub fn samples(&self) -> Vec<u32> {
        self.samples.iter().copied().collect()
    }

    pub fn answered(&self) -> u64 {
        self.answered
    }
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use super::Liveness;

    #[tokio::test(start_paused = true)]
    async fn large_response_progress_keeps_the_link_alive_until_bytes_stop() {
        let mut live = Liveness::default();
        let limit = Duration::from_secs(25);
        live.ping(1, limit);
        let pending_since = Instant::now() - Duration::from_secs(300);
        live.silent_since = Some(pending_since);
        live.deadline = Some(pending_since + limit);
        live.arriving(true);

        for _ in 0..200 {
            tokio::time::advance(Duration::from_secs(1)).await;
            live.arriving(true);
            assert!(live.receiving());
            assert!(live.silent_past_deadline(pending_since).is_none());
        }
        tokio::time::advance(limit).await;
        assert!(!live.receiving());
        assert!(live.silent_past_deadline(pending_since).is_some());
        live.arriving(true);
        assert!(live.receiving());
        live.arriving(false);
        assert!(!live.receiving());
    }

    fn answer(live: &mut Liveness, seq: u64, millis: u64) {
        live.pings
            .insert(seq, Instant::now() - Duration::from_millis(millis));
        live.pong(seq);
    }

    /// What `program` is asked to run for each kind of connection.
    async fn ssh_arguments(program: &str) -> Vec<Vec<String>> {
        let transport = super::Transport::Ssh {
            program: program.into(),
            destination: "team@team-box".into(),
            link: "river-pilot-daemon link".into(),
            attach: "river-pilot-daemon attach".into(),
            iroh_proxy: None,
            native: false,
        };
        let mut all = Vec::new();
        for legacy in [false, true] {
            let command = transport.command(legacy, true, false).await.unwrap();
            all.push(
                command
                    .as_std()
                    .get_args()
                    .map(|arg| arg.to_string_lossy().into_owned())
                    .collect(),
            );
        }
        all
    }

    #[tokio::test]
    async fn an_iroh_ssh_link_emits_proxy_command_and_proxy_jump_none_before_destination() {
        let proxy_cmd = crate::ssh::iroh_proxy_command_for(
            std::path::Path::new(
                "/Applications/River Pilot 100% Test.app/Contents/MacOS/river-pilot",
            ),
            "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            "vm-box",
            Some(std::path::Path::new(
                "/tmp/river-pilot 50% test/daemon.sock",
            )),
        )
        .expect("valid proxy command");
        // `%` must be escaped to `%%` so OpenSSH's `percent_expand()` never expands tokens.
        // Unix quotes every argument with POSIX single quotes; Windows leaves non-empty
        // arguments without spaces/tabs/quotes unquoted and double-quotes the rest.
        let quote = |s: &str| {
            if cfg!(windows) {
                if s.is_empty() || s.chars().any(|c| matches!(c, ' ' | '\t' | '"')) {
                    format!("\"{s}\"")
                } else {
                    s.to_owned()
                }
            } else {
                format!("'{s}'")
            }
        };
        assert!(
            proxy_cmd.contains(&format!(
                "{} daemon iroh-proxy",
                quote("/Applications/River Pilot 100%% Test.app/Contents/MacOS/river-pilot")
            )),
            "{proxy_cmd}"
        );
        assert!(
            proxy_cmd.contains(&quote("/tmp/river-pilot 50%% test/daemon.sock")),
            "{proxy_cmd}"
        );
        // Daemon binaries (default or downstream flavors) emit direct `iroh-proxy`,
        // while desktop app binaries emit `daemon iroh-proxy`.
        let oss_daemon_cmd = crate::ssh::iroh_proxy_command_for(
            std::path::Path::new("/usr/local/bin/river-pilot-daemon"),
            "0123",
            "vm-box",
            None,
        )
        .expect("oss daemon");
        assert!(
            oss_daemon_cmd.starts_with(&format!(
                "{} iroh-proxy ",
                quote("/usr/local/bin/river-pilot-daemon")
            )),
            "{oss_daemon_cmd}"
        );
        let custom_daemon_cmd = crate::ssh::iroh_proxy_command_for(
            std::path::Path::new("/usr/local/bin/river-pilot-custom-daemon"),
            "0123",
            "vm-box",
            None,
        )
        .expect("custom daemon");
        assert!(
            custom_daemon_cmd.starts_with(&format!(
                "{} iroh-proxy ",
                quote("/usr/local/bin/river-pilot-custom-daemon")
            )),
            "{custom_daemon_cmd}"
        );
        let custom_desktop_cmd = crate::ssh::iroh_proxy_command_for(
            std::path::Path::new(
                "/Applications/River Pilot Custom.app/Contents/MacOS/river-pilot-custom",
            ),
            "0123",
            "vm-box",
            None,
        )
        .expect("custom desktop");
        assert!(
            custom_desktop_cmd.contains(&format!(
                "{} daemon iroh-proxy ",
                quote("/Applications/River Pilot Custom.app/Contents/MacOS/river-pilot-custom")
            )),
            "{custom_desktop_cmd}"
        );
        // Control characters / newlines must be rejected.
        assert!(
            crate::ssh::iroh_proxy_command_for(
                std::path::Path::new("/tmp/bad\npath"),
                "0123",
                "vm-box",
                None
            )
            .is_err()
        );
        assert!(
            crate::ssh::iroh_proxy_command_for(
                std::path::Path::new("/usr/bin/river-pilot-daemon"),
                "0123",
                "vm-box",
                Some(std::path::Path::new("/tmp/bad\r\nsock"))
            )
            .is_err()
        );

        let transport = super::Transport::Ssh {
            program: "/nonexistent/ssh".into(),
            destination: "vm-box".into(),
            link: "river-pilot-daemon link".into(),
            attach: "river-pilot-daemon attach".into(),
            iroh_proxy: Some(super::IrohProxy {
                endpoint: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef".into(),
                command: proxy_cmd.clone(),
                fallback_ssh: true,
            }),
            native: true,
        };

        // With use_iroh = true, strict_host_key = true: SHELL=/bin/sh is forced,
        // and StrictHostKeyChecking=yes, ProxyCommand, and ProxyJump=none appear
        // before destination.
        let iroh_cmd = transport.command(false, true, true).await.unwrap();
        let has_posix_shell = iroh_cmd
            .as_std()
            .get_envs()
            .any(|(k, v)| k == "SHELL" && v == Some(std::ffi::OsStr::new("/bin/sh")));
        assert!(has_posix_shell, "iroh ssh must set SHELL=/bin/sh");
        let iroh_args: Vec<String> = iroh_cmd
            .as_std()
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        let dest_idx = iroh_args
            .iter()
            .position(|arg| arg == "vm-box")
            .expect("destination present");
        let strict_idx = iroh_args
            .windows(2)
            .position(|pair| pair[0] == "-o" && pair[1] == "StrictHostKeyChecking=yes")
            .expect("StrictHostKeyChecking=yes option present");
        let proxy_idx = iroh_args
            .windows(2)
            .position(|pair| pair[0] == "-o" && pair[1] == format!("ProxyCommand={proxy_cmd}"))
            .expect("ProxyCommand option present");
        let jump_idx = iroh_args
            .windows(2)
            .position(|pair| pair[0] == "-o" && pair[1] == "ProxyJump=none")
            .expect("ProxyJump=none option present");
        assert!(strict_idx < dest_idx, "{iroh_args:?}");
        assert!(proxy_idx < dest_idx, "{iroh_args:?}");
        assert!(jump_idx < dest_idx, "{iroh_args:?}");

        // With use_iroh = false, strict_host_key = true (fallback after Iroh
        // security refusal): omits ProxyCommand/ProxyJump=none while still
        // enforcing StrictHostKeyChecking=yes before destination.
        let strict_fallback_args: Vec<String> = transport
            .command(false, false, true)
            .await
            .unwrap()
            .as_std()
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        assert!(
            !strict_fallback_args
                .iter()
                .any(|arg| arg.starts_with("ProxyCommand=") || arg == "ProxyJump=none"),
            "direct fallback must omit Iroh proxy options: {strict_fallback_args:?}"
        );
        assert!(
            strict_fallback_args
                .windows(2)
                .any(|pair| pair[0] == "-o" && pair[1] == "StrictHostKeyChecking=yes"),
            "post-refusal fallback must enforce StrictHostKeyChecking=yes: {strict_fallback_args:?}"
        );

        // With use_iroh = false, strict_host_key = false (transient direct SSH
        // fallback): neither ProxyCommand nor StrictHostKeyChecking override is passed.
        let direct_args: Vec<String> = transport
            .command(false, false, false)
            .await
            .unwrap()
            .as_std()
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        assert!(
            !direct_args.iter().any(|arg| {
                arg.starts_with("ProxyCommand=")
                    || arg == "ProxyJump=none"
                    || arg == "StrictHostKeyChecking=yes"
            }),
            "direct fallback without security refusal must omit overrides: {direct_args:?}"
        );
    }

    #[tokio::test]
    async fn an_ssh_link_forwards_no_agent_x11_or_port_and_shares_no_connection() {
        // No ssh answers `ssh -G` here, so only River Pilot's own options are read.
        for args in ssh_arguments("/nonexistent/ssh").await {
            for option in [
                "BatchMode=yes",
                "ForwardAgent=no",
                "ForwardX11=no",
                "ClearAllForwardings=yes",
                "ControlMaster=no",
                "ControlPath=none",
            ] {
                assert!(
                    args.windows(2)
                        .any(|pair| pair[0] == "-o" && pair[1] == option),
                    "missing -o {option} in {args:?}"
                );
            }
            assert_eq!(args[args.len() - 3], "--", "{args:?}");
            assert_eq!(args[args.len() - 2], "team@team-box", "{args:?}");
        }
    }

    #[test]
    fn the_shown_round_trip_follows_a_link_that_slows_within_seconds() {
        let mut live = Liveness::default();
        for seq in 0..30 {
            answer(&mut live, seq, 1);
        }
        answer(&mut live, 30, 2_000);
        assert!(
            live.shown().unwrap() < 100,
            "one pong held behind data is not the link's latency"
        );
        for seq in 31..36 {
            answer(&mut live, seq, 2_000);
        }
        assert!(
            live.shown().unwrap() >= 1_500,
            "six slow round trips in a row are the link's latency: {:?}",
            live.shown()
        );
    }
}

#[cfg(test)]
mod line_limit_tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn fragmented_lines_enforce_the_limit_before_newline_or_eof() -> Result<()> {
        for (payload, valid) in [
            (&b"12345678\n"[..], true),
            (&b"123456789\n"[..], false),
            (&b"123456789"[..], false),
        ] {
            let (mut writer, reader) = tokio::io::duplex(2);
            let writing = tokio::spawn(async move { writer.write_all(payload).await });
            let mut seen = Vec::new();
            let result = read_lines_with_limit(
                reader,
                &AtomicBool::new(false),
                || true,
                |_| {},
                |line| {
                    seen.push(line.to_owned());
                    true
                },
                8,
            )
            .await;
            assert_eq!(result.is_ok(), valid);
            if valid {
                assert_eq!(seen, ["12345678"]);
            }
            let _ = writing.await?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn both_link_readers_accept_legacy_frames_larger_than_128_mib() -> Result<()> {
        let length = 150 * 1024 * 1024;
        let stream = || {
            tokio::io::repeat(b'x')
                .take(length as u64)
                .chain(&b"\n"[..])
        };
        let mut seen = 0;
        read_lines(
            stream(),
            &AtomicBool::new(false),
            || true,
            |_| {},
            |line| {
                assert_eq!(line.len(), length);
                seen += 1;
                true
            },
        )
        .await?;
        assert_eq!(seen, 1);
        let mut lines = tokio::io::BufReader::new(stream()).lines();
        let mut partial = Vec::new();
        let inbound = super::super::serve::Inbound::app();
        let line = super::super::serve::next_line(&mut lines, &mut partial, &inbound)
            .await?
            .unwrap();
        assert_eq!(line.len(), length);
        assert!(partial.is_empty());
        Ok(())
    }
}

#[cfg(test)]
mod zstd_tests {
    use super::*;
    use crate::link::serve::{Inbound, next_line};

    /// `lines` as a zstd stream, each line flushed as a data connection's
    /// writer flushes it.
    async fn compressed(lines: &[&str]) -> Result<Vec<u8>> {
        let mut writer = ZstdWriter::new(Vec::new());
        writer.start()?;
        for line in lines {
            writer.write_all(line.as_bytes()).await?;
            writer.write_all(b"\n").await?;
            writer.flush().await?;
        }
        Ok(writer.inner)
    }

    /// A daemon's hello and the first zstd frames behind it can come in one
    /// read: what was read past the hello is decoded, on either end.
    #[tokio::test]
    async fn the_zstd_frames_read_with_the_hello_are_decoded() -> Result<()> {
        let hello =
            r#"{"hello":{"role":"data","client":"c","protocol":1,"capabilities":["data_zstd"]}}"#;
        let frames = [
            r#"{"msg":{"event":{"name":"river-pilot-daily","payload":null}}}"#,
            r#"{"pong":{"seq":1}}"#,
        ];
        let mut bytes = format!("{hello}\n").into_bytes();
        bytes.extend(compressed(&frames).await?);

        let zstd = AtomicBool::new(false);
        let mut seen = Vec::new();
        read_lines_with_limit(
            &bytes[..],
            &zstd,
            || true,
            |_| {},
            |line| {
                zstd.store(true, Ordering::Release);
                seen.push(line.to_owned());
                true
            },
            1024,
        )
        .await?;
        assert_eq!(seen, [hello, frames[0], frames[1]]);

        let inbound = Inbound::app();
        let mut partial = Vec::new();
        let mut lines = BufReader::new(&bytes[..]).lines();
        let first = next_line(&mut lines, &mut partial, &inbound).await?;
        assert_eq!(first.as_deref(), Some(hello));
        let mut lines = zstd_lines(lines, true)?;
        for frame in frames {
            let line = next_line(&mut lines, &mut partial, &inbound).await?;
            assert_eq!(line.as_deref(), Some(frame));
        }
        assert_eq!(next_line(&mut lines, &mut partial, &inbound).await?, None);
        Ok(())
    }

    /// A flushed line reaches the far end while the stream stays open, so a
    /// ping, a pong or a credit never waits in the encoder for more.
    #[tokio::test]
    async fn a_flushed_line_arrives_before_another_is_written() -> Result<()> {
        let (ours, theirs) = tokio::io::duplex(64 * 1024);
        let mut writer = ZstdWriter::new(ours);
        writer.start()?;
        let mut reader = ZstdReader::new(theirs, Vec::new());
        reader.start(Vec::new())?;
        let mut lines = BufReader::new(reader).lines();
        for seq in 0..3 {
            let ping = format!(r#"{{"ping":{{"seq":{seq}}}}}"#);
            writer.write_all(format!("{ping}\n").as_bytes()).await?;
            writer.flush().await?;
            let line = tokio::time::timeout(Duration::from_secs(5), lines.next_line()).await??;
            assert_eq!(line, Some(ping));
        }
        Ok(())
    }

    /// An idle stream polled again and again, as a reader raced against
    /// other work is, stays open: zstd is never run with nothing to do.
    #[tokio::test]
    async fn an_idle_stream_polled_again_and_again_stays_open() -> Result<()> {
        let (ours, theirs) = tokio::io::duplex(64 * 1024);
        let mut writer = ZstdWriter::new(ours);
        writer.start()?;
        let mut reader = ZstdReader::new(theirs, Vec::new());
        reader.start(Vec::new())?;
        let mut chunk = [0u8; 1024];
        for seq in 0..2 {
            let ping = format!("{{\"ping\":{{\"seq\":{seq}}}}}\n");
            writer.write_all(ping.as_bytes()).await?;
            writer.flush().await?;
            let read = std::future::poll_fn(|cx| {
                let mut filled = ReadBuf::new(&mut chunk);
                Pin::new(&mut reader)
                    .poll_read(cx, &mut filled)
                    .map_ok(|()| filled.filled().to_vec())
            })
            .await?;
            assert_eq!(read, ping.as_bytes());
            let idle = std::future::poll_fn(|cx| {
                Poll::Ready((0..64).all(|_| {
                    Pin::new(&mut reader)
                        .poll_read(cx, &mut ReadBuf::new(&mut chunk))
                        .is_pending()
                }))
            })
            .await;
            assert!(idle, "an idle stream waits, never failing");
        }
        Ok(())
    }

    /// Compressed bytes of a block still arriving count as a line arriving,
    /// so a large line on a slow link is not taken for a silent one.
    #[tokio::test]
    async fn the_bytes_of_a_block_still_arriving_count_as_arriving() -> Result<()> {
        let line = (0..200_000u64)
            .map(|i| {
                char::from(
                    b"0123456789abcdef"[(i.wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 60) as usize],
                )
            })
            .collect::<String>();
        let wire = compressed(&[line.as_str()]).await?;
        let (mut ours, theirs) = tokio::io::duplex(1 << 20);
        ours.write_all(b"hello\n").await?;
        ours.write_all(&wire[..1000]).await?;
        let (told, mut arrivals) = tokio::sync::mpsc::unbounded_channel();
        let reading = tokio::spawn(async move {
            let zstd = AtomicBool::new(false);
            let mut lines = Vec::new();
            read_lines_with_limit(
                theirs,
                &zstd,
                || true,
                |partial| {
                    let _ = told.send(partial);
                },
                |line| {
                    zstd.store(true, Ordering::Release);
                    lines.push(line.len());
                    true
                },
                1 << 20,
            )
            .await?;
            anyhow::Ok(lines)
        });
        let arrived = tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(partial) = arrivals.recv().await {
                if partial {
                    return true;
                }
            }
            false
        })
        .await?;
        assert!(arrived, "part of a block counts as a line arriving");
        ours.write_all(&wire[1000..]).await?;
        drop(ours);
        assert_eq!(reading.await??, [5, line.len()]);
        Ok(())
    }

    /// A small zstd frame that expands past the line limit ends the read at
    /// the limit, never decoding the rest of it.
    #[tokio::test]
    async fn a_frame_expanding_past_the_line_limit_fails_at_the_limit() -> Result<()> {
        let limit = 64 * 1024;
        let bomb = vec![b'x'; 256 * limit];
        let mut bytes = b"hello\n".to_vec();
        bytes.extend(compressed(&[std::str::from_utf8(&bomb)?]).await?);
        assert!(bytes.len() < limit, "{} bytes", bytes.len());
        let zstd = AtomicBool::new(false);
        let mut lines = 0;
        let error = read_lines_with_limit(
            &bytes[..],
            &zstd,
            || true,
            |_| {},
            |_| {
                zstd.store(true, Ordering::Release);
                lines += 1;
                true
            },
            limit,
        )
        .await
        .expect_err("a line past the limit fails");
        assert!(format!("{error:#}").contains("exceeded"), "{error:#}");
        assert_eq!(lines, 1, "only the hello was a line");
        Ok(())
    }

    /// A catch-up's batch of replica rows, as JSON, crosses a zstd data
    /// connection at a fifth of its size or less.
    #[tokio::test]
    async fn a_replica_batch_crosses_at_a_fifth_of_its_size() -> Result<()> {
        let words = "the agent reads the file and runs the tests then edits the code to fix the failing case"
            .split(' ')
            .collect::<Vec<_>>();
        let id = |i: u128| {
            format!(
                "{:032x}",
                i.wrapping_mul(0x9E37_79B9_7F4A_7C15)
                    .wrapping_add(0x7F4A_7C15_9E37_79B9)
                    .wrapping_mul(0xBF58_476D_1CE4_E5B9_D1B5_4A32_D192_ED03)
            )
        };
        let rows = (0..256usize)
            .map(|i| {
                let text = (0..12 + i % 20)
                    .map(|k| words[(i * 7 + k) % words.len()])
                    .collect::<Vec<_>>()
                    .join(" ");
                let key = id(i as u128);
                let kind = ["assistant", "tool", "reasoning"][i % 3];
                serde_json::json!({"seq": 1000 + i, "table": "items", "key": key, "value": {
                    "id": key, "threadId": format!("thread-{}", i % 8),
                    "kind": kind,
                    "state": "complete", "text": text, "rev": i,
                    "at": format!("2026-12-28T10:{:02}:{:02}.{:03}Z", i / 60 % 60, i % 60, i * 37 % 1000),
                }})
            })
            .collect::<Vec<_>>();
        let batch =
            serde_json::json!({"msg": {"batch": {"rows": rows, "generation": "g-1"}}}).to_string();
        let wire = compressed(&[batch.as_str()]).await?;
        assert!(
            wire.len() * 5 <= batch.len() + 1,
            "{} bytes became {}",
            batch.len() + 1,
            wire.len()
        );
        Ok(())
    }

    /// Only a transport that leaves the bytes as they are offers
    /// `DATA_ZSTD`: ssh compresses its own (`Compression=yes`).
    #[test]
    fn only_an_uncompressed_transport_offers_data_zstd() {
        let ssh = Transport::Ssh {
            program: "ssh".into(),
            destination: "devbox".into(),
            link: "river-pilot-daemon link".into(),
            attach: "river-pilot-daemon attach".into(),
            iroh_proxy: None,
            native: true,
        };
        assert!(!ssh.offers_data_zstd(false), "an ssh child");
        assert!(
            ssh.offers_data_zstd(true),
            "a native river-pilot/link/1 stream"
        );
        let command = Transport::Command {
            argv: vec!["river-pilot-daemon".into(), "link".into()],
        };
        assert!(command.offers_data_zstd(false), "a command's stdio");
    }
}
