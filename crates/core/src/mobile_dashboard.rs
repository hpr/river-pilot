use std::collections::HashMap;

use anyhow::{Result, bail, ensure};
use parking_lot::Mutex;
use rusqlite::params;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{redact, status_board, store::Store};

pub const ROW_LIMIT: usize = 100;
pub const BYTE_LIMIT: usize = 256 * 1024;
pub const OPEN_LIMIT: usize = 1000;
/// Maximum `log` rows scanned incrementally before conservatively bumping the
/// dashboard generation and clearing cached snapshots.
const LOG_SCAN_LIMIT: i64 = 5_000;

/// What the phone asks along with a dashboard: the open PR URLs it holds
/// from every host, so `settled` can retire the stale ones.
#[derive(Default, Deserialize)]
#[serde(default)]
pub struct Args {
    pub open: Vec<String>,
}

#[derive(Clone)]
struct DashboardBase {
    prs: Vec<Value>,
    history: Vec<Value>,
    total_prs: usize,
    more_history: bool,
}

#[derive(Default)]
struct CacheState {
    initialized: bool,
    log_generation: String,
    last_log_seq: i64,
    dashboard_gen: u64,
    entries: HashMap<Option<String>, (u64, DashboardBase)>,
}

/// Process-local dashboard watermark and snapshot cache shared by mobile
/// `dashboard` RPCs and the phone feed's `river-pilot-changed` coalescer.
///
/// The watermark tracks SQLite's `log` table (`log_self.generation`, durable
/// head `max(log.seq)` / `sqlite_sequence`, and kept floor `min(log.seq) - 1`)
/// inside a single read snapshot and advances `dashboard_gen` whenever any
/// table read by `mobile_dashboard` (`threads`, `warps`, `requests`, `prs`,
/// `journal`, `human_decisions`, or `question`/request/deleted rows in `items`)
/// changed or unread log entries were pruned. `self.0` is a leaf mutex never
/// held while rebuilding a dashboard.
#[derive(Default)]
pub(crate) struct Cache(Mutex<CacheState>);

impl Cache {
    /// Returns a monotonic generation that advances whenever any table read by
    /// `mobile_dashboard` changes in `store` or unread log history was pruned.
    pub(crate) fn generation(&self, store: &Store) -> Result<u64> {
        let _snapshot = store
            .conn
            .is_autocommit()
            .then(|| store.conn.unchecked_transaction())
            .transpose()?;
        self.generation_in_snapshot(store)
    }

