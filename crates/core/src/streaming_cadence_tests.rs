use std::{
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

use anyhow::Result;
use parking_lot::Mutex;
use river_pilot_harness::{
    Event,
    item::{Content, Message, MessageTag, Role},
};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::{
    agent::STREAM_FRAME,
    app::{Core, Events, Install, NoopPlatform, State},
    config::Config,
    model::{Status, Workspace},
    store::Store,
    store_lock::Site,
};

#[derive(Default)]
struct Capture {
    events: Mutex<Vec<(String, Value, tokio::time::Instant)>>,
    notify: tokio::sync::Notify,
}

impl Events for Capture {
    fn emit(&self, name: &str, payload: Value) -> Result<()> {
        self.events
            .lock()
            .push((name.to_owned(), payload, tokio::time::Instant::now()));
        self.notify.notify_waiters();
        Ok(())
    }
}

impl Capture {
    async fn wait_for_item(&self, item_id: &str) {
        loop {
            let notified = self.notify.notified();
            if self.events.lock().iter().any(|(n, p, _)| {
                n == "river-pilot-event" && p["kind"] == "item" && p["item"]["id"] == item_id
            }) {
                return;
            }
            notified.await;
        }
    }
}

fn workspace(root: &Path) -> Workspace {
    Workspace {
        cwd: root.to_string_lossy().into_owned(),
        repository: None,
        branch: None,
        head: None,
        dirty: false,
        remote: None,
        observed_at: "2026-12-29T00:00:00Z".into(),
    }
}

fn make_core(root: &Path, capture: Arc<Capture>) -> Result<(Core, String)> {
    let mut store = Store::open(root)?;
    store.stop_wal_checkpointer();
    let tid = uuid::Uuid::new_v4().to_string();
    store.create(&tid, "Streaming cadence test", workspace(root))?;
    let state = Arc::new(State::new(
        Install {
            root: root.to_path_buf(),
            resource_dir: root.to_path_buf(),
            system_config_dir: root.to_path_buf(),
            version: "test".into(),
        },
        store,
        Config::default(),
        None,
    )?);
    Ok((Core::new(state, capture, Arc::new(NoopPlatform)), tid))
}

fn assistant_item(id: &str, text: &str) -> river_pilot_harness::Item {
    river_pilot_harness::Item::Message(Message {
        kind: MessageTag::Message,
        role: Role::Assistant,
        content: if text.is_empty() {
            Vec::new()
        } else {
            vec![Content::output_text(text)]
        },
        phase: None,
        native_step: None,
        id: Some(id.to_owned()),
    })
}

fn db_item(core: &Core, thread_id: &str, item_id: &str) -> Result<Option<Value>> {
    core.state.reader.lock().item(thread_id, item_id)
}

fn item_events(capture: &Capture, item_id: &str) -> Vec<Value> {
    capture
        .events
        .lock()
        .iter()
        .filter(|(n, p, _)| {
            n == "river-pilot-event" && p["kind"] == "item" && p["item"]["id"] == item_id
        })
        .map(|(_, p, _)| p["item"].clone())
        .collect()
}

fn first_emit_time(capture: &Capture, item_id: &str, text: &str) -> Option<tokio::time::Instant> {
    capture
        .events
        .lock()
        .iter()
        .find(|(n, p, _)| {
            n == "river-pilot-event"
                && p["kind"] == "item"
                && p["item"]["id"] == item_id
                && p["item"]["text"] == text
        })
        .map(|(_, _, at)| *at)
}

fn wal_len(root: &Path) -> u64 {
    std::fs::metadata(root.join("threads.sqlite-wal"))
        .map(|m| m.len())
        .unwrap_or(0)
}

#[cfg(target_os = "linux")]
fn proc_io_wchar() -> Option<u64> {
    let text = std::fs::read_to_string("/proc/self/io").ok()?;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("wchar:") {
            return rest.trim().parse().ok();
        }
    }
    None
}

#[cfg(not(target_os = "linux"))]
fn proc_io_wchar() -> Option<u64> {
    None
}

