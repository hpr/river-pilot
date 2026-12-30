//! What the model is sent after a Code Mode program fails for a reason of its
//! own, shared by the tests of one that stops and one that cannot start, each
//! its own process since the program's executable is set once per process.

use std::{sync::Arc, time::Duration};

use anyhow::{Result, bail};
use parking_lot::Mutex;
use river_pilot_harness::{
    Approval, Event, History, Host, Input, Item, Policy, ResponsesClient, SamplingSteer, Settings,
    Spec, Status,
    item::{FunctionCall, FunctionCallTag},
    ops::LocalExecutor,
    responses::{Completion, Request, StreamEvent, Usage},
    spawn,
    tools::BoxFuture,
};
use serde_json::{Value, json};
use tokio::sync::mpsc;

struct NoTools;

impl Host for NoTools {
    fn specs(&self) -> Vec<Spec> {
        Vec::new()
    }

    fn call<'a>(
        &'a self,
        name: &'a str,
        _arguments: Value,
        _input_id: Option<&'a str>,
    ) -> BoxFuture<'a, Result<Value>> {
        Box::pin(async move { bail!("unexpected call of {name}") })
    }

    fn approve<'a>(&'a self, _request: Approval) -> BoxFuture<'a, bool> {
        Box::pin(async { true })
    }

    fn policy(&self) -> Policy {
        Policy::default()
    }
}

/// Runs one program, then answers with nothing, keeping each request it is sent.
#[derive(Default)]
struct RunsOneProgram(Mutex<Vec<Request>>);

impl ResponsesClient for RunsOneProgram {
    fn stream<'a>(
        &'a self,
        request: &'a Request,
        _events: mpsc::Sender<StreamEvent>,
    ) -> BoxFuture<'a, Result<Completion>> {
        let mut requests = self.0.lock();
        requests.push(request.clone());
        let items = if requests.len() == 1 {
            vec![Item::FunctionCall(FunctionCall {
                kind: FunctionCallTag::FunctionCall,
                call_id: "program".to_owned(),
                name: "exec".to_owned(),
                arguments: json!({ "code": "text('ran');" }).to_string(),
                id: None,
                native_step: None,
            })]
        } else {
            Vec::new()
        };
        Box::pin(async move {
            Ok(Completion {
                items,
                usage: Usage::default(),
                response_id: "resp".into(),
                truncated: false,
                paused: false,
                account: None,
            })
        })
    }
}

/// The program's output in the model's next request.
pub async fn output_the_model_sees() -> String {
    let dir = tempfile::tempdir().unwrap();
    let model = Arc::new(RunsOneProgram::default());
    let (tx, mut events) = mpsc::channel(256);
    let handle = spawn(
        Settings {
            thread_id: "t".into(),
            cwd: dir.path().to_path_buf(),
            model: "test-model".into(),
            effort: None,
            host_instructions: String::new(),
            thread_instructions: String::new(),
            scratchpad: String::new(),
            global_agents_md: None,
            window: 0,
            compaction_threshold: 0.0,
            compaction_max_tokens: None,
            compaction_keep_tokens: 0,
            compaction_keep_messages: 1,
            reserved_output_tokens: 0,
            // Longer than the wait below, so the next request carries the program's
            // output, never the "still running" placeholder.
            grace: Duration::from_secs(60),
            wake_during_grace: true,
            slurp: Duration::ZERO,
            sampling_steer: SamplingSteer::Splice,
            heartbeat: Duration::from_secs(600),
            optional_skills: Vec::new(),
            read_only: false,
            web_search: None,
            release_after: None,
            code_mode: true,
        },
        History::default(),
        model.clone(),
        Arc::new(NoTools),
        Arc::new(LocalExecutor::new(dir.path().join("caps"), vec![], vec![])),
        tx,
    );
    handle
        .send(Input::User {
            id: None,
            text: "run it".into(),
            attachments: Vec::new(),
            skills: Vec::new(),
            fold_if_silent: false,
        })
        .await
        .unwrap();
    loop {
        let event = tokio::time::timeout(Duration::from_secs(30), events.recv());
        match event.await.expect("the turn must end").unwrap() {
            Event::Persist { receipt, .. }
            | Event::Held { receipt, .. }
            | Event::Folded { receipt, .. } => {
                let _ = receipt.send(Ok(()));
            }
            Event::Status(Status::Idle | Status::Stopped | Status::Failed) => break,
            _ => {}
        }
    }
    handle.kill();
    let requests = model.0.lock();
    requests
        .iter()
        .flat_map(|request| &request.input)
        .find_map(|item| match item {
            Item::FunctionCallOutput(output) if output.call_id == "program" => {
                Some(output.output.as_str().to_owned())
            }
            _ => None,
        })
        .expect("the model must be sent the program's output")
}
