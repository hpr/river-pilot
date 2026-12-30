use std::{
    cell::{Cell, RefCell},
    collections::HashSet,
    ffi::OsStr,
    io::{self, BufReader, BufWriter},
    path::PathBuf,
    rc::Rc,
    sync::OnceLock,
    time::{Duration, Instant},
};

use anyhow::{Context as _, Result, anyhow, bail};
use rquickjs::{
    CatchResultExt, CaughtError, Context, Ctx, Function, Module, Runtime, Value as JsValue,
    promise::PromiseState,
};
use serde::Deserialize;
use serde_json::Value;

use super::protocol::{
    HostToWorker, Limits, PROTOCOL_VERSION, SkillCatalogEntry, ToolCatalogEntry, WORKER_FLAG,
    WorkerToHost, read_frame_sync, write_frame_sync,
};

const SURFACE_JS: &str = include_str!("surface.js");

static WORKER_PROGRAM: OnceLock<PathBuf> = OnceLock::new();

/// Runs this process as a Code Mode QuickJS worker when invoked with `WORKER_FLAG`
/// and exits; otherwise records `current_exe()` so spawned workers reuse this binary.
pub fn run_if_worker() {
    if std::env::args_os().nth(1).as_deref() == Some(OsStr::new(WORKER_FLAG)) {
        std::process::exit(run_worker_stdio());
    }
    if let Ok(executable) = std::env::current_exe() {
        let _ = WORKER_PROGRAM.set(executable);
    }
}

/// Registers an explicit worker binary path (used by tests where `current_exe()`
/// is the Cargo test harness).
pub fn set_worker_program(path: PathBuf) {
    let _ = WORKER_PROGRAM.set(path);
}

pub fn worker_program() -> Result<PathBuf> {
    if let Some(path) = WORKER_PROGRAM.get() {
        return Ok(path.clone());
    }
    std::env::current_exe().context("Couldn't start the program: finding its executable")
}

pub fn run_worker_stdio() -> i32 {
    let stdin = io::stdin();
    let mut reader = BufReader::new(stdin.lock());
    let mut writer = BufWriter::new(io::stdout());
    match run_session(&mut reader, &mut writer) {
        Ok(()) => 0,
        Err(err) => {
            let _ = write_frame_sync(
                &mut writer,
                &WorkerToHost::Done {
                    error: Some(format!("{err:#}")),
                    error_line: None,
                },
            );
            1
        }
    }
}

#[derive(Deserialize)]
struct BridgeCallArgs {
    name: String,
    #[serde(default)]
    arguments: Value,
    #[serde(default)]
    line: Option<u32>,
}

#[derive(Deserialize)]
struct BridgeTimerArgs {
    id: String,
    delay_ms: u64,
}

struct WorkerIo {
    writer: BufWriter<io::Stdout>,
    next_call_id: u64,
    pending_calls: HashSet<String>,
    active_timers: HashSet<String>,
    callbacks_issued: usize,
    max_callbacks: usize,
    images_emitted: usize,
    max_images: usize,
    text_chars: usize,
    max_text_chars: usize,
}

impl WorkerIo {
    fn send(&mut self, msg: &WorkerToHost) -> Result<()> {
        write_frame_sync(&mut self.writer, msg)
    }
}

fn run_session<R: io::Read>(reader: &mut R, writer: &mut BufWriter<io::Stdout>) -> Result<()> {
    let Some(first) = read_frame_sync::<_, HostToWorker>(reader)? else {
        return Ok(());
    };
    let HostToWorker::Start {
        protocol_version,
        source,
        catalog,
        skills,
        limits,
    } = first
    else {
        bail!("expected HostToWorker::Start as first frame");
    };
    if protocol_version != PROTOCOL_VERSION {
        write_frame_sync(
            writer,
            &WorkerToHost::Done {
                error: Some(format!(
                    "Couldn't start the program: protocol version mismatch: River Pilot sent v{protocol_version}, the program supports v{PROTOCOL_VERSION}"
                )),
                error_line: None,
            },
        )?;
        return Ok(());
    }
    if source.len() > limits.max_source_bytes {
        write_frame_sync(
            writer,
            &WorkerToHost::Done {
                error: Some(format!(
                    "exec source ({} bytes) exceeds limit ({} bytes)",
                    source.len(),
                    limits.max_source_bytes
                )),
                error_line: None,
            },
        )?;
        return Ok(());
    }

    let (error, error_line) = match execute_module(reader, &source, &catalog, &skills, limits) {
        Ok(()) => (None, None),
        Err(ExecFailure { message, line }) => (Some(message), line),
    };
    write_frame_sync(writer, &WorkerToHost::Done { error, error_line })?;
    Ok(())
}

