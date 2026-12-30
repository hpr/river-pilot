//! Folding persistent threads' replies to events (`Store::folds_reply`):
//! with `backgroundReplies.fold` on, what a persistent thread writes in a
//! turn no input from the user reached is recorded as `display: background`,
//! which every client folds into the turn's work. River Pilot decides from
//! what reached the session, never from the reply's words.

use std::{path::Path, sync::Arc};

use anyhow::Result;
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    app::{Core, Events, Install, NoopPlatform, State},
    config::BackgroundReplies,
    delegation::{Caller, PeerKind, RequestState},
    message::{AnswerVia, Message, Notice},
    model::{Item, Persistence, RuntimeEvent, Status, Workspace},
    store::Store,
};

struct Quiet;

impl Events for Quiet {
    fn emit(&self, _: &str, _: Value) -> Result<()> {
        Ok(())
    }
}

fn core(store: Store, root: &Path) -> Result<Core> {
    let state = State::new(
        Install {
            root: root.into(),
            resource_dir: root.into(),
            system_config_dir: root.into(),
            version: "test".into(),
        },
        store,
        Default::default(),
        None,
    )?;
    Ok(Core::new(
        Arc::new(state),
        Arc::new(Quiet),
        Arc::new(NoopPlatform),
    ))
}

fn thread(store: &mut Store, title: &str) -> Result<String> {
    let id = Uuid::new_v4().to_string();
    store.create(
        &id,
        title,
        Workspace {
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            repository: None,
            branch: None,
            head: None,
            dirty: false,
            observed_at: String::new(),
            remote: None,
        },
    )?;
    Ok(id)
}

/// A Chief of Staff and a worker in one warp, the coordinator persistent
/// unless `persistent` is false, with `fold` as the user set it.
fn fixture(fold: bool, persistent: bool) -> Result<(tempfile::TempDir, Core, String, String)> {
    let root = tempfile::tempdir()?;
    let mut store = Store::open(root.path())?;
    let coordinator = thread(&mut store, "Chief of Staff")?;
    let worker = thread(&mut store, "Worker")?;
    let warp = store.create_warp("Staff")?;
    store.assign_warp(&coordinator, Some(&warp.id))?;
    store.assign_warp(&worker, Some(&warp.id))?;
    if persistent {
        store.set_persistent(&coordinator, Some(Persistence::new(600)))?;
    }
    let core = core(store, root.path())?;
    // As a config load or reload mirrors `background-replies.toml`.
    core.state.store.lock().background_replies = BackgroundReplies { fold };
    Ok((root, core, coordinator, worker))
}

/// The session takes queued message `message` as the next turn's input.
fn take(core: &Core, id: &str, message: &str) -> Result<()> {
    let mut store = core.state.store.lock();
    store.event(&json!({"kind":"status","threadId":id,"status":"running","turn":true}))?;
    store.event(&json!({"kind":"modelItem","threadId":id,"item":{
        "type":"message","id":message,"role":"user",
        "content":[{"type":"input_text","text":"Work"}]
    }}))?;
    Ok(())
}

/// What the user typed, taken by the session: a new turn, or a steer when
/// a turn is under way. Returns the message's id.
fn typed(core: &Core, id: &str) -> Result<String> {
    let (message, _) = core.state.store.lock().enqueue_sent(
        id,
        "How is it going?".into(),
        Vec::new(),
        Vec::new(),
        None,
        None,
    )?;
    take(core, id, &message.id)?;
    Ok(message.id)
}

/// A peer event from `from` wakes thread `id`, as `Agent::wake` does.
fn woken(core: &Core, id: &str, from: &str, kind: PeerKind) -> Result<()> {
    let mut store = core.state.store.lock();
    store.post_peer(id, from, None, kind, "Worker settled")?;
    crate::agent::prepare_peer_wake(&store, id)?.expect("peer wake");
    Ok(())
}

