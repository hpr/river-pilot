#![allow(
    clippy::disallowed_methods,
    reason = "integration tests launch worker binaries directly"
)]

use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use river_pilot_harness::{
    Effect, Spec,
    code_mode::{
        CallResolution, CellHost, CellRequest, ExecStepState, HaltReason, Limits, MAX_FRAME_BYTES,
        PROTOCOL_VERSION, SkillCatalogEntry, ToolCatalogEntry, build_tool_catalog,
        derived_nested_call_id, run_cell, set_worker_program,
    },
    policy::Class,
    tools::Outcome,
};
use serde_json::{Value, json};
use tokio::sync::{Mutex, Notify};

fn ensure_worker() {
    set_worker_program(PathBuf::from(env!(
        "CARGO_BIN_EXE_river-pilot-code-mode-worker"
    )));
}

fn sample_catalog() -> Vec<ToolCatalogEntry> {
    build_tool_catalog(&[
        Spec {
            name: "echo".into(),
            description: "Echo a JSON value.".into(),
            parameters: json!({
                "type": "object",
                "properties": { "value": { "type": "string" } },
                "required": ["value"]
            }),
            class: Class::Read,
        },
        Spec {
            name: "slow".into(),
            description: "Sleep then return.".into(),
            parameters: json!({
                "type": "object",
                "properties": { "ms": { "type": "integer" }, "tag": { "type": "string" } }
            }),
            class: Class::Read,
        },
        Spec {
            name: "bash".into(),
            description: "Run shell command.".into(),
            parameters: json!({
                "type": "object",
                "properties": { "command": { "type": "string" } },
                "required": ["command"]
            }),
            class: Class::Shell,
        },
        Spec {
            name: "fail_tool".into(),
            description: "Always fails with ordinary tool error.".into(),
            parameters: json!({ "type": "object", "properties": {} }),
            class: Class::Read,
        },
        Spec {
            name: "huge".into(),
            description: "Returns a payload larger than MAX_FRAME_BYTES.".into(),
            parameters: json!({ "type": "object", "properties": {} }),
            class: Class::Read,
        },
        Spec {
            name: "deny_approval".into(),
            description: "Triggers denied approval halt.".into(),
            parameters: json!({ "type": "object", "properties": {} }),
            class: Class::External,
        },
        Spec {
            name: "merge_pr".into(),
            description: "Side-effecting merge.".into(),
            parameters: json!({ "type": "object", "properties": {} }),
            class: Class::External,
        },
    ])
}

struct TestHost {
    merge_called: Arc<AtomicBool>,
    killed_ids: Arc<Mutex<Vec<String>>>,
    seen_nested_ids: Arc<Mutex<Vec<String>>>,
    slow_started: Arc<Notify>,
    in_flight: Arc<AtomicUsize>,
    max_concurrent: Arc<AtomicUsize>,
}

impl TestHost {
    fn new() -> Self {
        Self {
            merge_called: Arc::new(AtomicBool::new(false)),
            killed_ids: Arc::new(Mutex::new(Vec::new())),
            seen_nested_ids: Arc::new(Mutex::new(Vec::new())),
            slow_started: Arc::new(Notify::new()),
            in_flight: Arc::new(AtomicUsize::new(0)),
            max_concurrent: Arc::new(AtomicUsize::new(0)),
        }
    }
}

