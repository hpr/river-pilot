//! A data connection's `DATA_ZSTD`: a link whose daemon accepts it is zstd
//! both ways past the hellos, and every pairing of a build with and one
//! without it links in plain lines, as before.
//!
//! The daemon here is `serve::data` in this process, behind a Unix socket
//! that the link's command reaches through `perl`, relaying its stdio as a
//! remote `river-pilot-daemon link` does. An old build's end is a pinned
//! hello: the daemon of one never echoes `DATA_ZSTD`, and its client never
//! offers it.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

use anyhow::{Context, Result, anyhow, ensure};
use parking_lot::Mutex;
use serde_json::Value;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{UnixListener, UnixStream},
    sync::oneshot,
};

use super::{Excuse, Link, Side, spawn_writer};
use crate::{
    app::{Core, Events, Install, NoopPlatform, State},
    config::Config,
    link::{
        DATA_ZSTD,
        conn::{Transport, ZstdReader},
        serve::{self, Broadcast, Clients, Feed, Inbound},
        wire::{ControlMsg, DataMsg, Hello, LINK_LEVEL, Line, PROTOCOL, Role, encode},
    },
    session::HOSTS_CAPABILITY,
    store::Store,
};

const WAIT: Duration = Duration::from_secs(30);

/// Relays stdio to the Unix socket its argument names, both ways.
const RELAY: &str = r#"
use IO::Socket::UNIX;
my $socket = IO::Socket::UNIX->new(Peer => shift) or die "connecting: $!";
if (my $pid = fork) {
    my $bytes;
    while (sysread(STDIN, $bytes, 65536)) { syswrite($socket, $bytes) or last }
    shutdown($socket, 1);
    waitpid($pid, 0);
} else {
    my $bytes;
    while (sysread($socket, $bytes, 65536)) { syswrite(STDOUT, $bytes) or last }
}
"#;

/// A daemon in this process: it answers a control connection's hello and
/// pings, and serves a data connection with `serve::data`, accepting
/// `DATA_ZSTD` when it `knows_zstd`.
struct Daemon {
    core: Core,
    socket: PathBuf,
    /// The hellos its data connections opened with.
    data_hellos: Arc<Mutex<Vec<Hello>>>,
}

/// A `Daemon` whose store and socket are in `root`.
fn daemon(root: &Path, knows_zstd: bool) -> Result<Daemon> {
    let broadcast = Arc::new(Broadcast::default());
    let state = State::new(
        Install {
            root: root.to_owned(),
            resource_dir: root.to_owned(),
            system_config_dir: root.to_owned(),
            version: "test".into(),
        },
        Store::open(root)?,
        Config::default(),
        None,
    )?;
    let core = Core::new(Arc::new(state), broadcast.clone(), Arc::new(NoopPlatform));
    let socket = root.join("d.sock");
    let listener = UnixListener::bind(&socket)?;
    let data_hellos: Arc<Mutex<Vec<Hello>>> = Arc::default();
    let clients = Arc::new(Clients::default());
    let (serving, hellos) = (core.clone(), data_hellos.clone());
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let (core, broadcast, clients, hellos) = (
                serving.clone(),
                broadcast.clone(),
                clients.clone(),
                hellos.clone(),
            );
            tokio::spawn(async move {
                let (read, mut write) = stream.into_split();
                let mut lines = BufReader::new(read).lines();
                let Ok(Some(first)) = lines.next_line().await else {
                    return;
                };
                let Ok(Line::<DataMsg>::Hello(theirs)) = serde_json::from_str(&first) else {
                    return;
                };
                let reply = Hello {
                    role: theirs.role,
                    client: theirs.client.clone(),
                    protocol: PROTOCOL,
                    host: "devbox".into(),
                    name: "devbox".into(),
                    version: String::new(),
                    instance: "daemon".into(),
                    capabilities: vec![HOSTS_CAPABILITY.to_owned()],
                    link_level: LINK_LEVEL,
                    shared: false,
                    os: None,
                    home: None,
                    iroh: None,
                };
                match theirs.role {
                    Role::Control => {
                        let hello = encode(&Line::<ControlMsg>::Hello(reply));
                        if write
                            .write_all(format!("{hello}\n").as_bytes())
                            .await
                            .is_err()
                        {
                            return;
                        }
                        while let Ok(Some(line)) = lines.next_line().await {
                            let Ok(Line::<ControlMsg>::Ping { seq }) = serde_json::from_str(&line)
                            else {
                                continue;
                            };
                            let pong = encode(&Line::<ControlMsg>::Pong { seq });
                            if write
                                .write_all(format!("{pong}\n").as_bytes())
                                .await
                                .is_err()
                            {
                                return;
                            }
                        }
                    }
                    Role::Data => {
                        let mut inbound = Inbound::app();
                        inbound.data_zstd =
                            knows_zstd && theirs.capabilities.iter().any(|c| c == DATA_ZSTD);
                        hellos.lock().push(theirs);
                        let events = broadcast.subscribe();
                        let _ = serve::data(
                            lines,
                            write,
                            reply,
                            &core,
                            &clients,
                            &inbound,
                            events,
                            Feed::Events {
                                selected: |_: &str| false,
                            },
                            || {},
                        )
                        .await;
                    }
                }
            });
        }
    });
    Ok(Daemon {
        core,
        socket,
        data_hellos,
    })
}

