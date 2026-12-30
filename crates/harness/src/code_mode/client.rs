use std::sync::atomic::{AtomicUsize, Ordering};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    pin::Pin,
    process::Stdio,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::sync::Semaphore;

use anyhow::{Context, Result};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use river_pilot_process::{GroupChild, Grouped, Leftovers};
use serde_json::{Value, json};
use tokio::{
    io::AsyncReadExt,
    sync::{Notify, mpsc},
    task::JoinHandle,
    time::sleep,
};

use super::{
    protocol::{
        ExecStepState, ExecTraceEntry, HostToWorker, Limits, MAX_FRAME_BYTES, PROTOCOL_VERSION,
        SkillCatalogEntry, ToolCatalogEntry, WORKER_FLAG, WorkerToHost, encode_frame,
        read_frame_async, write_encoded_frame_async,
    },
    worker::worker_program,
};
use crate::tools::{Effect, Outcome};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HaltReason {
    Stopped,
    Canceled,
    ApprovalDenied { tool: String },
}

impl HaltReason {
    pub fn describe(&self) -> String {
        match self {
            Self::Stopped => "Stopped by the user.".to_owned(),
            Self::Canceled => "Canceled.".to_owned(),
            Self::ApprovalDenied { tool } => {
                format!("Approval declined by the user for tool `{tool}`.")
            }
        }
    }
}

#[derive(Debug)]
pub enum CallResolution {
    Completed(Outcome),
    Halted(HaltReason),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExecProgressUpdate {
    pub entries: Vec<ExecTraceEntry>,
    pub emitted_preview: String,
}

#[derive(Debug)]
pub struct CellOutcome {
    pub text_blocks: Vec<String>,
    pub images: Vec<(String, Vec<u8>)>,
    pub effects: Vec<Effect>,
    pub trace: Vec<ExecTraceEntry>,
    pub error: Option<String>,
    pub error_line: Option<u32>,
    pub halted: Option<(HaltReason, Option<u32>)>,
    pub raw_nested_output_bytes: u64,
}

/// Tracks live nested-call tasks spawned by a cell so callers (such as
/// `Coordinator::cancel_ops`) can abort and join every nested task to completion
/// *before* checking executor settlement barriers, even if `run_cell` itself
/// was forcibly aborted.
#[derive(Default)]
pub struct CellTaskTracker {
    tasks: parking_lot::Mutex<
        HashMap<String, (tokio::task::AbortHandle, tokio::sync::watch::Receiver<bool>)>,
    >,
    accumulated: parking_lot::Mutex<Option<CellOutcome>>,
}

impl CellTaskTracker {
    pub fn insert(
        &self,
        worker_id: String,
        abort_handle: tokio::task::AbortHandle,
        done_rx: tokio::sync::watch::Receiver<bool>,
    ) {
        self.tasks.lock().insert(worker_id, (abort_handle, done_rx));
    }

    pub fn remove(&self, worker_id: &str) {
        self.tasks.lock().remove(worker_id);
    }

    /// Aborts every tracked nested task and awaits actual task termination
    /// (including drop of the future) *without* draining unfinished entries,
    /// so concurrent or restarted cleanups after an abort still await every
    /// task to completion before inspecting executor settlement barriers.
    pub async fn abort_and_join_all(&self) {
        loop {
            let snapshot: Vec<(
                String,
                tokio::task::AbortHandle,
                tokio::sync::watch::Receiver<bool>,
            )> = self
                .tasks
                .lock()
                .iter()
                .map(|(k, (h, rx))| (k.clone(), h.clone(), rx.clone()))
                .collect();
            if snapshot.is_empty() {
                return;
            }
            for (_, abort_handle, _) in &snapshot {
                abort_handle.abort();
            }
            for (key, _, mut done_rx) in snapshot {
                let _ = done_rx.wait_for(|done| *done).await;
                self.tasks.lock().remove(&key);
            }
        }
    }

    pub fn update_accumulated(&self, snapshot: CellOutcome) {
        *self.accumulated.lock() = Some(snapshot);
    }