/// The agent writes `text` as assistant prose, recorded as the runtime
/// records it. Returns the stored item.
fn said(core: &Core, id: &str, text: &str) -> Result<Value> {
    let item_id = Uuid::new_v4().to_string();
    let item: Item = serde_json::from_value(json!({
        "id":item_id,"threadId":id,"kind":"assistant","state":"complete","text":text
    }))?;
    crate::agent::try_emit(
        core,
        id,
        RuntimeEvent::Item {
            item: Box::new(item),
        },
    )?;
    stored(core, id, &item_id)
}

fn stored(core: &Core, id: &str, item: &str) -> Result<Value> {
    let body: String = core.state.store.lock().conn.query_row(
        "SELECT body FROM items WHERE thread_id=?1 AND id=?2",
        [id, item],
        |row| row.get(0),
    )?;
    Ok(serde_json::from_str(&body)?)
}

fn idle(core: &Core, id: &str) -> Result<()> {
    crate::agent::try_emit(
        core,
        id,
        RuntimeEvent::Status {
            status: Status::Idle,
            turn: false,
            failed_on: None,
        },
    )
}

/// A first turn the user started and that has ended, so the thread is past
/// any turn an older build ran.
fn first_turn(core: &Core, id: &str) -> Result<()> {
    typed(core, id)?;
    said(core, id, "On it.")?;
    idle(core, id)
}

fn folded(item: &Value) -> bool {
    item["display"] == "background"
}

#[tokio::test]
async fn a_persistent_threads_reply_to_events_folds_only_while_the_setting_is_on() -> Result<()> {
    for fold in [true, false] {
        for case in ["message", "watch", "tick", "thread_request"] {
            let (_root, core, coordinator, worker) = fixture(fold, true)?;
            first_turn(&core, &coordinator)?;
            match case {
                "message" => woken(&core, &coordinator, &worker, PeerKind::Message)?,
                "watch" => woken(&core, &coordinator, &worker, PeerKind::Watch)?,
                "tick" => {
                    let tick = {
                        let mut store = core.state.store.lock();
                        let ticked = store.wake_requests_due("2099-06-15T16:00:00.000Z")?;
                        assert_eq!(ticked.len(), 1, "{case}");
                        store.claim_queued(&coordinator, None)?.expect("tick")
                    };
                    take(&core, &coordinator, &tick.id)?;
                }
                _ => {
                    let (request, _) = core.state.store.lock().enqueue_request(
                        &coordinator,
                        "Check the queue".into(),
                        Vec::new(),
                        Vec::new(),
                        Caller::Thread {
                            thread: worker.clone(),
                        },
                        None,
                    )?;
                    take(&core, &coordinator, &request.id)?;
                }
            }
            let progress = said(&core, &coordinator, "Reading the digest.")?;
            let reply = said(&core, &coordinator, "Nothing new needs you.")?;
            for item in [&progress, &reply] {
                assert_eq!(folded(item), fold, "fold={fold} {case}: {item}");
            }
            idle(&core, &coordinator)?;
            assert!(
                !core.state.store.lock().thread(&coordinator)?.unread,
                "fold={fold} {case}: a persistent thread's idle never marks it unread"
            );
        }
    }
    Ok(())
}