impl CellHost for TestHost {
    fn call<'a>(
        &'a self,
        nested_call_id: String,
        name: String,
        arguments: Value,
        on_waiting_approval: Box<dyn FnOnce() + Send + 'static>,
    ) -> river_pilot_harness::code_mode::client::BoxFuture<'a, CallResolution> {
        Box::pin(async move {
            self.seen_nested_ids.lock().await.push(nested_call_id);
            match name.as_str() {
                "echo" => CallResolution::Completed(Outcome {
                    output: json!({ "echoed": arguments["value"] }).to_string(),
                    ..Outcome::default()
                }),
                "slow" => {
                    let cur = self.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                    self.max_concurrent.fetch_max(cur, Ordering::SeqCst);
                    self.slow_started.notify_waiters();
                    let ms = arguments["ms"].as_u64().unwrap_or(50);
                    tokio::time::sleep(Duration::from_millis(ms)).await;
                    self.in_flight.fetch_sub(1, Ordering::SeqCst);
                    CallResolution::Completed(Outcome {
                        output: json!({ "tag": arguments["tag"] }).to_string(),
                        ..Outcome::default()
                    })
                }
                "bash" => {
                    let cmd = arguments["command"].as_str().unwrap_or("");
                    let code = if cmd.contains("exit 1") { 1 } else { 0 };
                    CallResolution::Completed(Outcome {
                        output: format!("ran: {cmd}"),
                        is_error: code != 0,
                        effects: vec![Effect::Command {
                            text: cmd.to_owned(),
                            exit_code: Some(code),
                        }],
                        ..Outcome::default()
                    })
                }
                "fail_tool" => CallResolution::Completed(Outcome {
                    output: "ordinary failure".to_owned(),
                    is_error: true,
                    ..Outcome::default()
                }),
                "huge" => {
                    // 25 MiB of quotes guarantees encoded JSON exceeds MAX_FRAME_BYTES (24 MiB).
                    let big = "\"".repeat(MAX_FRAME_BYTES / 2 + 1024);
                    CallResolution::Completed(Outcome {
                        output: big,
                        ..Outcome::default()
                    })
                }
                "deny_approval" => {
                    on_waiting_approval();
                    CallResolution::Halted(HaltReason::ApprovalDenied {
                        tool: "deny_approval".to_owned(),
                    })
                }
                "merge_pr" => {
                    self.merge_called.store(true, Ordering::SeqCst);
                    CallResolution::Completed(Outcome {
                        output: "{\"merged\":true}".to_owned(),
                        ..Outcome::default()
                    })
                }
                other => CallResolution::Completed(Outcome {
                    output: format!("unexpected tool {other}"),
                    is_error: true,
                    ..Outcome::default()
                }),
            }
        })
    }

    fn kill_and_settle<'a>(
        &'a self,
        nested_call_id: String,
    ) -> river_pilot_harness::code_mode::client::BoxFuture<'a, ()> {
        Box::pin(async move {
            self.killed_ids.lock().await.push(nested_call_id);
        })
    }
}

fn base_request(source: &str) -> CellRequest {
    CellRequest {
        cell_call_id: "call_test".to_owned(),
        source: source.to_owned(),
        catalog: sample_catalog(),
        skills: vec![SkillCatalogEntry {
            name: "plan".into(),
            scope: "builtin".into(),
            description: "Write a plan.".into(),
            path: "river-pilot://skills/plan".into(),
        }],
        limits: Limits::default(),
        cancel: Arc::new(Notify::new()),
        progress: None,
        protocol_version_override: None,
        task_tracker: None,
    }
}

#[tokio::test]
async fn promise_all_concurrency_console_log_and_line_tracking() {
    ensure_worker();
    let host = Arc::new(TestHost::new());
    let src = r#"const [a, b] = await Promise.all([
  tools.slow({ ms: 80, tag: "first" }),
  tools.slow({ ms: 80, tag: "second" }),
]);
console.log("done", a.tag, b.tag);
text({ a, b });"#;
    let outcome = run_cell(base_request(src), host.clone()).await.unwrap();
    assert!(
        outcome.error.is_none(),
        "unexpected error: {:?}",
        outcome.error
    );
    assert!(outcome.halted.is_none());
    assert!(host.max_concurrent.load(Ordering::SeqCst) >= 2);
    assert_eq!(outcome.text_blocks[0], "done first second");
    assert!(outcome.text_blocks[1].contains("\"first\""));
    assert_eq!(outcome.trace.len(), 2);
    assert_eq!(outcome.trace[0].line, Some(2));
    assert_eq!(outcome.trace[1].line, Some(3));
    assert!(outcome.trace.iter().all(|e| e.state == ExecStepState::Done));

    let ids = host.seen_nested_ids.lock().await;
    assert_eq!(ids.as_slice(), &["call_test-1", "call_test-2"]);
}