fn total_store_site(core: &Core) -> Site {
    let mut total = Site::default();
    for site in core.state.store.sites().values() {
        total.merge(site);
    }
    total
}

#[tokio::test(start_paused = true)]
async fn first_text_update_emits_immediately_and_subsequent_deltas_coalesce_at_100ms() -> Result<()>
{
    assert_eq!(STREAM_FRAME, Duration::from_millis(100));

    let root = tempfile::tempdir()?;
    let capture = Arc::new(Capture::default());
    let (core, tid) = make_core(root.path(), capture.clone())?;
    core.state.store.lock().event(&json!({
        "kind": "status", "threadId": tid, "status": "running", "turn": true
    }))?;
    let (tx, rx) = mpsc::channel(64);
    let fwd = tokio::spawn(crate::agent::forward(
        core.clone(),
        tid.clone(),
        1,
        0,
        100_000,
        80_000,
        rx,
    ));

    // 1. Empty, whitespace-only, and hosted-search citation-marker leading deltas must not
    //    consume first-update immediacy; the first real visible token must write and emit
    //    immediately with 0 ms virtual clock advance.
    let msg_id = "m-first";
    tx.send(Event::ItemAdded(assistant_item(msg_id, "")))
        .await?;
    for invisible in [
        "",
        " ",
        "\n\n",
        "\u{e200}cite\u{e202}turn0",
        "search0\u{e201}",
    ] {
        tx.send(Event::TextDelta {
            item_id: msg_id.into(),
            delta: invisible.into(),
        })
        .await?;
    }
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        db_item(&core, &tid, msg_id)?.unwrap()["text"],
        "",
        "whitespace-only and citation-marker deltas must not fire an immediate invisible update"
    );
    // Even if STREAM_FRAME elapses while only whitespace/markers arrived, the first visible
    // word afterward still publishes immediately at 0 ms.
    tokio::time::advance(STREAM_FRAME + Duration::from_millis(5)).await;
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    let before_first_visible = tokio::time::Instant::now();
    tx.send(Event::TextDelta {
        item_id: msg_id.into(),
        delta: "Hello".into(),
    })
    .await?;
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert_eq!(before_first_visible.elapsed(), Duration::ZERO);
    assert_eq!(
        db_item(&core, &tid, msg_id)?.unwrap()["text"]
            .as_str()
            .map(str::trim),
        Some("Hello"),
        "first visible text update of a reply must write immediately without waiting 100 ms"
    );
    assert_eq!(
        item_events(&capture, msg_id)
            .last()
            .and_then(|i| i["text"].as_str())
            .map(str::trim),
        Some("Hello"),
        "first visible text update of a reply must emit immediately without waiting 100 ms"
    );

    // 2. Subsequent deltas within STREAM_FRAME (100 ms) coalesce into one write/emit,
    //    pinned at the exact 99 ms / 100 ms boundary.
    let commits_after_first = total_store_site(&core).commits;
    let events_after_first = item_events(&capture, msg_id).len();
    tx.send(Event::TextDelta {
        item_id: msg_id.into(),
        delta: " world".into(),
    })
    .await?;
    for _ in 0..4 {
        tokio::task::yield_now().await;
    }
    for (delay_ms, chunk) in [(30, " from"), (69, " pilot")] {
        tokio::time::advance(Duration::from_millis(delay_ms)).await;
        tx.send(Event::TextDelta {
            item_id: msg_id.into(),
            delta: chunk.into(),
        })
        .await?;
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
    }
    assert_eq!(
        total_store_site(&core).commits,
        commits_after_first,
        "deltas through 99 ms must not trigger intermediate SQLite commits"
    );
    assert_eq!(
        item_events(&capture, msg_id).len(),
        events_after_first,
        "deltas through 99 ms must coalesce before STREAM_FRAME elapses"
    );

    // Crossing the exact 100 ms boundary (+1 ms) flushes all buffered deltas in one commit/emit.
    tokio::time::advance(Duration::from_millis(1)).await;
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        total_store_site(&core).commits,
        commits_after_first + 1,
        "one coalesced commit at exact 100 ms STREAM_FRAME boundary"
    );
    assert_eq!(
        db_item(&core, &tid, msg_id)?.unwrap()["text"]
            .as_str()
            .map(str::trim),
        Some("Hello world from pilot")
    );

    // 3. Genuine timer preemption + ItemAdded-less deltas: arm a 100 ms timer on `r-prior`,
    //    verify `r-prior` is genuinely buffered (no `ItemAdded` sent in between!), then send
    //    an ItemAdded-less first `TextDelta` for `reply2_id`: it must preempt `r-prior`'s
    //    armed 100 ms timer and publish BOTH at 0 ms advance.
    let reason_id = "r-prior";
    let reply2_id = "m-second";
    tx.send(Event::ReasoningDelta {
        item_id: reason_id.into(),
        delta: "thinking".into(),
    })
    .await?;
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        db_item(&core, &tid, reason_id)?.unwrap()["text"],
        "thinking"
    );
    // Second reasoning delta arms a 100 ms timer.
    tx.send(Event::ReasoningDelta {
        item_id: reason_id.into(),
        delta: " more".into(),
    })
    .await?;
    tokio::time::advance(Duration::from_millis(10)).await;
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        db_item(&core, &tid, reason_id)?.unwrap()["text"],
        "thinking",
        "r-prior's second delta must still be buffered behind its armed 100 ms timer"
    );
    // Fresh assistant reply arrives with NO preceding `ItemAdded` and produces its first
    // visible token: must preempt the remaining 90 ms timer and publish immediately!
    let before_preempt = tokio::time::Instant::now();
    tx.send(Event::TextDelta {
        item_id: reply2_id.into(),
        delta: "Answer".into(),
    })
    .await?;
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert_eq!(before_preempt.elapsed(), Duration::ZERO);
    assert_eq!(
        db_item(&core, &tid, reply2_id)?.unwrap()["text"],
        "Answer",
        "first text of a new reply must preempt an armed 100 ms timer and publish at once"
    );
    assert_eq!(
        db_item(&core, &tid, reason_id)?.unwrap()["text"],
        "thinking more",
        "preempted flush publishes prior buffered reasoning delta alongside the new reply"
    );

    // 4. After Retry { discard: true }, the retried attempt's first text also publishes at once.
    tx.send(Event::Retry {
        retry: None,
        discard: true,
    })
    .await?;
    tx.send(Event::ItemAdded(assistant_item(reply2_id, "")))
        .await?;
    tx.send(Event::TextDelta {
        item_id: reply2_id.into(),
        delta: "Retried".into(),
    })
    .await?;
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert_eq!(
        db_item(&core, &tid, reply2_id)?.unwrap()["text"],
        "Retried",
        "first text after a discarded retry must publish immediately"
    );

    // 5. Event::Persist (without ItemDone) and cached-session reuse across turns (`Status::Stopped`
    //    -> Turn 2 reusing the same item_id like `"chatcmpl:message"`) clear both `live.text` and
    //    `live.published_text` so the reused ID neither concatenates stale text nor waits 100 ms.
    let reused_id = "chatcmpl:message";
    tx.send(Event::ItemAdded(assistant_item(reused_id, "")))
        .await?;
    tx.send(Event::TextDelta {
        item_id: reused_id.into(),
        delta: "turn1-part".into(),
    })
    .await?;
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    let (receipt_tx, receipt_rx) = tokio::sync::oneshot::channel();
    tx.send(Event::Persist {
        item: assistant_item(reused_id, "turn1-part"),
        replace_tool_output: false,
        receipt: receipt_tx,
    })
    .await?;
    receipt_rx.await??;
    // Same-turn reuse after Event::Persist (without ItemDone): first token emits immediately.
    let before_persist_reuse = tokio::time::Instant::now();
    tx.send(Event::TextDelta {
        item_id: reused_id.into(),
        delta: "after-persist".into(),
    })
    .await?;
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert_eq!(before_persist_reuse.elapsed(), Duration::ZERO);
    assert_eq!(
        db_item(&core, &tid, reused_id)?.unwrap()["text"],
        "after-persist"
    );

    // End Turn 1 via Status::Stopped (cached session stays open!), then wait past Turn 1's
    // async `observe_head` using a distinct barrier ID (`turn2-barrier`) via `Capture::notify`
    // (no fixed sleep), and send an `ItemAdded`-less `TextDelta` on `reused_id` so
    // `Status::Stopped`'s own `live.text.clear(); live.published_text.clear();` is exercised.
    tx.send(Event::Status(river_pilot_harness::Status::Stopped))
        .await?;
    tx.send(Event::ItemAdded(assistant_item("turn2-barrier", "")))
        .await?;
    capture.wait_for_item("turn2-barrier").await;
    let before_turn2 = tokio::time::Instant::now();
    tx.send(Event::TextDelta {
        item_id: reused_id.into(),
        delta: "turn2-fresh".into(),
    })
    .await?;
    for _ in 0..8 {
        tokio::task::yield_now().await;
    }
    assert_eq!(before_turn2.elapsed(), Duration::ZERO);
    assert_eq!(
        db_item(&core, &tid, reused_id)?.unwrap()["text"],
        "turn2-fresh",
        "reused cached session must not concatenate Turn 1's text or wait 100 ms on Turn 2"
    );

    drop(tx);
    fwd.await?;
    Ok(())
}

