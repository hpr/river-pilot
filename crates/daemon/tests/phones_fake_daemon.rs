#![cfg(unix)]
//! The phone commands say only what the daemon confirmed. `river-pilot-daemon
//! pair` cancels its code however Ctrl-C finds it, and says when the daemon
//! did not confirm the cancellation; `phones enable` and `phones disable`
//! fail when the daemon does not confirm the listener within their
//! deadline, even when it holds its answer, but wait for one that says it is
//! still applying the change. A fake control socket answers, or holds, each
//! call the commands make.
#![allow(
    clippy::disallowed_methods,
    reason = "tests start the programs they test directly"
)]

use std::{
    io::{BufRead, BufReader, Write},
    os::unix::net::{UnixListener, UnixStream},
    process::{Child, Command, Stdio},
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use river_pilot_daemon::Dirs;
use serde_json::{Value, json};

mod common;

const WAIT: Duration = Duration::from_secs(30);

/// The next call on the fake control socket, and the connection to answer
/// it on.
fn next_call(listener: &UnixListener) -> Result<(Value, UnixStream)> {
    let (stream, _) = listener.accept()?;
    stream.set_read_timeout(Some(WAIT))?;
    let mut line = String::new();
    BufReader::new(stream.try_clone()?).read_line(&mut line)?;
    Ok((serde_json::from_str(&line)?, stream))
}

fn answer(mut stream: UnixStream, ok: Value) -> Result<()> {
    stream.write_all(format!("{}\n", json!({"id": 1, "ok": ok})).as_bytes())?;
    Ok(())
}

/// Answers one status call on `stream`, accepted from a nonblocking
/// listener, with `now`: unless the command at the
/// other end had already hung up. At its deadline the command abandons the
/// call it has in flight and exits, as a real daemon sees a client hang up:
/// before this end sets the connection up (macOS then refuses socket
/// options on it, EINVAL), before it asks, or before the answer.
fn answer_status(mut stream: UnixStream, now: &Value) -> Result<()> {
    use std::io::ErrorKind;
    let gone = |error: &std::io::Error| {
        matches!(
            error.kind(),
            ErrorKind::BrokenPipe | ErrorKind::ConnectionReset | ErrorKind::NotConnected
        )
    };
    match stream
        .set_nonblocking(false)
        .and_then(|()| stream.set_read_timeout(Some(WAIT)))
    {
        Err(error) if gone(&error) || error.kind() == ErrorKind::InvalidInput => return Ok(()),
        set => set?,
    }
    let mut line = String::new();
    match BufReader::new(stream.try_clone()?).read_line(&mut line) {
        Ok(0) => return Ok(()),
        Err(error) if gone(&error) => return Ok(()),
        read => {
            read?;
        }
    }
    let call: Value = serde_json::from_str(&line)?;
    ensure!(call["method"] == "phones", "{call}");
    let reply = format!("{}\n", json!({"id": 1, "ok": now}));
    match stream.write_all(reply.as_bytes()) {
        Err(error) if gone(&error) => Ok(()),
        written => written.map_err(Into::into),
    }
}

/// Answers every status call with what `now` says so long after the first,
/// until the command exits, which it must within `limit` seconds.
fn answer_until_exit(
    listener: &UnixListener,
    mut child: Child,
    limit: u64,
    now: impl Fn(Duration) -> Value,
) -> Result<Child> {
    listener.set_nonblocking(true)?;
    let started = std::time::Instant::now();
    let mut first = None;
    while child.try_wait()?.is_none() {
        ensure!(
            started.elapsed() < Duration::from_secs(limit),
            "the command never gave up"
        );
        match listener.accept() {
            Ok((stream, _)) => {
                let first = first.get_or_insert_with(std::time::Instant::now);
                answer_status(stream, &now(first.elapsed()))?;
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(5));
            }
            Err(error) => return Err(error.into()),
        }
    }
    // A connection it opened as it gave up is not the next command's.
    while listener.accept().is_ok() {}
    listener.set_nonblocking(false)?;
    Ok(child)
}

/// A status as of a change that the daemon is still applying, or has applied.
fn changing(applied: bool) -> Value {
    let mut now = status("listening");
    now["endpointRevision"] = json!(if applied { 2 } else { 1 });
    now["wantedRevision"] = json!(2);
    now
}

fn offer() -> Value {
    json!({
        "offer": "offer-1",
        "link": "river-pilot://pair?v=2&node=e&addr=127.0.0.1%3A7842&code=c&host=h&name=n",
        "text": "QR",
        "expiresAt": 4_102_444_800_000u64,
    })
}