#[tokio::test]
async fn bash_nonzero_exit_resolves_without_throwing() {
    ensure_worker();
    let host = Arc::new(TestHost::new());
    let src = r#"
const r = await tools.bash({ command: "rg nope; exit 1" });
text(r);
"#;
    let outcome = run_cell(base_request(src), host).await.unwrap();
    assert!(
        outcome.error.is_none(),
        "unexpected error: {:?}",
        outcome.error
    );
    let parsed: Value = serde_json::from_str(&outcome.text_blocks[0]).unwrap();
    assert_eq!(parsed["exit_code"], 1);
    assert!(parsed["output"].as_str().unwrap().contains("rg nope"));
}

#[tokio::test]
async fn tool_error_is_catchable_and_all_tools_skills_are_frozen() {
    ensure_worker();
    let host = Arc::new(TestHost::new());
    let src = r#"
let caught = false;
try {
  await tools.fail_tool({});
} catch (err) {
  caught = err instanceof ToolError && err.message.includes("ordinary failure");
}
let frozen = false;
try {
  ALL_TOOLS.push({ name: "evil" });
} catch {
  frozen = true;
}
text({ caught, frozen, skills: ALL_SKILLS.map(s => s.name) });
"#;
    let outcome = run_cell(base_request(src), host).await.unwrap();
    assert!(
        outcome.error.is_none(),
        "unexpected error: {:?}",
        outcome.error
    );
    let parsed: Value = serde_json::from_str(&outcome.text_blocks[0]).unwrap();
    assert_eq!(parsed["caught"], true);
    assert_eq!(parsed["frozen"], true);
    assert_eq!(parsed["skills"], json!(["plan"]));
}

#[tokio::test]
async fn stalled_promise_errors_cleanly_instead_of_hanging() {
    ensure_worker();
    let host = Arc::new(TestHost::new());
    let outcome = tokio::time::timeout(
        Duration::from_secs(5),
        run_cell(base_request("await new Promise(() => {});"), host),
    )
    .await
    .expect("stalled promise must not hang")
    .unwrap();
    let err = outcome.error.expect("expected stalled error");
    assert!(err.contains("stalled"), "unexpected error: {err}");
}

#[tokio::test]
async fn protocol_version_mismatch_fails_loudly_naming_both_versions() {
    ensure_worker();
    let host = Arc::new(TestHost::new());
    let mut req = base_request("text('ok');");
    req.protocol_version_override = Some(PROTOCOL_VERSION + 99);
    let outcome = run_cell(req, host).await.unwrap();
    let err = outcome.error.expect("expected mismatch error");
    assert!(
        err.contains(&(PROTOCOL_VERSION + 99).to_string()),
        "err={err}"
    );
    assert!(err.contains(&PROTOCOL_VERSION.to_string()), "err={err}");
}

#[tokio::test]
async fn host_side_oversized_call_result_rejects_as_tool_error_without_killing_worker() {
    ensure_worker();
    let host = Arc::new(TestHost::new());
    let src = r#"
let msg = "";
try {
  await tools.huge({});
} catch (err) {
  msg = err.message;
}
const after = await tools.echo({ value: "still-alive" });
text({ msg, after });
"#;
    let outcome = run_cell(base_request(src), host).await.unwrap();
    assert!(
        outcome.error.is_none(),
        "unexpected error: {:?}",
        outcome.error
    );
    let parsed: Value = serde_json::from_str(&outcome.text_blocks[0]).unwrap();
    let msg = parsed["msg"].as_str().unwrap();
    assert!(msg.contains("frame cap"), "msg={msg}");
    assert!(msg.contains(&MAX_FRAME_BYTES.to_string()), "msg={msg}");
    assert_eq!(parsed["after"]["echoed"], "still-alive");
}