    pub fn take_accumulated(&self, halt_reason: &str) -> Option<CellOutcome> {
        let mut cell = self.accumulated.lock().take()?;
        let active_line = mark_running_halted(&mut cell.trace, halt_reason);
        if cell.halted.is_none() {
            cell.halted = Some((HaltReason::Canceled, active_line));
        }
        Some(cell)
    }
}

pub(crate) struct MarkTaskDone(pub(crate) tokio::sync::watch::Sender<bool>);

impl Drop for MarkTaskDone {
    fn drop(&mut self) {
        self.0.send_replace(true);
    }
}

struct BytesGuard {
    counter: Arc<AtomicUsize>,
    bytes: usize,
}

impl BytesGuard {
    fn try_acquire(
        counter: Arc<AtomicUsize>,
        bytes: usize,
        limit: usize,
        context: &str,
    ) -> std::result::Result<Self, String> {
        if bytes == 0 {
            return Ok(Self { counter, bytes: 0 });
        }
        let prev = counter.fetch_add(bytes, Ordering::AcqRel);
        if prev.saturating_add(bytes) > limit {
            counter.fetch_sub(bytes, Ordering::AcqRel);
            return Err(format!(
                "River Pilot stopped the program: the write buffer exceeded {limit} bytes {context}"
            ));
        }
        Ok(Self { counter, bytes })
    }
}

impl Drop for BytesGuard {
    fn drop(&mut self) {
        if self.bytes > 0 {
            self.counter.fetch_sub(self.bytes, Ordering::AcqRel);
        }
    }
}

pub struct CellRequest {
    pub cell_call_id: String,
    pub source: String,
    pub catalog: Vec<ToolCatalogEntry>,
    pub skills: Vec<SkillCatalogEntry>,
    pub limits: Limits,
    pub cancel: Arc<Notify>,
    pub progress: Option<mpsc::Sender<ExecProgressUpdate>>,
    pub protocol_version_override: Option<u32>,
    pub task_tracker: Option<Arc<CellTaskTracker>>,
}

/// Callback interface from a running Code Mode cell back into the harness.
pub trait CellHost: Send + Sync {
    /// Invokes one nested `tools.<name>(arguments)` call under its unique
    /// filename-safe `nested_call_id` (`{cell_call_id}-{seq}`).
    fn call<'a>(
        &'a self,
        nested_call_id: String,
        name: String,
        arguments: Value,
        on_waiting_approval: Box<dyn FnOnce() + Send + 'static>,
    ) -> BoxFuture<'a, CallResolution>;

    /// Kills and awaits settlement of one nested call ID on halt/cancel.
    fn kill_and_settle<'a>(&'a self, nested_call_id: String) -> BoxFuture<'a, ()>;
}

/// Constructs a filename-safe nested call ID usable across Unix and Windows
/// (`LocalExecutor` writes `{call_id}.out` / `{call_id}.err`).
pub fn derived_nested_call_id(cell_call_id: &str, seq: u32) -> String {
    format!("{cell_call_id}-{seq}")
}

struct AbortOnDrop(Option<JoinHandle<()>>);

impl AbortOnDrop {
    fn new(handle: JoinHandle<()>) -> Self {
        Self(Some(handle))
    }
}

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        if let Some(handle) = self.0.take() {
            handle.abort();
        }
    }
}

struct ActiveNested {
    seq: u32,
    nested_call_id: String,
    tool: String,
    line: Option<u32>,
    started: Instant,
}

struct NestedDone {
    worker_id: String,
    resolution: CallResolution,
    _retained: Option<BytesGuard>,
    budget_exceeded: Option<String>,
}

/// Ensures every spawned nested task and timer is aborted and joined before
/// checking executor settlement barriers, even on forced drop/abort.
struct CellCleanupGuard {
    active_nested: HashMap<String, ActiveNested>,
    active_timers: HashMap<String, AbortOnDrop>,
    tracker: Arc<CellTaskTracker>,
    host: Arc<dyn CellHost>,
}

impl CellCleanupGuard {
    fn new(host: Arc<dyn CellHost>, tracker: Arc<CellTaskTracker>) -> Self {
        Self {
            active_nested: HashMap::new(),
            active_timers: HashMap::new(),
            tracker,
            host,
        }
    }