/// The names of the events a link handed on.
#[derive(Default)]
struct Heard(Mutex<Vec<String>>);

impl Events for Heard {
    fn emit(&self, name: &str, _payload: Value) -> Result<()> {
        self.0.lock().push(name.to_owned());
        Ok(())
    }
}

/// A window's link to `daemon` through `perl`, a command's stdio as the
/// desktop's own link to its daemon is.
fn link(daemon: &Daemon, heard: Arc<Heard>) -> Arc<Link> {
    Link::start(
        "devbox".into(),
        Transport::Command {
            argv: vec![
                "perl".into(),
                "-e".into(),
                RELAY.into(),
                daemon.socket.display().to_string(),
            ],
        },
        Side {
            host: String::new(),
            name: String::new(),
            capabilities: vec![HOSTS_CAPABILITY.to_owned()],
            events: heard,
            platform: Arc::new(NoopPlatform),
            handler: None,
            broadcast: None,
        },
        &tokio::runtime::Handle::current(),
    )
}

async fn until(what: &str, mut done: impl FnMut() -> bool) -> Result<()> {
    let started = Instant::now();
    while !done() {
        ensure!(started.elapsed() < WAIT, "{what} never happened");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    Ok(())
}

/// A new link offers `DATA_ZSTD` over a command, and whichever daemon it
/// meets, its data connection carries the daemon's events down and its
/// pings and their pongs both ways: zstd with a daemon that echoes it,
/// plain lines with one from before it.
#[tokio::test(flavor = "multi_thread")]
async fn a_new_link_carries_data_both_ways_with_a_new_or_an_old_daemon() -> Result<()> {
    for knows_zstd in [true, false] {
        let root = tempfile::tempdir()?;
        let daemon = daemon(root.path(), knows_zstd)?;
        let heard = Arc::new(Heard::default());
        let link = link(&daemon, heard.clone());
        until("the data connection's handshake", || link.up(Role::Data)).await?;
        let offered = daemon
            .data_hellos
            .lock()
            .first()
            .is_some_and(|hello| hello.capabilities.iter().any(|c| c == DATA_ZSTD));
        assert!(offered, "a command's data hello offers {DATA_ZSTD}");
        let accepted = link.data.capabilities.lock().iter().any(|c| c == DATA_ZSTD);
        assert_eq!(
            accepted, knows_zstd,
            "only a daemon that knows {DATA_ZSTD} accepts it"
        );
        until("an event reaching the window", || {
            let _ = daemon.core.emit("river-pilot-daily", Value::Null);
            heard
                .0
                .lock()
                .iter()
                .any(|name| name == "river-pilot-daily")
        })
        .await?;
        until("a data pong", || link.data.live.lock().answered() > 0).await?;
        link.stop();
    }
    Ok(())
}

/// A client from before `DATA_ZSTD` says hello without it, so a daemon new
/// or old answers and pongs in plain lines.
#[tokio::test(flavor = "multi_thread")]
async fn an_old_client_gets_plain_lines_from_a_new_or_an_old_daemon() -> Result<()> {
    for knows_zstd in [true, false] {
        let root = tempfile::tempdir()?;
        let daemon = daemon(root.path(), knows_zstd)?;
        let (read, mut write) = UnixStream::connect(&daemon.socket).await?.into_split();
        write
            .write_all(
                concat!(
                    r#"{"hello":{"role":"data","client":"old-window","protocol":1,"#,
                    r#""capabilities":["hosts"],"link_level":2}}"#,
                    "\n",
                    r#"{"ping":{"seq":7}}"#,
                    "\n"
                )
                .as_bytes(),
            )
            .await?;
        let mut lines = BufReader::new(read).lines();
        let hello = tokio::time::timeout(WAIT, lines.next_line())
            .await??
            .context("the daemon closed without a hello")?;
        let Line::<DataMsg>::Hello(hello) = serde_json::from_str(&hello)? else {
            return Err(anyhow!("the daemon's first line is no hello: {hello}"));
        };
        assert!(!hello.capabilities.iter().any(|c| c == DATA_ZSTD));
        tokio::time::timeout(WAIT, async {
            loop {
                let line = lines
                    .next_line()
                    .await?
                    .context("the daemon closed before its pong")?;
                if matches!(
                    serde_json::from_str(&line),
                    Ok(Line::<DataMsg>::Pong { seq: 7 })
                ) {
                    return anyhow::Ok(());
                }
            }
        })
        .await??;
    }
    Ok(())
}

/// Until the daemon's hello says whether the rest is zstd, a data
/// connection's writer puts out its hello alone: a ping or a credit queued
/// behind it cannot reach the daemon in the wrong framing.
#[tokio::test]
async fn a_data_writer_puts_out_nothing_past_its_hello_until_the_daemon_answers() -> Result<()> {
    let ping = encode(&Line::<DataMsg>::Ping { seq: 1 });
    let credit = encode(&Line::Msg(DataMsg::Credit { bytes: 512 }));
    for accepted in [false, true] {
        let (ours, theirs) = tokio::io::duplex(64 * 1024);
        let (cutover, cut) = oneshot::channel();
        let writer = spawn_writer(ours, Arc::new(Mutex::new(Excuse::none())), Some(cut));
        writer.urgent.send("hello".into())?;
        writer.urgent.send(ping.clone())?;
        writer.normal.send(credit.clone())?;
        let mut reader = BufReader::new(theirs);
        let mut hello = String::new();
        reader.read_line(&mut hello).await?;
        assert_eq!(hello, "hello\n");
        let mut next = [0u8; 1];
        assert!(
            tokio::time::timeout(Duration::from_millis(200), reader.read(&mut next))
                .await
                .is_err(),
            "nothing follows the hello before the daemon's"
        );
        cutover
            .send(accepted)
            .map_err(|_| anyhow!("the writer stopped waiting"))?;
        let buffered = reader.buffer().to_vec();
        let mut rest = ZstdReader::new(reader.into_inner(), buffered);
        if accepted {
            rest.start(Vec::new())?;
        }
        let mut rest = BufReader::new(rest).lines();
        for expected in [&ping, &credit] {
            let line = tokio::time::timeout(WAIT, rest.next_line()).await??;
            assert_eq!(line.as_ref(), Some(expected), "accepted: {accepted}");
        }
    }
    Ok(())
}