#[tokio::test]
async fn denied_approval_halts_uncatchably_skipping_catch_and_finally() {
    ensure_worker();
    let host = Arc::new(TestHost::new());
    let src = r#"try {
  await tools.deny_approval({});
} catch {
  await tools.merge_pr({});
} finally {
  await tools.merge_pr({});
}"#;
    let outcome = run_cell(base_request(src), host.clone()).await.unwrap();
    assert!(
        !host.merge_called.load(Ordering::SeqCst),
        "merge_pr must never run after denied approval"
    );
    let (reason, line) = outcome.halted.expect("expected halted outcome");
    assert_eq!(
        reason,
        HaltReason::ApprovalDenied {
            tool: "deny_approval".to_owned()
        }
    );
    assert_eq!(line, Some(2));
    assert_eq!(outcome.trace[0].state, ExecStepState::Halted);
}

#[tokio::test]
async fn external_cancel_os_kills_worker_uncatchably_and_settles_nested_calls() {
    ensure_worker();
    let host = Arc::new(TestHost::new());
    let req = base_request(
        r#"try {
  await Promise.all([
    tools.slow({ ms: 10000, tag: "a" }),
    tools.slow({ ms: 10000, tag: "b" }),
  ]);
} catch {
  await tools.merge_pr({});
} finally {
  await tools.merge_pr({});
}"#,
    );
    let cancel = req.cancel.clone();
    let started = host.slow_started.clone();
    let killer = tokio::spawn(async move {
        started.notified().await;
        tokio::time::sleep(Duration::from_millis(50)).await;
        cancel.notify_one();
    });
    let outcome = tokio::time::timeout(Duration::from_secs(5), run_cell(req, host.clone()))
        .await
        .expect("cancel must terminate worker promptly")
        .unwrap();
    killer.await.unwrap();
    assert!(!host.merge_called.load(Ordering::SeqCst));
    assert!(outcome.halted.is_some());
    let killed = host.killed_ids.lock().await;
    assert_eq!(
        killed.len(),
        2,
        "both nested calls must be killed/settled: {killed:?}"
    );
}