    async fn shutdown(&mut self) {
        self.active_timers.clear();
        // First abort and join EVERY nested task so none can register new
        // detached writes after we begin checking settlement barriers.
        self.tracker.abort_and_join_all().await;
        while let Some(key) = self.active_nested.keys().next().cloned() {
            if let Some(nested) = self.active_nested.get(&key) {
                let id = nested.nested_call_id.clone();
                self.host.kill_and_settle(id).await;
            }
            self.active_nested.remove(&key);
        }
    }
}

impl Drop for CellCleanupGuard {
    fn drop(&mut self) {
        self.active_timers.clear();
        let remaining: Vec<String> = self
            .active_nested
            .drain()
            .map(|(_, nested)| nested.nested_call_id)
            .collect();
        let tracker = self.tracker.clone();
        // Abort handles synchronously so no nested task keeps polling.
        for (abort_handle, _) in tracker.tasks.lock().values() {
            abort_handle.abort();
        }
        if (!remaining.is_empty() || !tracker.tasks.lock().is_empty())
            && let Ok(handle) = tokio::runtime::Handle::try_current()
        {
            let host = self.host.clone();
            handle.spawn(async move {
                tracker.abort_and_join_all().await;
                for call_id in remaining {
                    host.kill_and_settle(call_id).await;
                }
            });
        }
    }
}

const MAX_CONCURRENT_NESTED: usize = 16;