#[tokio::test(start_paused = true)]
async fn final_text_is_never_held_back_on_finish_fail_stop_error_or_disconnect() -> Result<()> {
    enum Ending {
        Finish,
        Fail,
        Stop,
        Error,
        Disconnect,
    }

    for (idx, ending) in [
        Ending::Finish,
        Ending::Fail,
        Ending::Stop,
        Ending::Error,
        Ending::Disconnect,
    ]
    .into_iter()
    .enumerate()
    {
        let root = tempfile::tempdir()?;
        let capture = Arc::new(Capture::default());
        let (core, tid) = make_core(root.path(), capture.clone())?;
        core.state.store.lock().event(&json!({
            "kind": "status", "threadId": tid, "status": "running", "turn": true
        }))?;
        let (tx, rx) = mpsc::channel(32);
        let fwd = tokio::spawn(crate::agent::forward(
            core.clone(),
            tid.clone(),
            (idx + 1) as u64,
            0,
            100_000,
            80_000,
            rx,
        ));

        let msg_id = format!("m-end-{idx}");
        tx.send(Event::ItemAdded(assistant_item(&msg_id, "")))
            .await?;
        // First delta goes out immediately; second delta sits buffered inside the 100 ms window.
        tx.send(Event::TextDelta {
            item_id: msg_id.clone(),
            delta: "first ".into(),
        })
        .await?;
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        assert_eq!(db_item(&core, &tid, &msg_id)?.unwrap()["text"], "first ");

        let buffered_at = tokio::time::Instant::now();
        tokio::time::advance(Duration::from_millis(10)).await;
        tx.send(Event::TextDelta {
            item_id: msg_id.clone(),
            delta: "and final tail".into(),
        })
        .await?;
        for _ in 0..4 {
            tokio::task::yield_now().await;
        }
        // Confirm tail is indeed buffered (not yet persisted at t = 10 ms < 100 ms).
        assert_eq!(db_item(&core, &tid, &msg_id)?.unwrap()["text"], "first ");

        let expected = "first and final tail";
        match ending {
            Ending::Finish => {
                tx.send(Event::ItemDone(assistant_item(&msg_id, expected)))
                    .await?;
                tx.send(Event::Status(river_pilot_harness::Status::Idle))
                    .await?;
                drop(tx);
                fwd.await?;
                assert_eq!(core.state.reader.lock().thread(&tid)?.status, Status::Idle);
            }
            Ending::Fail => {
                tx.send(Event::Status(river_pilot_harness::Status::Failed))
                    .await?;
                drop(tx);
                fwd.await?;
                assert_eq!(
                    core.state.reader.lock().thread(&tid)?.status,
                    Status::Failed
                );
            }
            Ending::Stop => {
                tx.send(Event::Status(river_pilot_harness::Status::Stopped))
                    .await?;
                drop(tx);
                fwd.await?;
                assert_eq!(core.state.reader.lock().thread(&tid)?.status, Status::Idle);
            }
            Ending::Error => {
                tx.send(Event::Error("gateway broke".into())).await?;
                for _ in 0..8 {
                    tokio::task::yield_now().await;
                }
                assert!(
                    buffered_at.elapsed() < STREAM_FRAME,
                    "Event::Error must flush buffered text before STREAM_FRAME elapses"
                );
                assert_eq!(
                    db_item(&core, &tid, &msg_id)?.unwrap()["text"],
                    expected,
                    "Event::Error must flush buffered text before emitting the error item"
                );
                tx.send(Event::Status(river_pilot_harness::Status::Failed))
                    .await?;
                drop(tx);
                fwd.await?;
                assert_eq!(
                    core.state.reader.lock().thread(&tid)?.status,
                    Status::Failed
                );
            }
            Ending::Disconnect => {
                drop(tx);
                fwd.await?;
                assert_eq!(
                    core.state.reader.lock().thread(&tid)?.status,
                    Status::Disconnected
                );
            }
        }

        // Assert the exact virtual timestamp when final text was written & emitted stayed
        // strictly below STREAM_FRAME (no 100 ms timer fired — even if post-status async
        // hooks like `observe_head` later advance the paused clock!).
        let emitted_at = first_emit_time(&capture, &msg_id, expected)
            .expect("final text must be emitted immediately without waiting 100 ms");
        assert!(
            emitted_at.duration_since(buffered_at) < STREAM_FRAME,
            "terminal ending must flush before STREAM_FRAME elapses (elapsed {:?})",
            emitted_at.duration_since(buffered_at)
        );
        let stored = db_item(&core, &tid, &msg_id)?.expect("persisted final item");
        assert_eq!(stored["state"], "complete");
        assert_eq!(stored["text"], expected);
    }
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "measurement harness for Issue #21 before/after numbers"]
async fn benchmark_streaming_single_and_15_threads() -> Result<()> {
    // --- Workload A: Single long streaming reply (180 deltas * 33 ms ~= 6 s, 36 KiB) ---
    {
        let root = tempfile::tempdir()?;
        let capture = Arc::new(Capture::default());
        let (core, thread_id) = make_core(root.path(), capture.clone())?;
        core.state.store.lock().event(&json!({
            "kind": "status",
            "threadId": thread_id,
            "status": "running",
            "turn": true
        }))?;
        core.state.store.reset();
        let wal_before = wal_len(root.path());
        let wchar_before = proc_io_wchar();
        let started = Instant::now();

        let (tx, rx) = mpsc::channel(256);
        let forward = tokio::spawn(crate::agent::forward(
            core.clone(),
            thread_id.clone(),
            1,
            0,
            100_000,
            80_000,
            rx,
        ));
        let msg_id = "bench-single";
        tx.send(Event::ItemAdded(assistant_item(msg_id, "")))
            .await?;
        let chunk = "a".repeat(200);
        let mut full = String::new();
        for _ in 0..180 {
            full.push_str(&chunk);
            tx.send(Event::TextDelta {
                item_id: msg_id.to_owned(),
                delta: chunk.clone(),
            })
            .await?;
            tokio::time::sleep(Duration::from_millis(33)).await;
        }
        tx.send(Event::ItemDone(assistant_item(msg_id, &full)))
            .await?;
        tx.send(Event::Status(river_pilot_harness::Status::Idle))
            .await?;
        drop(tx);
        forward.await?;

        let elapsed = started.elapsed().as_secs_f64();
        let stats = total_store_site(&core);
        let wal_growth = wal_len(root.path()).saturating_sub(wal_before);
        let wchar_delta = wchar_before
            .zip(proc_io_wchar())
            .map(|(a, b)| b.saturating_sub(a));
        let live_frames = capture
            .events
            .lock()
            .iter()
            .filter(|(n, p, _)| n == "river-pilot-event" && p["kind"] == "item")
            .count();
        println!(
            "BENCH_SINGLE elapsed_s={elapsed:.2} final_bytes={} live_frames={live_frames} locks={} commits={} writes_per_s={:.2} hold_total_ms={:.2} wait_total_ms={:.2} wait_max_ms={:.2} wal_bytes={wal_growth} wchar_bytes={:?}",
            full.len(),
            stats.count,
            stats.commits,
            stats.commits as f64 / elapsed,
            stats.hold.total.as_secs_f64() * 1e3,
            stats.wait.total.as_secs_f64() * 1e3,
            stats.wait.max.as_secs_f64() * 1e3,
            wchar_delta,
        );
    }

    // --- Workload B: 15 concurrent streaming threads (150 deltas * 33 ms ~= 5 s, 30 KiB each) ---
    {
        let root = tempfile::tempdir()?;
        let capture = Arc::new(Capture::default());
        let (core, first_id) = make_core(root.path(), capture.clone())?;
        let mut threads = vec![first_id];
        for i in 1..15 {
            let id = uuid::Uuid::new_v4().to_string();
            core.state
                .store
                .lock()
                .create(&id, &format!("Worker {i}"), workspace(root.path()))?;
            threads.push(id);
        }
        for id in &threads {
            core.state.store.lock().event(&json!({
                "kind": "status",
                "threadId": id,
                "status": "running",
                "turn": true
            }))?;
        }
        core.state.store.reset();
        let wal_before = wal_len(root.path());
        let wchar_before = proc_io_wchar();
        let started = Instant::now();

        let mut joins = Vec::new();
        for (idx, thread_id) in threads.into_iter().enumerate() {
            let core = core.clone();
            joins.push(tokio::spawn(async move {
                let (tx, rx) = mpsc::channel(256);
                let forward = tokio::spawn(crate::agent::forward(
                    core,
                    thread_id,
                    (idx + 1) as u64,
                    0,
                    100_000,
                    80_000,
                    rx,
                ));
                let msg_id = format!("bench-multi-{idx}");
                tx.send(Event::ItemAdded(assistant_item(&msg_id, "")))
                    .await
                    .unwrap();
                let chunk = "b".repeat(200);
                let mut full = String::new();
                for _ in 0..150 {
                    full.push_str(&chunk);
                    tx.send(Event::TextDelta {
                        item_id: msg_id.clone(),
                        delta: chunk.clone(),
                    })
                    .await
                    .unwrap();
                    tokio::time::sleep(Duration::from_millis(33)).await;
                }
                tx.send(Event::ItemDone(assistant_item(&msg_id, &full)))
                    .await
                    .unwrap();
                tx.send(Event::Status(river_pilot_harness::Status::Idle))
                    .await
                    .unwrap();
                drop(tx);
                forward.await.unwrap();
            }));
        }
        for j in joins {
            j.await?;
        }

        let elapsed = started.elapsed().as_secs_f64();
        let stats = total_store_site(&core);
        let wal_growth = wal_len(root.path()).saturating_sub(wal_before);
        let wchar_delta = wchar_before
            .zip(proc_io_wchar())
            .map(|(a, b)| b.saturating_sub(a));
        let live_frames = capture
            .events
            .lock()
            .iter()
            .filter(|(n, p, _)| n == "river-pilot-event" && p["kind"] == "item")
            .count();
        println!(
            "BENCH_15_THREADS elapsed_s={elapsed:.2} live_frames={live_frames} locks={} commits={} writes_per_s={:.2} hold_total_ms={:.2} wait_total_ms={:.2} wait_max_ms={:.2} wal_bytes={wal_growth} wchar_bytes={:?}",
            stats.count,
            stats.commits,
            stats.commits as f64 / elapsed,
            stats.hold.total.as_secs_f64() * 1e3,
            stats.wait.total.as_secs_f64() * 1e3,
            stats.wait.max.as_secs_f64() * 1e3,
            wchar_delta,
        );
    }
    Ok(())
}