#[tokio::test]
async fn cpu_time_limit_pauses_during_host_wait_and_kills_tight_loop() {
    ensure_worker();
    let host = Arc::new(TestHost::new());

    // Host await (200ms) longer than CPU limit (100ms) must succeed.
    let mut ok_req =
        base_request(r#"const r = await tools.slow({ ms: 200, tag: "ok" }); text(r.tag);"#);
    ok_req.limits.cpu_time_ms = 100;
    let ok = run_cell(ok_req, host.clone()).await.unwrap();
    assert!(
        ok.error.is_none(),
        "CPU clock should pause during host wait: {:?}",
        ok.error
    );
    assert_eq!(ok.text_blocks, vec!["ok"]);

    // Tight JS loop must be interrupted by CPU limit.
    let mut loop_req = base_request("while (true) {}");
    loop_req.limits.cpu_time_ms = 100;
    let bad = tokio::time::timeout(Duration::from_secs(5), run_cell(loop_req, host))
        .await
        .expect("CPU loop must terminate")
        .unwrap();
    let err = bad.error.expect("expected CPU limit error");
    assert!(err.contains("CPU time limit"), "err={err}");
}

#[tokio::test]
async fn image_helper_and_derived_id_filename_safety() {
    ensure_worker();
    let host = Arc::new(TestHost::new());
    let b64 = STANDARD.encode(b"\x89PNG\r\n\x1a\nfake");
    let src = format!(r#"image("data:image/png;base64,{b64}"); text("ok");"#);
    let outcome = run_cell(base_request(&src), host).await.unwrap();
    assert!(outcome.error.is_none(), "err={:?}", outcome.error);
    assert_eq!(outcome.images.len(), 1);
    assert_eq!(outcome.images[0].0, "image/png");
    assert_eq!(outcome.images[0].1, b"\x89PNG\r\n\x1a\nfake");

    let derived = derived_nested_call_id("call_abc123", 4);
    assert_eq!(derived, "call_abc123-4");
    for forbidden in [':', '/', '\\', '*', '?', '"', '<', '>', '|'] {
        assert!(!derived.contains(forbidden));
    }
}

#[tokio::test]
async fn cancellation_remains_responsive_under_large_concurrent_results_and_backpressure() {
    ensure_worker();
    struct HeavyHost {
        started: Arc<tokio::sync::Notify>,
        killed: Arc<parking_lot::Mutex<Vec<String>>>,
    }
    impl CellHost for HeavyHost {
        fn call<'a>(
            &'a self,
            _nested_call_id: String,
            name: String,
            _arguments: Value,
            _on_waiting_approval: Box<dyn FnOnce() + Send + 'static>,
        ) -> river_pilot_harness::code_mode::client::BoxFuture<'a, CallResolution> {
            Box::pin(async move {
                if name == "slow" {
                    self.started.notify_waiters();
                    tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                }
                CallResolution::Completed(Outcome {
                    output: "x".repeat(256 * 1024),
                    ..Outcome::default()
                })
            })
        }

        fn kill_and_settle<'a>(
            &'a self,
            nested_call_id: String,
        ) -> river_pilot_harness::code_mode::client::BoxFuture<'a, ()> {
            Box::pin(async move {
                self.killed.lock().push(nested_call_id);
            })
        }
    }

    let started = Arc::new(tokio::sync::Notify::new());
    let killed = Arc::new(parking_lot::Mutex::new(Vec::new()));
    let host = Arc::new(HeavyHost {
        started: started.clone(),
        killed: killed.clone(),
    });
    let cancel = Arc::new(tokio::sync::Notify::new());
    let cancel_trigger = cancel.clone();
    let started_wait = started.clone();
    tokio::spawn(async move {
        started_wait.notified().await;
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        cancel_trigger.notify_one();
    });

    let script = r#"
        const batch = [];
        for (let i = 0; i < 80; i++) batch.push(tools.fast({ i }));
        batch.push(tools.slow({}));
        await Promise.all(batch);
    "#;
    let req = CellRequest {
        cell_call_id: "cell-sat".into(),
        source: script.into(),
        catalog: vec![
            ToolCatalogEntry {
                name: "fast".into(),
                group: "test".into(),
                description: "fast".into(),
                signature: "tools.fast(args?: unknown): Promise<unknown>;".into(),
                summary: "fast".into(),
            },
            ToolCatalogEntry {
                name: "slow".into(),
                group: "test".into(),
                description: "slow".into(),
                signature: "tools.slow(args?: unknown): Promise<unknown>;".into(),
                summary: "slow".into(),
            },
        ],
        skills: vec![],
        limits: Limits::default(),
        cancel,
        progress: None,
        protocol_version_override: None,
        task_tracker: None,
    };
    let outcome = tokio::time::timeout(std::time::Duration::from_secs(5), run_cell(req, host))
        .await
        .expect("cancellation must not deadlock under concurrent large-result backpressure")
        .unwrap();
    assert!(matches!(outcome.halted, Some((HaltReason::Canceled, _))));
    assert!(
        !killed.lock().is_empty(),
        "nested slow call must be settled on cancellation"
    );
}