pub async fn run_cell(request: CellRequest, host: Arc<dyn CellHost>) -> Result<CellOutcome> {
    let exe = worker_program()?;
    let mut cmd = Grouped::new(&exe);
    cmd.arg(WORKER_FLAG)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    if let Some(root) = std::env::var_os("SystemRoot") {
        cmd.env("SystemRoot", root);
    }

    let mut child: GroupChild = cmd
        .spawn(Leftovers::Kill)
        .with_context(|| format!("Couldn't start the program: {}", exe.display()))?;

    let mut stdin = child
        .take_stdin()
        .context("Couldn't start the program: its input was not piped")?;
    let mut stdout = child
        .take_stdout()
        .context("Couldn't start the program: its output was not piped")?;
    let stderr = child.take_stderr();
    let stderr_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(err) = stderr {
            let _ = err.take(64 * 1024).read_to_end(&mut buf).await;
        }
        String::from_utf8_lossy(&buf).trim().to_owned()
    });

    // Unified byte budget covering BOTH completed `Outcome`s queued in `done_tx`
    // and serialized IPC frames queued in `write_tx`.
    let max_retained_bytes = request.limits.max_queued_write_bytes.max(1);
    let retained_bytes = Arc::new(AtomicUsize::new(0));
    let retained_for_writer = retained_bytes.clone();
    let (write_tx, mut write_rx) = mpsc::unbounded_channel::<Vec<u8>>();
    let (write_err_tx, write_err_rx) = tokio::sync::oneshot::channel::<String>();
    let _writer_task = AbortOnDrop::new(tokio::spawn(async move {
        while let Some(bytes) = write_rx.recv().await {
            let len = bytes.len();
            let res = write_encoded_frame_async(&mut stdin, &bytes).await;
            retained_for_writer.fetch_sub(len, Ordering::AcqRel);
            if let Err(err) = res {
                let _ = write_err_tx.send(format!("{err:#}"));
                return;
            }
        }
    }));

    // Dedicated reader task owns stdout exclusively so partial protocol frames
    // are never discarded when another `select!` branch wins.
    let (frame_tx, mut frame_rx) = mpsc::channel::<Result<Option<WorkerToHost>>>(8);
    let _reader_task = AbortOnDrop::new(tokio::spawn(async move {
        loop {
            let frame = read_frame_async::<_, WorkerToHost>(&mut stdout).await;
            let stop = !matches!(&frame, Ok(Some(_)));
            if frame_tx.send(frame).await.is_err() || stop {
                return;
            }
        }
    }));

    let allowed_tools: HashSet<String> = request.catalog.iter().map(|e| e.name.clone()).collect();
    let start_frame = HostToWorker::Start {
        protocol_version: request
            .protocol_version_override
            .unwrap_or(PROTOCOL_VERSION),
        source: request.source,
        catalog: request.catalog,
        skills: request.skills,
        limits: request.limits,
    };
    let start_encoded = encode_frame(&start_frame).context("Couldn't start the program")?;
    let start_len = start_encoded.len();
    retained_bytes.fetch_add(start_len, Ordering::AcqRel);
    if write_tx.send(start_encoded).is_err() {
        retained_bytes.fetch_sub(start_len, Ordering::AcqRel);
        let _ = child.end().await;
        anyhow::bail!("Couldn't start the program: it closed its input");
    }

    let (done_tx, mut done_rx) = mpsc::channel::<NestedDone>(64);
    let (approval_tx, mut approval_rx) = mpsc::channel::<u32>(64);
    let (timer_tx, mut timer_rx) = mpsc::channel::<String>(64);
    let nested_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_NESTED));
    let tracker = request
        .task_tracker
        .unwrap_or_else(|| Arc::new(CellTaskTracker::default()));

    let mut guard = CellCleanupGuard::new(host.clone(), tracker.clone());
    let mut trace: Vec<ExecTraceEntry> = Vec::new();
    let mut text_blocks: Vec<String> = Vec::new();
    let mut images: Vec<(String, Vec<u8>)> = Vec::new();
    let mut effects: Vec<Effect> = Vec::new();
    let mut raw_nested_output_bytes: u64 = 0;
    let mut seq: u32 = 0;

    let mut final_error: Option<String> = None;
    let mut final_error_line: Option<u32> = None;
    let mut halted: Option<(HaltReason, Option<u32>)> = None;

    let publish_accumulated =
        |tracker: &CellTaskTracker,
         text_blocks: &[String],
         images: &[(String, Vec<u8>)],
         effects: &[Effect],
         trace: &[ExecTraceEntry],
         raw_nested_output_bytes: u64,
         halted: Option<(HaltReason, Option<u32>)>| {
            tracker.update_accumulated(CellOutcome {
                text_blocks: text_blocks.to_vec(),
                images: images.to_vec(),
                effects: effects.to_vec(),
                trace: trace.to_vec(),
                error: None,
                error_line: None,
                halted,
                raw_nested_output_bytes,
            });
        };

    let send_progress = |trace: &[ExecTraceEntry], text_blocks: &[String]| {
        if let Some(tx) = &request.progress {
            let preview = text_blocks.join("\n");
            let _ = tx.try_send(ExecProgressUpdate {
                entries: trace.to_vec(),
                emitted_preview: tail_preview(&preview, 8192),
            });
        }
    };

    let mut write_tx = Some(write_tx);
    let enqueue_write = |tx_opt: &Option<mpsc::UnboundedSender<Vec<u8>>>,
                         bytes: Vec<u8>|
     -> std::result::Result<(), String> {
        let Some(tx) = tx_opt else {
            return Err("The program stopped unexpectedly: its input is closed".to_owned());
        };
        let len = bytes.len();
        let prev = retained_bytes.fetch_add(len, Ordering::AcqRel);
        if prev.saturating_add(len) > max_retained_bytes {
            retained_bytes.fetch_sub(len, Ordering::AcqRel);
            return Err(format!(
                "River Pilot stopped the program: the write buffer exceeded {} bytes while the program was not reading tool results",
                max_retained_bytes
            ));
        }
        if tx.send(bytes).is_err() {
            retained_bytes.fetch_sub(len, Ordering::AcqRel);
            return Err("The program stopped unexpectedly: it closed its input".to_owned());
        }
        Ok(())
    };
    let mut write_err_rx = write_err_rx;

    loop {
        tokio::select! {
            biased;
            () = request.cancel.notified() => {
                let _ = child.end().await;
                let active_line = mark_running_halted(&mut trace, "Canceled.");
                send_progress(&trace, &text_blocks);
                halted = Some((HaltReason::Canceled, active_line));
                break;
            }
            Ok(err) = &mut write_err_rx => {
                final_error = Some(format!("The program stopped unexpectedly: writing to it failed: {err}"));
                break;
            }
            Some(entry_seq) = approval_rx.recv() => {
                if let Some(entry) = trace.iter_mut().find(|e| e.seq == entry_seq)
                    && entry.state == ExecStepState::Running
                {
                    entry.state = ExecStepState::WaitingApproval;
                    send_progress(&trace, &text_blocks);
                }
            }
            Some(done) = done_rx.recv() => {
                let NestedDone {
                    worker_id: done_worker_id,
                    resolution: done_resolution,
                    _retained,
                    budget_exceeded: done_budget_exceeded,
                } = done;
                drop(_retained);
                tracker.remove(&done_worker_id);
                let Some(active) = guard.active_nested.remove(&done_worker_id) else {
                    continue;
                };
                if let Some(msg) = done_budget_exceeded {
                    final_error = Some(msg);
                    break;
                }
                let elapsed_ms = active.started.elapsed().as_millis() as u64;
                match done_resolution {
                    CallResolution::Halted(reason) => {
                        let _ = child.end().await;
                        let reason_text = reason.describe();
                        if let Some(entry) = trace.iter_mut().find(|e| e.seq == active.seq) {
                            entry.state = ExecStepState::Halted;
                            entry.duration_ms = Some(elapsed_ms);
                            entry.error = Some(truncate_trace_field(&reason_text, MAX_TRACE_ERROR_BYTES));
                        }
                        mark_running_halted(&mut trace, &reason_text);
                        send_progress(&trace, &text_blocks);
                        halted = Some((reason, active.line));
                        break;
                    }
                    CallResolution::Completed(outcome) => {
                        raw_nested_output_bytes =
                            raw_nested_output_bytes.saturating_add(outcome.output.len() as u64);
                        effects.extend(outcome.effects.clone());
                        publish_accumulated(
                            &tracker,
                            &text_blocks,
                            &images,
                            &effects,
                            &trace,
                            raw_nested_output_bytes,
                            halted.clone(),
                        );
                        let (mut ok, mut payload) = outcome_to_js_result(&active.tool, &outcome);
                        let encoded = match encode_frame(&HostToWorker::CallResult {
                            id: done_worker_id.clone(),
                            ok,
                            payload: payload.clone(),
                        }) {
                            Ok(bytes) if bytes.len() > MAX_FRAME_BYTES => {
                                let err = format!(
                                    "frame size {} exceeds {MAX_FRAME_BYTES} bytes",
                                    bytes.len()
                                );
                                ok = false;
                                let msg = format!(
                                    "tool `{}` returned a result exceeding the {} MiB per-call frame cap ({}); narrow the query or read a smaller slice",
                                    active.tool,
                                    MAX_FRAME_BYTES / (1024 * 1024),
                                    err
                                );
                                payload = Value::String(msg);
                                encode_frame(&HostToWorker::CallResult {
                                    id: done_worker_id.clone(),
                                    ok: false,
                                    payload: payload.clone(),
                                })?
                            }
                            Ok(bytes) => bytes,
                            Err(err) if err.to_string().contains("exceeds") => {
                                ok = false;
                                let msg = format!(
                                    "tool `{}` returned a result exceeding the {} MiB per-call frame cap ({}); narrow the query or read a smaller slice",
                                    active.tool,
                                    MAX_FRAME_BYTES / (1024 * 1024),
                                    err
                                );
                                payload = Value::String(msg);
                                encode_frame(&HostToWorker::CallResult {
                                    id: done_worker_id.clone(),
                                    ok: false,
                                    payload: payload.clone(),
                                })?
                            }
                            Err(err) => {
                                ok = false;
                                let msg = format!("failed to serialize `{}` result: {err:#}", active.tool);
                                payload = Value::String(msg);
                                encode_frame(&HostToWorker::CallResult {
                                    id: done_worker_id.clone(),
                                    ok: false,
                                    payload: payload.clone(),
                                })?
                            }
                        };

                        if let Some(entry) = trace.iter_mut().find(|e| e.seq == active.seq) {
                            entry.duration_ms = Some(elapsed_ms);
                            if ok {
                                entry.state = ExecStepState::Done;
                            } else {
                                entry.state = ExecStepState::Error;
                                let raw_err = payload
                                    .as_str()
                                    .map(str::to_owned)
                                    .unwrap_or_else(|| payload.to_string());
                                entry.error = Some(truncate_trace_field(&raw_err, MAX_TRACE_ERROR_BYTES));
                            }
                        }
                        send_progress(&trace, &text_blocks);

                        if let Err(msg) = enqueue_write(&write_tx, encoded) {
                            final_error = Some(msg);
                            break;
                        }
                    }
                }
            }
            Some(timer_id) = timer_rx.recv() => {
                guard.active_timers.remove(&timer_id);
                let encoded = encode_frame(&HostToWorker::TimerFired { id: timer_id })?;
                if let Err(msg) = enqueue_write(&write_tx, encoded) {
                    final_error = Some(msg);
                    break;
                }
            }
            maybe_frame = frame_rx.recv() => {
                let Some(frame) = maybe_frame else {
                    final_error =
                        Some("The program stopped unexpectedly: its output ended".to_owned());
                    break;
                };
                match frame {
                    Ok(Some(WorkerToHost::Call { id, name, arguments, line })) => {
                        if !allowed_tools.contains(&name) {
                            let encoded = encode_frame(&HostToWorker::CallResult {
                                id,
                                ok: false,
                                payload: Value::String(format!("unknown tool `{name}`")),
                            })?;
                            if let Err(msg) = enqueue_write(&write_tx, encoded) {
                                final_error = Some(msg);
                                break;
                            }
                            continue;
                        }
                        seq = seq.saturating_add(1);
                        let nested_call_id = derived_nested_call_id(&request.cell_call_id, seq);
                        let summary = truncate_trace_field(&summarize_args(&name, &arguments), MAX_TRACE_SUMMARY_BYTES);
                        trace.push(ExecTraceEntry {
                            seq,
                            line,
                            tool: name.clone(),
                            summary,
                            state: ExecStepState::Running,
                            duration_ms: None,
                            error: None,
                        });
                        send_progress(&trace, &text_blocks);

                        let arg_bytes = serde_json::to_vec(&arguments)
                            .map(|v| v.len())
                            .unwrap_or(0);
                        let arg_guard = match BytesGuard::try_acquire(
                            retained_bytes.clone(),
                            arg_bytes,
                            max_retained_bytes,
                            "while buffering pending tool-call arguments",
                        ) {
                            Ok(g) => g,
                            Err(msg) => {
                                final_error = Some(msg);
                                break;
                            }
                        };

                        let host = host.clone();
                        let done_tx = done_tx.clone();
                        let approval_tx = approval_tx.clone();
                        let sem = nested_sem.clone();
                        let retained = retained_bytes.clone();
                        let worker_id = id.clone();
                        let nested_id_for_task = nested_call_id.clone();
                        let tool_for_task = name.clone();
                        let entry_seq = seq;
                        let (task_done_tx, task_done_rx) = tokio::sync::watch::channel(false);
                        let task = tokio::spawn(async move {
                            let _mark_done = MarkTaskDone(task_done_tx);
                            let _arg_guard = arg_guard;
                            let Ok(_permit) = sem.acquire_owned().await else {
                                return;
                            };
                            let on_wait = Box::new(move || {
                                let _ = approval_tx.try_send(entry_seq);
                            });
                            let tool_label = tool_for_task.clone();
                            let resolution = host
                                .call(nested_id_for_task, tool_for_task, arguments, on_wait)
                                .await;
                            drop(_arg_guard);
                            // Replace oversized single outcomes BEFORE queueing so giant
                            // payloads are never held in `done_tx`, and charge ALL retained
                            // outcome data (text + binary images) against the unified budget.
                            let (resolution, retained_guard, budget_exceeded) = match resolution {
                                CallResolution::Completed(mut outcome) => {
                                    let image_bytes: usize = outcome
                                        .image
                                        .as_ref()
                                        .map_or(0, |(_, b)| b.len())
                                        .saturating_add(
                                            outcome
                                                .extra_images
                                                .iter()
                                                .map(|(_, b)| b.len())
                                                .sum::<usize>(),
                                        );
                                    if outcome.output.len() > MAX_FRAME_BYTES {
                                        let raw_len = outcome.output.len();
                                        outcome = Outcome {
                                            output: format!(
                                                "tool `{tool_label}` returned a result exceeding the {} MiB per-call frame cap (frame size {raw_len} exceeds {MAX_FRAME_BYTES} bytes); narrow the query or read a smaller slice",
                                                MAX_FRAME_BYTES / (1024 * 1024)
                                            ),
                                            is_error: true,
                                            ..Outcome::default()
                                        };
                                    }
                                    let total_len =
                                        outcome.output.len().saturating_add(image_bytes);
                                    match BytesGuard::try_acquire(
                                        retained,
                                        total_len,
                                        max_retained_bytes,
                                        "while retaining completed tool results",
                                    ) {
                                        Ok(g) => (CallResolution::Completed(outcome), Some(g), None),
                                        Err(msg) => {
                                            drop(outcome);
                                            (
                                                CallResolution::Completed(Outcome::default()),
                                                None,
                                                Some(msg),
                                            )
                                        }
                                    }
                                }
                                other => (other, None, None),
                            };
                            let _ = done_tx
                                .send(NestedDone {
                                    worker_id,
                                    resolution,
                                    _retained: retained_guard,
                                    budget_exceeded,
                                })
                                .await;
                        });
                        tracker.insert(id.clone(), task.abort_handle(), task_done_rx);
                        guard.active_nested.insert(
                            id,
                            ActiveNested {
                                seq,
                                nested_call_id,
                                tool: name,
                                line,
                                started: Instant::now(),
                            },
                        );
                    }
                    Ok(Some(WorkerToHost::Text { value })) => {
                        text_blocks.push(value);
                        publish_accumulated(
                            &tracker,
                            &text_blocks,
                            &images,
                            &effects,
                            &trace,
                            raw_nested_output_bytes,
                            halted.clone(),
                        );
                        send_progress(&trace, &text_blocks);
                    }
                    Ok(Some(WorkerToHost::Image { data_url })) => {
                        if images.len() < request.limits.max_images
                            && let Some(decoded) = decode_image_data_url(&data_url)
                        {
                            images.push(decoded);
                            publish_accumulated(
                                &tracker,
                                &text_blocks,
                                &images,
                                &effects,
                                &trace,
                                raw_nested_output_bytes,
                                halted.clone(),
                            );
                        }
                    }
                    Ok(Some(WorkerToHost::SetTimer { id, delay_ms })) => {
                        let tx = timer_tx.clone();
                        let key = id.clone();
                        let handle = AbortOnDrop::new(tokio::spawn(async move {
                            sleep(Duration::from_millis(delay_ms)).await;
                            let _ = tx.send(id).await;
                        }));
                        guard.active_timers.insert(key, handle);
                    }
                    Ok(Some(WorkerToHost::ClearTimer { id })) => {
                        guard.active_timers.remove(&id);
                    }
                    Ok(Some(WorkerToHost::Done { error, error_line })) => {
                        final_error = error;
                        final_error_line = error_line;
                        break;
                    }
                    Ok(None) => {
                        let err_text = stderr_task.await.unwrap_or_default();
                        final_error = Some(if err_text.is_empty() {
                            "The program stopped unexpectedly".to_owned()
                        } else {
                            format!("The program stopped unexpectedly: {err_text}")
                        });
                        write_tx.take();
                        let _ = child.end().await;
                        guard.shutdown().await;
                        return Ok(CellOutcome {
                            text_blocks,
                            images,
                            effects,
                            trace,
                            error: final_error,
                            error_line: final_error_line,
                            halted,
                            raw_nested_output_bytes,
                        });
                    }
                    Err(err) => {
                        final_error = Some(format!("Couldn't read the program's output: {err:#}"));
                        break;
                    }
                }
            }
        }
    }

    write_tx.take();
    if halted.is_some()
        || final_error.is_some()
        || tokio::time::timeout(Duration::from_secs(2), child.wait())
            .await
            .is_err()
    {
        let _ = child.end().await;
    }
    publish_accumulated(
        &tracker,
        &text_blocks,
        &images,
        &effects,
        &trace,
        raw_nested_output_bytes,
        halted.clone(),
    );
    guard.shutdown().await;
    stderr_task.abort();

    Ok(CellOutcome {
        text_blocks,
        images,
        effects,
        trace,
        error: final_error,
        error_line: final_error_line,
        halted,
        raw_nested_output_bytes,
    })
}