struct ExecFailure {
    message: String,
    line: Option<u32>,
}

impl ExecFailure {
    fn plain(msg: impl Into<String>) -> Self {
        Self {
            message: msg.into(),
            line: None,
        }
    }
}

fn execute_module<R: io::Read>(
    reader: &mut R,
    source: &str,
    catalog: &[ToolCatalogEntry],
    skills: &[SkillCatalogEntry],
    limits: Limits,
) -> std::result::Result<(), ExecFailure> {
    let runtime = Runtime::new().map_err(|e| {
        ExecFailure::plain(format!(
            "Couldn't start the program: JavaScript runtime: {e}"
        ))
    })?;
    runtime.set_memory_limit(limits.heap_bytes);
    runtime.set_max_stack_size(limits.stack_bytes);

    let cpu_limit = Duration::from_millis(limits.cpu_time_ms);
    let resume_at = Rc::new(Cell::new(Instant::now()));
    let cpu_spent = Rc::new(Cell::new(Duration::ZERO));
    let paused = Rc::new(Cell::new(false));
    let timed_out = Rc::new(Cell::new(false));

    let cb_resume = resume_at.clone();
    let cb_spent = cpu_spent.clone();
    let cb_paused = paused.clone();
    let cb_timed_out = timed_out.clone();
    runtime.set_interrupt_handler(Some(Box::new(move || {
        if cb_paused.get() {
            return false;
        }
        let elapsed = cb_spent.get() + cb_resume.get().elapsed();
        if elapsed > cpu_limit {
            cb_timed_out.set(true);
            true
        } else {
            false
        }
    })));

    let context = Context::full(&runtime).map_err(|e| {
        ExecFailure::plain(format!(
            "Couldn't start the program: JavaScript context: {e}"
        ))
    })?;

    let io_state = Rc::new(RefCell::new(WorkerIo {
        writer: BufWriter::new(io::stdout()),
        next_call_id: 0,
        pending_calls: HashSet::new(),
        active_timers: HashSet::new(),
        callbacks_issued: 0,
        max_callbacks: limits.max_callbacks,
        images_emitted: 0,
        max_images: limits.max_images,
        text_chars: 0,
        max_text_chars: limits
            .max_output_chars
            .saturating_mul(16)
            .max(4 * 1024 * 1024),
    }));

    let catalog_json =
        serde_json::to_string(catalog).map_err(|e| ExecFailure::plain(format!("{e}")))?;
    let skills_json =
        serde_json::to_string(skills).map_err(|e| ExecFailure::plain(format!("{e}")))?;

    context.with(|ctx| -> std::result::Result<(), ExecFailure> {
        let bridge_io = io_state.clone();
        let bridge = Function::new(
            ctx.clone(),
            move |ctx: Ctx<'_>, kind: String, payload: String| -> rquickjs::Result<String> {
                let mut state = bridge_io.borrow_mut();
                match kind.as_str() {
                    "call" => {
                        if state.callbacks_issued >= state.max_callbacks {
                            return Err(ctx.throw(
                                rquickjs::String::from_str(
                                    ctx.clone(),
                                    &format!(
                                        "callback limit exceeded ({} calls per exec cell)",
                                        state.max_callbacks
                                    ),
                                )?
                                .into_value(),
                            ));
                        }
                        let parsed: BridgeCallArgs =
                            serde_json::from_str(&payload).map_err(|err| {
                                ctx.throw(
                                    rquickjs::String::from_str(
                                        ctx.clone(),
                                        &format!("invalid tool call payload: {err}"),
                                    )
                                    .unwrap()
                                    .into_value(),
                                )
                            })?;
                        state.next_call_id += 1;
                        state.callbacks_issued += 1;
                        let id = state.next_call_id.to_string();
                        state.pending_calls.insert(id.clone());
                        state
                            .send(&WorkerToHost::Call {
                                id: id.clone(),
                                name: parsed.name,
                                arguments: parsed.arguments,
                                line: parsed.line,
                            })
                            .map_err(|err| {
                                ctx.throw(
                                    rquickjs::String::from_str(ctx.clone(), &format!("{err:#}"))
                                        .unwrap()
                                        .into_value(),
                                )
                            })?;
                        Ok(id)
                    }
                    "text" => {
                        let added = payload.chars().count();
                        state.text_chars = state.text_chars.saturating_add(added);
                        if state.text_chars > state.max_text_chars {
                            return Err(ctx.throw(
                                rquickjs::String::from_str(
                                    ctx.clone(),
                                    "exec emitted too much text output",
                                )?
                                .into_value(),
                            ));
                        }
                        state
                            .send(&WorkerToHost::Text { value: payload })
                            .map_err(|err| {
                                ctx.throw(
                                    rquickjs::String::from_str(ctx.clone(), &format!("{err:#}"))
                                        .unwrap()
                                        .into_value(),
                                )
                            })?;
                        Ok(String::new())
                    }
                    "image" => {
                        if state.images_emitted >= state.max_images {
                            return Err(ctx.throw(
                                rquickjs::String::from_str(
                                    ctx.clone(),
                                    &format!("image limit exceeded ({} per cell)", state.max_images),
                                )?
                                .into_value(),
                            ));
                        }
                        state.images_emitted += 1;
                        state
                            .send(&WorkerToHost::Image { data_url: payload })
                            .map_err(|err| {
                                ctx.throw(
                                    rquickjs::String::from_str(ctx.clone(), &format!("{err:#}"))
                                        .unwrap()
                                        .into_value(),
                                )
                            })?;
                        Ok(String::new())
                    }
                    "set_timer" => {
                        let parsed: BridgeTimerArgs =
                            serde_json::from_str(&payload).map_err(|err| {
                                ctx.throw(
                                    rquickjs::String::from_str(
                                        ctx.clone(),
                                        &format!("invalid timer payload: {err}"),
                                    )
                                    .unwrap()
                                    .into_value(),
                                )
                            })?;
                        state.active_timers.insert(parsed.id.clone());
                        state
                            .send(&WorkerToHost::SetTimer {
                                id: parsed.id,
                                delay_ms: parsed.delay_ms,
                            })
                            .map_err(|err| {
                                ctx.throw(
                                    rquickjs::String::from_str(ctx.clone(), &format!("{err:#}"))
                                        .unwrap()
                                        .into_value(),
                                )
                            })?;
                        Ok(String::new())
                    }
                    "clear_timer" => {
                        state.active_timers.remove(&payload);
                        state
                            .send(&WorkerToHost::ClearTimer { id: payload })
                            .map_err(|err| {
                                ctx.throw(
                                    rquickjs::String::from_str(ctx.clone(), &format!("{err:#}"))
                                        .unwrap()
                                        .into_value(),
                                )
                            })?;
                        Ok(String::new())
                    }
                    other => Err(ctx.throw(
                        rquickjs::String::from_str(
                            ctx.clone(),
                            &format!("unknown bridge operation: {other}"),
                        )?
                        .into_value(),
                    )),
                }
            },
        )
        .map_err(|e| ExecFailure::plain(format!("installing bridge: {e}")))?;

        let init_fn: Function = ctx
            .eval(SURFACE_JS)
            .catch(&ctx)
            .map_err(|e| format_caught(e, timed_out.get()))?;
        let tools_val: JsValue = ctx
            .json_parse(catalog_json)
            .catch(&ctx)
            .map_err(|e| format_caught(e, timed_out.get()))?;
        let skills_val: JsValue = ctx
            .json_parse(skills_json)
            .catch(&ctx)
            .map_err(|e| format_caught(e, timed_out.get()))?;
        let deliver: Function = init_fn
            .call((bridge, tools_val, skills_val))
            .catch(&ctx)
            .map_err(|e| format_caught(e, timed_out.get()))?;

        let promise = Module::evaluate(ctx.clone(), "cell.js", source)
            .catch(&ctx)
            .map_err(|e| format_caught(e, timed_out.get()))?;

        loop {
            drain_jobs(&ctx, timed_out.get())?;

            match promise.state() {
                PromiseState::Resolved => {
                    let _: JsValue = promise
                        .finish()
                        .catch(&ctx)
                        .map_err(|e| format_caught(e, timed_out.get()))?;
                    return Ok(());
                }
                PromiseState::Rejected => {
                    let res: std::result::Result<JsValue, _> = promise.finish().catch(&ctx);
                    return match res {
                        Ok(_) => Ok(()),
                        Err(err) => Err(format_caught(err, timed_out.get())),
                    };
                }
                PromiseState::Pending => {
                    let (no_calls, no_timers) = {
                        let state = io_state.borrow();
                        (state.pending_calls.is_empty(), state.active_timers.is_empty())
                    };
                    if no_calls && no_timers {
                        return Err(ExecFailure::plain(
                            "cell stalled: top-level promise remained pending with no active tool calls or timers",
                        ));
                    }

                    // Pause the JS CPU clock while waiting on host I/O.
                    cpu_spent.set(cpu_spent.get() + resume_at.get().elapsed());
                    paused.set(true);
                    let next = read_frame_sync::<_, HostToWorker>(reader);
                    paused.set(false);
                    resume_at.set(Instant::now());

                    let frame = match next {
                        Ok(Some(frame)) => frame,
                        Ok(None) => return Ok(()),
                        Err(err) => {
                            return Err(ExecFailure::plain(format!(
                                "reading host frame failed: {err:#}"
                            )));
                        }
                    };

                    match frame {
                        HostToWorker::CallResult { id, ok, payload } => {
                            io_state.borrow_mut().pending_calls.remove(&id);
                            let payload_str = if ok {
                                serde_json::to_string(&payload).map_err(|e| {
                                    ExecFailure::plain(format!("encoding tool result: {e}"))
                                })?
                            } else {
                                match payload {
                                    Value::String(s) => s,
                                    other => other.to_string(),
                                }
                            };
                            let _: JsValue = deliver
                                .call(("call", id, payload_str, !ok))
                                .catch(&ctx)
                                .map_err(|e| format_caught(e, timed_out.get()))?;
                        }
                        HostToWorker::TimerFired { id } => {
                            io_state.borrow_mut().active_timers.remove(&id);
                            let _: JsValue = deliver
                                .call(("timer", id, "", false))
                                .catch(&ctx)
                                .map_err(|e| format_caught(e, timed_out.get()))?;
                        }
                        HostToWorker::Start { .. } => {
                            return Err(ExecFailure::plain(
                                "unexpected duplicate Start frame from host",
                            ));
                        }
                    }
                }
            }
        }
    })
}