#[tokio::test]
async fn what_follows_input_from_the_user_always_shows() -> Result<()> {
    // The user's own turn, and a message they send into a turn peer events
    // started: from then on the turn shows; what came before stays folded.
    let (_root, core, coordinator, worker) = fixture(true, true)?;
    first_turn(&core, &coordinator)?;
    typed(&core, &coordinator)?;
    assert!(!folded(&said(&core, &coordinator, "Here is the status.")?));
    idle(&core, &coordinator)?;

    woken(&core, &coordinator, &worker, PeerKind::Watch)?;
    let before = said(&core, &coordinator, "Nothing new needs you.")?;
    typed(&core, &coordinator)?;
    let after = said(&core, &coordinator, "Here is what you asked.")?;
    assert!(folded(&before));
    assert!(!folded(&after));
    idle(&core, &coordinator)?;

    // A reminder and a resume are River Pilot writing for the user; another
    // thread's answer is not.
    for (message, foreground) in [
        (
            Message::Notice {
                notice: Notice::Reminder {
                    text: "Check the deploy".into(),
                },
            },
            true,
        ),
        (
            Message::Notice {
                notice: Notice::Interrupted {
                    since: "2026-12-28T00:00:00Z".into(),
                },
            },
            true,
        ),
        (
            Message::Notice {
                notice: Notice::Tick { minutes: 60 },
            },
            false,
        ),
        (
            Message::Notice {
                notice: Notice::Restart {
                    text: "River Pilot restarted".into(),
                },
            },
            false,
        ),
        (
            Message::Request {
                from: worker.clone(),
                text: "Check".into(),
            },
            false,
        ),
        (
            Message::Answer {
                question: "q".into(),
                questions: Vec::new(),
                via: AnswerVia::NeedsYou,
                from: None,
                form: None,
            },
            true,
        ),
        (
            Message::Answer {
                question: "q".into(),
                questions: Vec::new(),
                via: AnswerVia::NeedsYou,
                from: Some(worker.clone()),
                form: None,
            },
            false,
        ),
        (
            Message::Text {
                text: "Hi".into(),
                page: None,
            },
            true,
        ),
    ] {
        assert_eq!(message.foreground(), foreground, "{message:?}");
    }
    Ok(())
}

#[tokio::test]
async fn the_users_answer_brings_the_turn_out_of_the_background() -> Result<()> {
    let (_root, core, coordinator, _worker) = fixture(true, true)?;
    typed(&core, &coordinator)?;
    let question = {
        let mut store = core.state.store.lock();
        let asked = store.ask(
            &coordinator,
            json!({"questions":[{"question":"Ship it?","options":["Yes","No"],"context":"The change is ready."}]}),
        )?;
        asked[0]["questionId"].as_str().unwrap().to_owned()
    };
    idle(&core, &coordinator)?;
    assert!(
        core.state
            .store
            .lock()
            .thread(&coordinator)?
            .background_turn
    );
    {
        let mut store = core.state.store.lock();
        store.answer_question(
            &coordinator,
            &question,
            serde_json::from_value(json!({(question.clone()):{"selected":["Yes"]}}))?,
        )?;
        store.event(
            &json!({"kind":"status","threadId":coordinator,"status":"running","turn":true}),
        )?;
        let (answers, _) = store.take_answers(&coordinator, &Default::default())?;
        assert_eq!(answers.len(), 1);
    }
    assert!(!folded(&said(&core, &coordinator, "Shipping it.")?));
    Ok(())
}

#[tokio::test]
async fn notify_user_always_shows_and_still_alerts() -> Result<()> {
    let (_root, core, coordinator, worker) = fixture(true, true)?;
    first_turn(&core, &coordinator)?;
    woken(&core, &coordinator, &worker, PeerKind::Message)?;
    assert!(folded(&said(&core, &coordinator, "Reading it.")?));
    let published = crate::notify::publish(
        &core,
        &coordinator,
        None,
        json!({"message":"The deploy failed; it needs you."}),
    )?;
    assert_eq!(published["status"], "published");
    let id = published["id"].as_str().unwrap();
    let notification = stored(&core, &coordinator, id)?;
    assert_eq!(notification["notification"], true);
    assert!(!folded(&notification));
    assert!(core.state.store.lock().thread(&coordinator)?.unread);
    Ok(())
}

#[tokio::test]
async fn a_thread_that_is_not_persistent_never_folds() -> Result<()> {
    let (_root, core, coordinator, worker) = fixture(true, false)?;
    first_turn(&core, &coordinator)?;
    woken(&core, &coordinator, &worker, PeerKind::Watch)?;
    assert!(!folded(&said(&core, &coordinator, "Worker settled.")?));
    Ok(())
}