fn mark_running_halted(trace: &mut [ExecTraceEntry], reason: &str) -> Option<u32> {
    let mut active_line = None;
    for entry in trace.iter_mut() {
        if matches!(
            entry.state,
            ExecStepState::Running | ExecStepState::WaitingApproval
        ) {
            entry.state = ExecStepState::Halted;
            entry.error = Some(truncate_trace_field(reason, MAX_TRACE_ERROR_BYTES));
            if active_line.is_none() {
                active_line = entry.line;
            }
        }
    }
    active_line
}

fn outcome_to_js_result(tool: &str, outcome: &Outcome) -> (bool, Value) {
    // `tools.bash` resolves to `{ output, exit_code }` and does NOT throw on
    // nonzero exit; only spawn/confinement/policy errors (no `Effect::Command`)
    // reject as `ToolError`.
    if tool == "bash"
        && let Some(exit_code) = outcome.effects.iter().find_map(|effect| match effect {
            Effect::Command { exit_code, .. } => Some(*exit_code),
            _ => None,
        })
    {
        return (
            true,
            json!({
                "output": outcome.output,
                "exit_code": exit_code,
            }),
        );
    }
    if outcome.is_error {
        return (false, Value::String(outcome.output.clone()));
    }
    if let Some((media_type, bytes)) = &outcome.image {
        let url = format!("data:{media_type};base64,{}", STANDARD.encode(bytes));
        return (
            true,
            json!({
                "media_type": media_type,
                "image_url": url,
            }),
        );
    }
    if !matches!(tool, "read_file" | "skill_use")
        && let Ok(parsed) = serde_json::from_str::<Value>(&outcome.output)
    {
        return (true, parsed);
    }
    (true, Value::String(outcome.output.clone()))
}