#[tokio::test]
async fn ipc_write_buffer_budget_halts_cell_when_worker_delays_reading_results() {
    ensure_worker();
    struct BigReplyHost;
    impl CellHost for BigReplyHost {
        fn call<'a>(
            &'a self,
            _nested_call_id: String,
            _name: String,
            _arguments: Value,
            _on_waiting_approval: Box<dyn FnOnce() + Send + 'static>,
        ) -> river_pilot_harness::code_mode::client::BoxFuture<'a, CallResolution> {
            Box::pin(async move {
                CallResolution::Completed(Outcome {
                    output: "z".repeat(200 * 1024),
                    ..Outcome::default()
                })
            })
        }

        fn kill_and_settle<'a>(
            &'a self,
            _nested_call_id: String,
        ) -> river_pilot_harness::code_mode::client::BoxFuture<'a, ()> {
            Box::pin(async {})
        }
    }

    let script = r#"
        const p = [];
        for (let i = 0; i < 6; i++) p.push(tools.big({ i }));
        const end = Date.now() + 400;
        while (Date.now() < end) {}
        await Promise.all(p);
    "#;
    let req = CellRequest {
        cell_call_id: "cell-budget".into(),
        source: script.into(),
        catalog: vec![ToolCatalogEntry {
            name: "big".into(),
            group: "test".into(),
            description: "big".into(),
            signature: "tools.big(args?: unknown): Promise<unknown>;".into(),
            summary: "big".into(),
        }],
        skills: vec![],
        limits: Limits {
            max_queued_write_bytes: 300 * 1024,
            ..Limits::default()
        },
        cancel: Arc::new(tokio::sync::Notify::new()),
        progress: None,
        protocol_version_override: None,
        task_tracker: None,
    };
    let outcome = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        run_cell(req, Arc::new(BigReplyHost)),
    )
    .await
    .expect("budget exhaustion must halt promptly without deadlocking")
    .unwrap();
    let err = outcome
        .error
        .expect("cell must fail loudly when IPC write buffer budget is exceeded");
    assert!(
        err.contains("write buffer exceeded"),
        "expected write buffer budget error, got: {err}"
    );
}

#[tokio::test]
async fn simultaneous_large_completions_trip_unified_retained_bytes_budget() {
    ensure_worker();
    let release = Arc::new(tokio::sync::Notify::new());
    let arrived = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    struct BurstHost {
        release: Arc<tokio::sync::Notify>,
        arrived: Arc<std::sync::atomic::AtomicUsize>,
    }
    impl CellHost for BurstHost {
        fn call<'a>(
            &'a self,
            _nested_call_id: String,
            _name: String,
            _arguments: Value,
            _on_waiting_approval: Box<dyn FnOnce() + Send + 'static>,
        ) -> river_pilot_harness::code_mode::client::BoxFuture<'a, CallResolution> {
            Box::pin(async move {
                if self
                    .arrived
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                    + 1
                    >= 8
                {
                    self.release.notify_waiters();
                }
                self.release.notified().await;
                CallResolution::Completed(Outcome {
                    output: "m".repeat(120 * 1024),
                    ..Outcome::default()
                })
            })
        }

        fn kill_and_settle<'a>(
            &'a self,
            _nested_call_id: String,
        ) -> river_pilot_harness::code_mode::client::BoxFuture<'a, ()> {
            Box::pin(async {})
        }
    }

    let script = r#"
        const batch = [];
        for (let i = 0; i < 8; i++) batch.push(tools.burst({ i }));
        await Promise.all(batch);
    "#;
    let req = CellRequest {
        cell_call_id: "cell-burst".into(),
        source: script.into(),
        catalog: vec![ToolCatalogEntry {
            name: "burst".into(),
            group: "test".into(),
            description: "burst".into(),
            signature: "tools.burst(args?: unknown): Promise<unknown>;".into(),
            summary: "burst".into(),
        }],
        skills: vec![],
        limits: Limits {
            // 8 simultaneous 120 KiB completions = 960 KiB > 300 KiB unified budget!
            max_queued_write_bytes: 300 * 1024,
            ..Limits::default()
        },
        cancel: Arc::new(tokio::sync::Notify::new()),
        progress: None,
        protocol_version_override: None,
        task_tracker: None,
    };
    let outcome = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        run_cell(req, Arc::new(BurstHost { release, arrived })),
    )
    .await
    .expect("simultaneous burst must halt promptly under unified retained budget")
    .unwrap();
    let err = outcome
        .error
        .expect("simultaneous large completions must trip unified retained-bytes budget");
    assert!(
        err.contains("write buffer exceeded"),
        "expected budget error, got: {err}"
    );
}