    fn generation_in_snapshot(&self, store: &Store) -> Result<u64> {
        let mut state = self.0.lock();
        // Keep max(seq) and min(seq) in separate scalar subqueries so SQLite
        // uses O(1) B-tree boundary seeks instead of scanning `log`.
        let (log_gen, head_seq, floor_seq): (String, i64, i64) = store
            .conn
            .prepare_cached(
                "SELECT coalesce((SELECT generation FROM log_self WHERE singleton=1), ''), \
                 coalesce((SELECT max(seq) FROM log), (SELECT seq FROM sqlite_sequence WHERE name='log'), 0), \
                 coalesce((SELECT min(seq)-1 FROM log), (SELECT seq FROM sqlite_sequence WHERE name='log'), 0)",
            )?
            .query_row([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
        if state.initialized
            && state.log_generation == log_gen
            && state.last_log_seq == head_seq
            && state.last_log_seq >= floor_seq
        {
            return Ok(state.dashboard_gen);
        }
        if !state.initialized
            || state.log_generation != log_gen
            || state.last_log_seq < floor_seq
            || head_seq < state.last_log_seq
            || head_seq - state.last_log_seq > LOG_SCAN_LIMIT
        {
            state.initialized = true;
            state.log_generation = log_gen;
            state.last_log_seq = head_seq;
            state.dashboard_gen += 1;
            state.entries.clear();
            return Ok(state.dashboard_gen);
        }
        let prev_seq = state.last_log_seq;
        let (table_changed, saw_item): (bool, bool) = store
            .conn
            .prepare_cached(
                "SELECT \
                 EXISTS(SELECT 1 FROM log WHERE seq>?1 AND seq<=?2 AND tbl IN ('threads','warps','requests','prs','journal','human_decisions')), \
                 EXISTS(SELECT 1 FROM log WHERE seq>?1 AND seq<=?2 AND tbl='items')",
            )?
            .query_row(params![prev_seq, head_seq], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })?;
        let item_changed = if !table_changed && saw_item {
            store
                .conn
                .prepare_cached(
                    "SELECT EXISTS( \
                        SELECT 1 FROM log l \
                        LEFT JOIN items i ON i.thread_id=l.thread_id AND i.id=json_extract(l.key,'$[1]') \
                        WHERE l.seq>?1 AND l.seq<=?2 AND l.tbl='items' \
                          AND (i.id IS NULL \
                               OR json_extract(i.body,'$.kind')='question' \
                               OR EXISTS(SELECT 1 FROM requests r WHERE r.thread_id=i.thread_id AND r.id=i.id)) \
                    )",
                )?
                .query_row(params![prev_seq, head_seq], |row| row.get::<_, bool>(0))?
        } else {
            false
        };
        state.last_log_seq = head_seq;
        if table_changed || item_changed {
            state.dashboard_gen += 1;
            state.entries.clear();
        }
        Ok(state.dashboard_gen)
    }

    pub(crate) fn read(&self, store: &Store, args: Args) -> Result<Value> {
        self.read_for_host(store, None, args)
    }

    pub(crate) fn read_for_host(
        &self,
        store: &Store,
        host_filter: Option<&str>,
        args: Args,
    ) -> Result<Value> {
        let open = normalize_open(args.open)?;
        let _snapshot = store
            .conn
            .is_autocommit()
            .then(|| store.conn.unchecked_transaction())
            .transpose()?;
        let generation = self.generation_in_snapshot(store)?;
        let key = host_filter.map(str::to_owned);
        let cached = self
            .0
            .lock()
            .entries
            .get(&key)
            .filter(|(entry_gen, _)| *entry_gen == generation)
            .map(|(_, base)| base.clone());
        let base = match cached {
            Some(base) => base,
            None => {
                let base = build_base(store, host_filter)?;
                let mut state = self.0.lock();
                if state.dashboard_gen == generation {
                    state.entries.insert(key, (generation, base.clone()));
                }
                base
            }
        };
        let settled = status_board::settled(&store.conn, Some(open.as_slice()))?;
        cap_dashboard_result(
            json!({
                "prs": base.prs,
                "history": base.history,
                "settled": settled,
                "totalPRs": base.total_prs,
                "moreHistory": base.more_history,
                "truncated": false,
            }),
            open.len(),
        )
    }
}

/// This host's open PRs and recent history for the phone, plus `settled`:
/// `[url, lastCheckedAt]` for each of `args.open` that this host saw leave
/// the open state, the contract `status_board::stats` gives linked hosts.
pub fn read(store: &Store, args: Args) -> Result<Value> {
    read_for_host(store, None, args)
}

/// Reads a mobile dashboard from `store`, optionally scoped strictly to
/// replicated rows owned by `host_filter` (used for offline personal peer
/// fallback).
pub(crate) fn read_for_host(store: &Store, host_filter: Option<&str>, args: Args) -> Result<Value> {
    let open = normalize_open(args.open)?;
    let settled = status_board::settled(&store.conn, Some(open.as_slice()))?;
    let base = build_base(store, host_filter)?;
    cap_dashboard_result(
        json!({
            "prs": base.prs,
            "history": base.history,
            "settled": settled,
            "totalPRs": base.total_prs,
            "moreHistory": base.more_history,
            "truncated": false,
        }),
        open.len(),
    )
}

fn build_base(store: &Store, host_filter: Option<&str>) -> Result<DashboardBase> {
    let threads: HashMap<String, (Value, Value)> = store.with_threads(|threads| {
        threads
            .iter()
            .filter(|thread| !thread.deleted)
            .filter(|thread| host_filter.is_none_or(|target| thread.host == target))
            .map(|thread| (thread.id.clone(), (json!(thread.host), json!(thread.title))))
            .collect()
    })?;
    let index = store.open_pr_index()?;
    let mut prs = Vec::new();
    let mut total_prs = 0;
    for pr in index["prs"].as_array().into_iter().flatten() {
        let Some((thread_host, thread_title)) =
            pr["threadId"].as_str().and_then(|id| threads.get(id))
        else {
            continue;
        };
        total_prs += 1;
        if prs.len() < ROW_LIMIT {
            prs.push(format_pr_row(pr, thread_host, thread_title));
        }
    }
    let page_host = host_filter.unwrap_or(&store.host);
    let page = status_board::client_page(&store.conn, page_host, ROW_LIMIT)?;
    let history: Vec<Value> = page["events"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|event| {
            let id = event["recordThreadId"].as_str()?;
            let (thread_host, thread_title) = threads.get(id)?;
            Some(format_history_event(event, id, thread_host, thread_title))
        })
        .collect();
    Ok(DashboardBase {
        prs,
        history,
        total_prs,
        more_history: !page["before"].is_null(),
    })
}

pub(crate) fn normalize_open(mut open: Vec<String>) -> Result<Vec<String>> {
    open.sort();
    open.dedup();
    ensure!(
        open.len() <= OPEN_LIMIT,
        "The dashboard call asked to settle {} PR URLs; one call settles at most {OPEN_LIMIT}",
        open.len()
    );
    Ok(open)
}

/// Formats a live `pr_index` (`openOnly: true`) and `status_activity`
/// (`local: true`) reply from a connected personal peer into a mobile
/// dashboard response, keeping only threads positively owned by `peer_host`.
pub(crate) fn format_peer_dashboard(
    peer_host: &str,
    pr_index: &Value,
    status_activity: &Value,
    open_len: usize,
    is_owned: impl Fn(&str) -> bool,
) -> Result<Value> {
    let titles: HashMap<&str, &Value> = pr_index["threads"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|row| {
            let id = row["id"].as_str().filter(|id| is_owned(id))?;
            Some((id, &row["title"]))
        })
        .collect();
    let host_val = json!(peer_host);
    let mut prs = Vec::new();
    let mut total_prs = 0;
    for pr in pr_index["prs"].as_array().into_iter().flatten() {
        let Some(tid) = pr["threadId"].as_str().filter(|tid| is_owned(tid)) else {
            continue;
        };
        if pr["via"]
            .as_str()
            .filter(|via| !via.is_empty())
            .is_some_and(|via| !is_owned(via))
        {
            continue;
        }
        let Some(title) = titles.get(tid) else {
            continue;
        };
        total_prs += 1;
        if prs.len() < ROW_LIMIT {
            prs.push(format_pr_row(pr, &host_val, title));
        }
    }
    let history: Vec<Value> = status_activity["events"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|event| {
            let id = event["recordThreadId"].as_str()?;
            if !is_owned(id) {
                return None;
            }
            let title = event["parts"]
                .as_array()
                .and_then(|parts| {
                    parts
                        .iter()
                        .find(|p| p["kind"] == "thread" && p["threadId"].as_str() == Some(id))
                        .map(|p| &p["title"])
                })
                .or_else(|| titles.get(id).copied())
                .unwrap_or(&Value::Null);
            Some(format_history_event(event, id, &host_val, title))
        })
        .collect();
    let settled = status_activity
        .pointer("/stats/details/settled")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    cap_dashboard_result(
        json!({
            "prs": prs,
            "history": history,
            "settled": settled,
            "totalPRs": total_prs,
            "moreHistory": !status_activity["before"].is_null(),
            "truncated": false,
        }),
        open_len,
    )
}

/// The most checks a dashboard row lists for one pull request.
const PR_ROW_CHECKS: usize = 60;

fn format_pr_row(pr: &Value, thread_host: &Value, thread_title: &Value) -> Value {
    // The phone lists each check and opens a failed one's log; a row stays
    // small, so only the first `PR_ROW_CHECKS` go, failures first.
    let mut checks: Vec<&Value> = pr["checkDetails"]
        .as_array()
        .into_iter()
        .flatten()
        .collect();
    checks.sort_by_key(|check| match check["state"].as_str() {
        Some("failed") => 0,
        Some("pending") => 1,
        _ => 2,
    });
    let checks: Vec<Value> = checks
        .into_iter()
        .take(PR_ROW_CHECKS)
        .map(|check| {
            json!({
                "name": clipped(&check["name"], 200), "state": check["state"],
                "link": check["link"], "required": check["required"],
            })
        })
        .collect();
    json!({
        "checkDetails": checks,
        "id": pr["id"], "url": pr["url"], "number": pr["number"],
        "threadId": pr["threadId"], "threadHost": thread_host, "threadTitle": clipped(thread_title, 240),
        "title": clipped(&pr["title"], 500), "state": pr["state"],
        "isDraft": pr["isDraft"], "checks": pr["checks"],
        "mergeable": if pr["mergeStateStatus"] == "DIRTY" { "CONFLICTING" } else { pr["mergeable"].as_str().unwrap_or("UNKNOWN") },
        "checkUnavailable": pr["error"].as_str().is_some_and(|e| !e.is_empty())
            || pr["requiredChecksError"].as_str().is_some_and(|e| !e.is_empty()),
        "reviewDecision": pr["reviewDecision"], "mergeQueue": pr["mergeQueue"]["state"],
        "autoMerge": pr["autoMerge"].is_object(), "lastCheckedAt": pr["lastCheckedAt"],
    })
}

fn format_history_event(
    event: &Value,
    thread_id: &str,
    thread_host: &Value,
    thread_title: &Value,
) -> Value {
    let text = event["parts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|part| part["title"].as_str().or(part["label"].as_str()))
        .collect::<Vec<_>>()
        .join(" ");
    let event_id = if matches!(
        event["kind"].as_str(),
        Some("pr_open" | "pr_merge" | "merge")
    ) {
        event["parts"]
            .as_array()
            .and_then(|parts| parts.iter().find_map(|part| part["url"].as_str()))
            .map(|url| {
                json!(format!(
                    "pr:{url}:{}:{}",
                    event["kind"].as_str().unwrap_or_default(),
                    event["at"].as_str().unwrap_or_default()
                ))
            })
            .unwrap_or_else(|| event["id"].clone())
    } else {
        event["id"].clone()
    };
    json!({
        "id": event_id, "threadId": thread_id, "threadHost": thread_host, "threadTitle": clipped(thread_title, 240),
        "at": event["at"], "kind": event["kind"], "text": clipped(&json!(text), 1000),
    })
}

fn cap_dashboard_result(mut result: Value, open_len: usize) -> Result<Value> {
    redact::value(&mut result);
    let mut bytes = serde_json::to_vec(&result)?.len();
    while bytes > BYTE_LIMIT {
        result["truncated"] = json!(true);
        let Some(key) = ["history", "prs"]
            .into_iter()
            .find(|key| result[*key].as_array().is_some_and(|rows| !rows.is_empty()))
        else {
            bail!(
                "The dashboard's {} settled PRs for {} asked URLs take {bytes} bytes, over the {BYTE_LIMIT}-byte response limit",
                result["settled"].as_array().map_or(0, Vec::len),
                open_len
            );
        };
        if key == "history" {
            result["moreHistory"] = json!(true);
        }
        let Some(row) = result[key].as_array_mut().and_then(Vec::pop) else {
            break;
        };
        bytes = bytes.saturating_sub(serde_json::to_vec(&row)?.len());
    }
    Ok(result)
}

fn clipped(value: &Value, limit: usize) -> String {
    let text = value.as_str().unwrap_or_default();
    let redacted = redact::text(text);
    redacted
        .as_deref()
        .unwrap_or(text)
        .chars()
        .take(limit)
        .collect()
}