fn decode_image_data_url(url: &str) -> Option<(String, Vec<u8>)> {
    let rest = url.strip_prefix("data:")?;
    let (media, encoded) = rest.split_once(";base64,")?;
    let media_lower = media.to_ascii_lowercase();
    if !matches!(
        media_lower.as_str(),
        "image/png" | "image/jpeg" | "image/jpg" | "image/gif" | "image/webp"
    ) {
        return None;
    }
    let normalized = if media_lower == "image/jpg" {
        "image/jpeg".to_owned()
    } else {
        media_lower
    };
    let bytes = STANDARD.decode(encoded).ok()?;
    if bytes.is_empty() {
        return None;
    }
    Some((normalized, bytes))
}

fn summarize_args(tool: &str, args: &Value) -> String {
    let pick = |key: &str| args.get(key).and_then(Value::as_str).map(str::trim);
    let raw = match tool {
        "bash" => pick("description").or_else(|| pick("command")),
        "read_file" | "write_file" | "view_image" => pick("path"),
        "search" => pick("query"),
        "warp" => pick("op"),
        "skill_use" => pick("name"),
        "pr_check_log" => pick("check"),
        "read_thread" => pick("id").or_else(|| pick("view")),
        "edit_file" => args
            .get("edits")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
            .and_then(|first| first.get("path"))
            .and_then(Value::as_str),
        _ => pick("op")
            .or_else(|| pick("action"))
            .or_else(|| pick("url")),
    };
    let text = raw.unwrap_or("").replace('\n', " ");
    if text.chars().count() <= 60 {
        text
    } else {
        let mut s: String = text.chars().take(57).collect();
        s.push_str("...");
        s
    }
}

fn tail_preview(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_owned();
    }
    let skip = count - max_chars;
    text.chars().skip(skip).collect()
}

const MAX_TRACE_SUMMARY_BYTES: usize = 256;
const MAX_TRACE_ERROR_BYTES: usize = 512;

fn truncate_trace_field(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_owned();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}… ({} bytes)", &s[..end], s.len())
}