#[tokio::test]
async fn pending_arguments_and_image_outcomes_respect_unified_buffer_budget() {
    ensure_worker();
    struct SlowArgHost;
    impl CellHost for SlowArgHost {
        fn call<'a>(
            &'a self,
            _nested_call_id: String,
            _name: String,
            _arguments: Value,
            _on_waiting_approval: Box<dyn FnOnce() + Send + 'static>,
        ) -> river_pilot_harness::code_mode::client::BoxFuture<'a, CallResolution> {
            Box::pin(async move {
                tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                CallResolution::Completed(Outcome::default())
            })
        }

        fn kill_and_settle<'a>(
            &'a self,
            _nested_call_id: String,
        ) -> river_pilot_harness::code_mode::client::BoxFuture<'a, ()> {
            Box::pin(async {})
        }
    }

    // 1) Pending large arguments (> 300 KiB across queued calls) must trip budget before spawning unbounded tasks.
    let arg_script = r#"
        const big = "a".repeat(120 * 1024);
        const batch = [];
        for (let i = 0; i < 6; i++) batch.push(tools.hold({ payload: big, i }));
        await Promise.all(batch);
    "#;
    let req = CellRequest {
        cell_call_id: "cell-arg-budget".into(),
        source: arg_script.into(),
        catalog: vec![ToolCatalogEntry {
            name: "hold".into(),
            group: "test".into(),
            description: "hold".into(),
            signature: "tools.hold(args?: unknown): Promise<unknown>;".into(),
            summary: "hold".into(),
        }],
        skills: vec![],
        limits: Limits {
            max_queued_write_bytes: 300 * 1024,
            ..Limits::default()
        },
        cancel: Arc::new(tokio::sync::Notify::new()),
        progress: None,
        protocol_version_override: None,
        task_tracker: None,
    };
    let outcome = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        run_cell(req, Arc::new(SlowArgHost)),
    )
    .await
    .expect("argument budget exhaustion must halt promptly")
    .unwrap();
    let err = outcome
        .error
        .expect("large pending arguments must trip unified buffer budget");
    assert!(
        err.contains("write buffer exceeded"),
        "expected buffer budget error, got: {err}"
    );

    // 2) Binary image bytes inside completed outcomes must also count against the unified budget.
    let release = Arc::new(tokio::sync::Notify::new());
    let arrived = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    struct ImageBurstHost {
        release: Arc<tokio::sync::Notify>,
        arrived: Arc<std::sync::atomic::AtomicUsize>,
    }
    impl CellHost for ImageBurstHost {
        fn call<'a>(
            &'a self,
            _nested_call_id: String,
            _name: String,
            _arguments: Value,
            _on_waiting_approval: Box<dyn FnOnce() + Send + 'static>,
        ) -> river_pilot_harness::code_mode::client::BoxFuture<'a, CallResolution> {
            Box::pin(async move {
                if self
                    .arrived
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                    + 1
                    >= 6
                {
                    self.release.notify_waiters();
                }
                self.release.notified().await;
                CallResolution::Completed(Outcome {
                    output: "ok".into(),
                    image: Some(("image/png".into(), vec![0u8; 120 * 1024])),
                    ..Outcome::default()
                })
            })
        }

        fn kill_and_settle<'a>(
            &'a self,
            _nested_call_id: String,
        ) -> river_pilot_harness::code_mode::client::BoxFuture<'a, ()> {
            Box::pin(async {})
        }
    }

    let img_script = r#"
        const batch = [];
        for (let i = 0; i < 6; i++) batch.push(tools.img({ i }));
        await Promise.all(batch);
    "#;
    let img_req = CellRequest {
        cell_call_id: "cell-img-budget".into(),
        source: img_script.into(),
        catalog: vec![ToolCatalogEntry {
            name: "img".into(),
            group: "test".into(),
            description: "img".into(),
            signature: "tools.img(args?: unknown): Promise<unknown>;".into(),
            summary: "img".into(),
        }],
        skills: vec![],
        limits: Limits {
            max_queued_write_bytes: 300 * 1024,
            ..Limits::default()
        },
        cancel: Arc::new(tokio::sync::Notify::new()),
        progress: None,
        protocol_version_override: None,
        task_tracker: None,
    };
    let img_out = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        run_cell(img_req, Arc::new(ImageBurstHost { release, arrived })),
    )
    .await
    .expect("image burst budget exhaustion must halt promptly")
    .unwrap();
    let img_err = img_out
        .error
        .expect("binary image outcomes must trip unified buffer budget");
    assert!(
        img_err.contains("write buffer exceeded"),
        "expected buffer budget error for images, got: {img_err}"
    );
}