fn drain_jobs(ctx: &Ctx<'_>, timed_out: bool) -> std::result::Result<(), ExecFailure> {
    if let Err(job_err) = ctx.drain_jobs() {
        let caught = match job_err.into_value(ctx) {
            Ok(val) => match rquickjs::Exception::from_value(val.clone()) {
                Ok(exc) => CaughtError::Exception(exc),
                Err(_) => CaughtError::Value(val),
            },
            Err(err) => CaughtError::Error(err),
        };
        return Err(format_caught(caught, timed_out));
    }
    Ok(())
}

fn format_caught(err: CaughtError<'_>, timed_out: bool) -> ExecFailure {
    if timed_out {
        return ExecFailure::plain("JavaScript execution exceeded CPU time limit");
    }
    match err {
        CaughtError::Exception(exc) => {
            let stack = exc.stack().unwrap_or_default();
            let line = extract_cell_line(&stack);
            let msg = exc
                .message()
                .filter(|m| !m.is_empty())
                .unwrap_or_else(|| exc.to_string());
            let detail = if stack.trim().is_empty() {
                msg
            } else {
                format!("{msg}\n{stack}")
            };
            ExecFailure {
                message: detail,
                line,
            }
        }
        CaughtError::Value(val) => {
            let msg = val
                .as_string()
                .and_then(|s| s.to_string().ok())
                .unwrap_or_else(|| format!("{val:?}"));
            ExecFailure::plain(msg)
        }
        CaughtError::Error(err) => {
            let text = err.to_string();
            let lower = text.to_ascii_lowercase();
            let msg = if lower.contains("interrupted") {
                "JavaScript execution interrupted".to_owned()
            } else if lower.contains("out of memory") {
                "JavaScript execution exceeded memory limit".to_owned()
            } else {
                format!("{}", anyhow!("{err}"))
            };
            ExecFailure::plain(msg)
        }
    }
}

pub(crate) fn extract_cell_line(stack: &str) -> Option<u32> {
    let idx = stack.find("cell.js:")?;
    let rest = &stack[idx + "cell.js:".len()..];
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    digits.parse().ok()
}
