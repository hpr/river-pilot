use anyhow::{Context, Result, bail};
use rusqlite::params;
use serde_json::{Value, json};
use tracing::debug;

use crate::{
    action::Actor,
    app::Core,
    message::Notice,
    model::{ItemKind, ItemState, RuntimeEvent, Thread},
    queue::{Delivery, RequestOrigin},
    store::Store,
};

const ROLL_PROMPT: &str = "This thread was rolled. Its history and scratchpad are gone. Its instructions, standing orders, watches, board items and pull requests are as they were. Read your instructions. Rebuild your situation from live state (read_thread, warp list, board list, pr_status), not from memory. Write the open loops you find to the scratchpad. Report only what needs the user.";

/// Rolls thread `id` for `actor`: ends a turn under way, clears the history
/// and scratchpad (`Store::roll`), and queues the request that has the
/// thread rebuild its situation. A thread never rolls itself, and only the
/// user rolls a thread that acts for them.
pub(crate) async fn roll(
    core: &Core,
    actor: &Actor,
    id: &str,
    note: &str,
    pressed: crate::agent::Epochs,
) -> Result<Value> {
    let state = &core.state;
    {
        let store = state.store.lock();
        let thread = store.thread(id)?;
        match actor {
            Actor::Agent(agent) | Actor::OnBehalf { agent, .. } => {
                if agent == id {
                    bail!("A thread cannot roll itself; the user or another thread rolls it");
                }
                if thread.delegate {
                    bail!("Thread {id} acts for the user, so only the user rolls it; ask the user");
                }
            }
            Actor::User | Actor::Peer(_) | Actor::RemoteControl => {}
        }
    }
    let mut expected_stops = pressed.stops;
    let mut expected_kills = pressed.kills;
    let thread = loop {
        let _delivery = state.agent.lock_delivery(id).await?;
        let busy = {
            let store = state.store.lock();
            let thread = store.thread(id)?;
            thread.status.busy() || thread.active_turn
        };
        if busy {
            drop(_delivery);
            crate::action::stop(core, id).await?;
            expected_stops += 1;
            continue;
        }
        // Fence and kill any prior session while holding `_delivery` so no
        // late event from a concurrently admitted turn can pass `kill_epoch`
        // and append stale history after the empty compaction below.
        state.agent.kill(id);
        expected_kills += 1;
        crate::agent::try_emit(
            core,
            id,
            RuntimeEvent::Compaction {
                items: Vec::new(),
                full: None,
            },
        )
        .with_context(|| format!("Clearing the history of thread {id}"))?;
        break state.store.lock().roll(id, note)?;
    };
    debug!(thread = %id, by = actor.describe(), "rolled");
    crate::agent::ui_item(
        core,
        id,
        format!("compaction-{}", uuid::Uuid::new_v4()),
        ItemKind::Compaction,
        match note.trim() {
            "" => "Rolled".to_owned(),
            note => format!("Rolled: {note}"),
        },
        ItemState::Complete,
    );
    crate::warps::emit_thread(core, &thread)?;
    let prompt = match note.trim() {
        "" => ROLL_PROMPT.to_owned(),
        note => format!("{ROLL_PROMPT}\n\nNote from whoever rolled it: {note}"),
    };
    let now = state.agent.epochs(id);
    if now.stops <= expected_stops && now.kills <= expected_kills {
        crate::queue::submit(
            core,
            id,
            prompt.clone(),
            Vec::new(),
            Vec::new(),
            Delivery::Queue,
            RequestOrigin::Scheduled {
                notice: Notice::Reminder { text: prompt },
                request: None,
            },
            now,
        )?;
    }
    Ok(json!(thread))
}

impl Store {
    pub(crate) fn staff_schema(conn: &rusqlite::Connection) -> Result<()> {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS staff_log(seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL DEFAULT(strftime('%Y-%m-%dT%H:%M:%fZ','now')), thread_id TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS staff_log_thread ON staff_log(thread_id, kind, at);",
        )?;
        Ok(())
    }

    /// Appends one row to `staff_log`, which `staff_metrics.py` reads: what
    /// a staff mechanism did to thread `thread_id`, never shown in a pane.
    pub(crate) fn staff_log(&self, thread_id: &str, kind: &str, body: &Value) -> Result<()> {
        self.conn.execute(
            "INSERT INTO staff_log(thread_id,kind,body) VALUES(?1,?2,?3)",
            params![thread_id, kind, body.to_string()],
        )?;
        Ok(())
    }

    /// `staff_log` rows of `kind` for `thread_id`, oldest first.
    pub fn staff_rows(&self, thread_id: &str, kind: &str) -> Result<Vec<Value>> {
        crate::store::rows(
            &self.conn,
            "SELECT body FROM staff_log WHERE thread_id=?1 AND kind=?2 ORDER BY seq",
            params![thread_id, kind],
        )
    }

    /// Empties thread `id`'s scratchpad, keeping the text it held and
    /// `note` in `staff_log`. The caller clears the history.
    pub fn roll(&mut self, id: &str, note: &str) -> Result<Thread> {
        self.writable(id)?;
        self.atomically("roll", |store| {
            let mut thread = store.thread(id)?;
            store.staff_log(
                id,
                "roll",
                &json!({"note": note, "scratchpad": thread.scratchpad}),
            )?;
            thread.scratchpad.clear();
            thread.scratchpad_revision += 1;
            store.save_thread(&thread)?;
            Ok(thread)
        })
    }
}