/// `pair --json`: its waits and Ctrl-C are those of the y/N prompt, which
/// needs a terminal.
fn pair() -> Result<Child> {
    command(&["pair", "--json"])
}

fn command(args: &[&str]) -> Result<Child> {
    Ok(Command::new(env!("CARGO_BIN_EXE_river-pilot-daemon"))
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?)
}

fn interrupt(child: &Child) -> Result<()> {
    let pid = rustix::process::Pid::from_raw(i32::try_from(child.id())?).context("a pid")?;
    rustix::process::kill_process(pid, rustix::process::Signal::INT)?;
    Ok(())
}

/// What the command printed to stderr; it must exit soon, and fail.
fn finished(child: Child) -> Result<String> {
    finished_within(child, Duration::from_secs(10))
}

fn finished_within(mut child: Child, within: Duration) -> Result<String> {
    let deadline = std::time::Instant::now() + within;
    while child.try_wait()?.is_none() {
        ensure!(
            std::time::Instant::now() < deadline,
            "the command kept running past its deadline"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
    let output = child.wait_with_output()?;
    ensure!(!output.status.success(), "pair succeeded after Ctrl-C");
    Ok(String::from_utf8(output.stderr)?)
}

/// A status as the daemon reports it: phones allowed and the endpoint up
/// for `listening`, both paths up for it too.
fn status(state: &str) -> Value {
    let up = state == "listening";
    json!({
        "connections": {"phones": up, "relays": "none", "listen": ["127.0.0.1"], "port": 7842},
        "endpoint": if up {
            json!({"state": "ready", "id": "e", "port": 7842, "addrs": [], "missing": []})
        } else {
            json!({"state": "off"})
        },
        "listener": {"state": state, "address": "127.0.0.1", "port": 8722, "bound": ["127.0.0.1"], "private": true},
        "phones": [],
    })
}

#[test]
fn the_commands_say_only_what_the_daemon_confirmed() -> Result<()> {
    let home = tempfile::Builder::new().tempdir_in("/tmp")?;
    let runtime = home.path().join("run");
    fs_err::create_dir_all(&runtime)?;
    // SAFETY: this is the only test in this binary and nothing has read the
    // environment yet; the commands it starts reach only this home.
    unsafe {
        common::seal(home.path());
        std::env::set_var("HOME", home.path());
        std::env::set_var("RIVER_PILOT_CONFIG_DIR", home.path().join("config"));
        std::env::set_var("RIVER_PILOT_DATA_DIR", home.path().join("data"));
        std::env::set_var("XDG_STATE_HOME", home.path().join("state"));
        std::env::set_var("XDG_RUNTIME_DIR", &runtime);
    }
    let dirs = Dirs::from_env()?;
    common::assert_isolated(&dirs, home.path());
    let listener = UnixListener::bind(&dirs.socket)?;

    // Ctrl-C while the daemon is still making the code: the code it then
    // makes is cancelled.
    let child = pair()?;
    let (call, creating) = next_call(&listener)?;
    ensure!(call["method"] == "phone_pair", "{call}");
    interrupt(&child)?;
    answer(creating, offer())?;
    let (call, cancelling) = next_call(&listener)?;
    ensure!(
        call["method"] == "phone_pair_cancel" && call["params"]["offer"] == "offer-1",
        "the code made under Ctrl-C is cancelled, not {call}"
    );
    answer(cancelling, json!({}))?;
    let error = finished(child)?;
    ensure!(error.contains("Cancelled"), "{error}");

    // Ctrl-C while a call that asks after the code hangs.
    let child = pair()?;
    let (call, creating) = next_call(&listener)?;
    ensure!(call["method"] == "phone_pair", "{call}");
    answer(creating, offer())?;
    let (call, _held) = next_call(&listener)?;
    ensure!(call["method"] == "phone_pair_state", "{call}");
    interrupt(&child)?;
    let (call, cancelling) = next_call(&listener)?;
    ensure!(
        call["method"] == "phone_pair_cancel" && call["params"]["offer"] == "offer-1",
        "a hung call does not keep the code open: {call}"
    );
    answer(cancelling, json!({}))?;
    let error = finished(child)?;
    ensure!(error.contains("Cancelled"), "{error}");

    // The daemon going away mid-wait: the command fails, and still tries to
    // cancel the code.
    let child = pair()?;
    let (_, creating) = next_call(&listener)?;
    answer(creating, offer())?;
    let (call, held) = next_call(&listener)?;
    ensure!(call["method"] == "phone_pair_state", "{call}");
    drop(held);
    let (call, cancelling) = next_call(&listener)?;
    ensure!(call["method"] == "phone_pair_cancel", "{call}");
    answer(cancelling, json!({}))?;
    let error = finished(child)?;
    ensure!(error.contains("phone_pair_state"), "{error}");

    // A cancellation the daemon never answers: the code is not called closed.
    let child = pair()?;
    let (_, creating) = next_call(&listener)?;
    answer(creating, offer())?;
    let (call, _held) = next_call(&listener)?;
    ensure!(call["method"] == "phone_pair_state", "{call}");
    interrupt(&child)?;
    let (call, cancelling) = next_call(&listener)?;
    ensure!(call["method"] == "phone_pair_cancel", "{call}");
    drop(cancelling);
    let error = finished(child)?;
    ensure!(
        error.contains("did not confirm") && !error.contains("no longer works"),
        "an unconfirmed cancellation is not reported as done: {error}"
    );

    // `disable` with a listener that never stops: it fails at its deadline.
    // It first reads whether the move to connections.toml has run: it has.
    let child = command(&["phones", "disable"])?;
    let (call, reading) = next_call(&listener)?;
    ensure!(call["method"] == "phones", "{call}");
    answer(reading, status("listening"))?;
    let (call, saving) = next_call(&listener)?;
    ensure!(
        call["request"] == "act" && call["action"]["patch"]["connections"]["phones"] == false,
        "{call}"
    );
    answer(saving, json!({}))?;
    // Every status it asks for says the listener is up, until it exits.
    let child = answer_until_exit(&listener, child, 20, |_| status("listening"))?;
    let error = finished(child)?;
    ensure!(
        error.contains("did not confirm") && error.contains("may still connect"),
        "disable with a listener still up fails: {error}"
    );

    // The same from a daemon that was still at it for a moment: no longer.
    let child = command(&["phones", "disable"])?;
    let (_, reading) = next_call(&listener)?;
    answer(reading, status("listening"))?;
    let (_, saving) = next_call(&listener)?;
    answer(saving, json!({}))?;
    let applied = |after| changing(after > Duration::from_secs(1));
    let error = finished(answer_until_exit(&listener, child, 20, applied)?)?;
    ensure!(error.contains("may still connect"), "{error}");

    // `enable` whose daemon says that it is still at the change, and then holds
    // its answer: the deadline still holds.
    let child = command(&["phones", "enable", "--relays", "none"])?;
    let (call, saving) = next_call(&listener)?;
    ensure!(call["request"] == "act", "{call}");
    answer(saving, json!({}))?;
    let (call, reading) = next_call(&listener)?;
    ensure!(call["method"] == "phones", "{call}");
    answer(reading, changing(false))?;
    let (_, _held) = next_call(&listener)?;
    let started = std::time::Instant::now();
    let error = finished_within(child, Duration::from_secs(15))?;
    ensure!(
        started.elapsed() < Duration::from_secs(12),
        "a held answer stretched the deadline to {:?}",
        started.elapsed()
    );
    ensure!(
        error.contains("did not confirm") && error.contains("can connect"),
        "enable without a confirmed endpoint fails: {error}"
    );

    // `enable` whose matching status arrives a byte at a time, finishing
    // only after the deadline: it is not taken.
    let child = command(&["phones", "enable", "--relays", "none"])?;
    let (call, saving) = next_call(&listener)?;
    ensure!(call["request"] == "act", "{call}");
    answer(saving, json!({}))?;
    let (call, mut trickling) = next_call(&listener)?;
    ensure!(call["method"] == "phones", "{call}");
    let started = std::time::Instant::now();
    let reply = format!("{}\n", json!({"id": 1, "ok": status("listening")}));
    let writer = std::thread::spawn(move || {
        // About 25 seconds for the whole answer, one byte every 100 ms.
        for byte in reply.as_bytes() {
            if trickling.write_all(&[*byte]).is_err() {
                return;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    });
    let error = finished_within(child, Duration::from_secs(15))?;
    ensure!(
        started.elapsed() < Duration::from_secs(12),
        "a dribbled answer stretched the deadline to {:?}",
        started.elapsed()
    );
    ensure!(
        error.contains("did not confirm") && error.contains("can connect"),
        "a status that came after the deadline is not taken: {error}"
    );
    drop(writer);

    // `enable` whose daemon says past that deadline that it is still at the
    // change, as while phones hear of it: it waits, and confirms it.
    let child = command(&["phones", "enable", "--relays", "none"])?;
    let (call, saving) = next_call(&listener)?;
    ensure!(call["request"] == "act", "{call}");
    answer(saving, json!({}))?;
    let applied = |after| changing(after > Duration::from_secs(11));
    let child = answer_until_exit(&listener, child, 40, applied)?;
    let output = child.wait_with_output()?;
    ensure!(
        output.status.success(),
        "a change that took longer fails: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(())
}