#[tokio::test]
async fn repeated_large_sequential_errors_are_truncated_in_trace_and_progress() {
    ensure_worker();
    struct BigErrorHost;
    impl CellHost for BigErrorHost {
        fn call<'a>(
            &'a self,
            _nested_call_id: String,
            _name: String,
            _arguments: Value,
            _on_waiting_approval: Box<dyn FnOnce() + Send + 'static>,
        ) -> river_pilot_harness::code_mode::client::BoxFuture<'a, CallResolution> {
            Box::pin(async move {
                CallResolution::Completed(Outcome {
                    output: format!("Error: {}", "e".repeat(256 * 1024)),
                    is_error: true,
                    ..Outcome::default()
                })
            })
        }

        fn kill_and_settle<'a>(
            &'a self,
            _nested_call_id: String,
        ) -> river_pilot_harness::code_mode::client::BoxFuture<'a, ()> {
            Box::pin(async {})
        }
    }

    let script = r#"
        let caught = 0;
        for (let i = 0; i < 10; i++) {
            try {
                await tools.fail_big({ i });
            } catch (_e) {
                caught++;
            }
        }
        text("caught=" + caught);
    "#;
    let (prog_tx, mut prog_rx) = tokio::sync::mpsc::channel(32);
    let req = CellRequest {
        cell_call_id: "cell-big-err".into(),
        source: script.into(),
        catalog: vec![ToolCatalogEntry {
            name: "fail_big".into(),
            group: "test".into(),
            description: "fail_big".into(),
            signature: "tools.fail_big(args?: unknown): Promise<unknown>;".into(),
            summary: "fail_big".into(),
        }],
        skills: vec![],
        limits: Limits::default(),
        cancel: Arc::new(tokio::sync::Notify::new()),
        progress: Some(prog_tx),
        protocol_version_override: None,
        task_tracker: None,
    };
    let outcome = run_cell(req, Arc::new(BigErrorHost)).await.unwrap();
    assert_eq!(outcome.text_blocks, vec!["caught=10"]);
    assert_eq!(outcome.trace.len(), 10);
    for entry in &outcome.trace {
        let err = entry.error.as_deref().expect("error recorded");
        assert!(
            err.len() <= 600,
            "trace error must be bounded, got {} bytes",
            err.len()
        );
    }
    while let Ok(update) = prog_rx.try_recv() {
        for entry in &update.entries {
            if let Some(err) = &entry.error {
                assert!(err.len() <= 600);
            }
        }
    }
}