/// A coordinator whose request from the user stays open while its workers
/// run, as a Chief of Staff's does: a peer event wakes it with the request
/// still current. Its reply then answers that request only while the
/// setting is off: only then is it the request's reply (which quiet turns,
/// draft suggestions and completion alerts read) and counted in the Answers
/// tab. Idle never marks a persistent thread unread either way.
#[tokio::test]
async fn a_folded_reply_never_answers_the_users_open_request() -> Result<()> {
    for fold in [true, false] {
        let (_root, core, coordinator, worker) = fixture(fold, true)?;
        let input = typed(&core, &coordinator)?;
        core.state.store.lock().delegate(&worker, &coordinator)?;
        said(&core, &coordinator, "Started a worker.")?;
        idle(&core, &coordinator)?;
        {
            let store = core.state.store.lock();
            assert_eq!(
                store.requests(&coordinator, RequestState::Active)?.len(),
                1,
                "fold={fold}: the user's request stays open while the worker runs"
            );
        }
        woken(&core, &coordinator, &worker, PeerKind::Watch)?;
        let reply = said(&core, &coordinator, "Nothing new needs you.")?;
        crate::agent::try_emit(
            &core,
            &coordinator,
            RuntimeEvent::Reply {
                input_id: Some(input.clone()),
                item_id: reply["id"].as_str().map(str::to_owned),
            },
        )?;
        let reply = stored(&core, &coordinator, reply["id"].as_str().unwrap())?;
        assert_eq!(folded(&reply), fold, "fold={fold}: {reply}");
        assert_eq!(reply["reply"] == true, !fold, "fold={fold}: {reply}");
        assert_eq!(reply["unacked"] == true, !fold, "fold={fold}: {reply}");
        let answered = completion_reply(&core, &coordinator, &input)?;
        if fold {
            assert_eq!(answered, None, "a folded reply is not the request's reply");
        } else {
            assert_eq!(answered.as_deref(), reply["id"].as_str());
        }
        idle(&core, &coordinator)?;
        assert!(!core.state.store.lock().thread(&coordinator)?.unread);
    }
    Ok(())
}

/// The reply recorded as request `request`'s answer, if any.
fn completion_reply(core: &Core, id: &str, request: &str) -> Result<Option<String>> {
    Ok(core.state.store.lock().conn.query_row(
        "SELECT json_extract(body,'$.completionReplyId') FROM requests WHERE thread_id=?1 AND id=?2",
        [id, request],
        |row| row.get(0),
    )?)
}

/// A folded reply to another thread's request, as a captain's to its Chief
/// of Staff, still goes back to that thread as the request's result.
#[tokio::test]
async fn a_folded_reply_to_another_threads_request_still_reaches_it() -> Result<()> {
    let (_root, core, captain, caller) = fixture(true, true)?;
    first_turn(&core, &captain)?;
    let (request, _) = core.state.store.lock().enqueue_request(
        &captain,
        "Report the warp's state".into(),
        Vec::new(),
        Vec::new(),
        Caller::Thread {
            thread: caller.clone(),
        },
        None,
    )?;
    take(&core, &captain, &request.id)?;
    let reply = said(&core, &captain, "All three workers are green.")?;
    crate::agent::try_emit(
        &core,
        &captain,
        RuntimeEvent::Reply {
            input_id: Some(request.id.clone()),
            item_id: reply["id"].as_str().map(str::to_owned),
        },
    )?;
    let stored_reply = stored(&core, &captain, reply["id"].as_str().unwrap())?;
    assert!(folded(&stored_reply));
    assert_eq!(stored_reply["to"], caller);
    assert_eq!(
        completion_reply(&core, &captain, &request.id)?.as_deref(),
        reply["id"].as_str()
    );
    idle(&core, &captain)?;
    let (events, _) = core.state.store.lock().take_peers(&caller, None)?;
    assert!(
        events.iter().any(|event| event.kind == PeerKind::Result
            && event.text.contains("All three workers are green.")),
        "{events:?}"
    );
    Ok(())
}
