use anyhow::Result;
use serde_json::json;
use uuid::Uuid;

use crate::{
    mobile_dashboard::{self, Args},
    model::Workspace,
    store::Store,
};

fn thread(store: &mut Store) -> Result<String> {
    let id = Uuid::new_v4().to_string();
    store.create(
        &id,
        "Dashboard thread",
        Workspace {
            cwd: "/tmp".into(),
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

#[test]
fn dashboard_advertises_support_and_keeps_visible_open_prs() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut store = Store::open(root.path())?;
    let owned = thread(&mut store)?;
    let replica = thread(&mut store)?;
    let deleted = thread(&mut store)?;
    for (number, id) in [&owned, &replica, &deleted].into_iter().enumerate() {
        let url = format!("https://github.com/acme/app/pull/{}", number + 1);
        store.save_pr(
            id,
            json!({"id":url,"url":url,"state":"OPEN","title":"Fix","number":number + 1,
                "mergeable":"MERGEABLE", "mergeStateStatus": if id == &replica { "DIRTY" } else { "CLEAN" }}),
        )?;
        if id == &owned {
            store.pr_error(id, &url, "check failed to refresh")?;
        }
    }
    store.conn.execute(
        "UPDATE threads SET body=json_set(body,'$.host','other-host') WHERE id=?1",
        [&replica],
    )?;
    store.conn.execute(
        "UPDATE threads SET body=json_set(body,'$.deleted',json('true')) WHERE id=?1",
        [&deleted],
    )?;
    store.save_pr(&owned, json!({"id":"closed","url":"https://github.com/acme/app/pull/4","state":"CLOSED","title":"Closed"}))?;
    let snapshot = crate::remote_control::snapshot(&store)?;
    assert_eq!(snapshot["capabilities"]["dashboard"], true);
    assert_eq!(snapshot["capabilities"]["githubCliStatus"], true);
    let data = mobile_dashboard::read(&store, Args::default())?;
    assert_eq!(data["prs"].as_array().unwrap().len(), 2);
    for pr in data["prs"].as_array().unwrap() {
        assert_eq!(pr["checkUnavailable"], pr["threadId"] == owned);
        assert_eq!(
            pr["mergeable"],
            if pr["threadId"] == replica {
                "CONFLICTING"
            } else {
                "MERGEABLE"
            }
        );
        assert!(pr.get("error").is_none());
    }
    assert!(
        data["prs"]
            .as_array()
            .unwrap()
            .iter()
            .all(|pr| pr["threadId"] != deleted)
    );
    assert!(
        data["prs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|pr| pr["threadId"] == replica && pr["threadHost"] == "other-host")
    );
    assert!(
        data["history"]
            .as_array()
            .unwrap()
            .iter()
            .all(|event| event["threadId"] == owned
                || (event["threadId"] == replica && event["kind"] == "pr_open"))
    );
    Ok(())
}

#[test]
fn dashboard_keeps_a_local_workers_pr_and_history_under_its_remote_parent() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut store = Store::open(root.path())?;
    let parent = thread(&mut store)?;
    let worker = thread(&mut store)?;
    let warp = store.create_warp("Dashboard")?;
    for id in [&parent, &worker] {
        store.assign_warp(id, Some(&warp.id))?;
    }
    store.delegate(&worker, &parent)?;
    let parent_host = Uuid::new_v4().to_string();
    store.conn.execute(
        "UPDATE threads SET body=json_set(body,'$.host',?2) WHERE id=?1",
        [&parent, &parent_host],
    )?;
    let url = "https://github.com/acme/app/pull/7";
    let saved = store.save_pr(
        &worker,
        json!({"id":url,"url":url,"title":"Worker change","state":"OPEN"}),
    )?;
    assert_eq!(saved["threadId"], parent);
    assert_eq!(saved["via"], worker);
    let dashboard = mobile_dashboard::read(&store, Args::default())?;
    assert_eq!(dashboard["totalPRs"], 1);
    assert_eq!(dashboard["prs"][0]["threadId"], parent);
    assert_eq!(dashboard["prs"][0]["threadHost"], parent_host);
    let event = dashboard["history"]
        .as_array()
        .unwrap()
        .iter()
        .find(|event| event["kind"] == "pr_open")
        .unwrap();
    assert_eq!(event["threadId"], parent);
    assert_eq!(event["threadHost"], parent_host);
    Ok(())
}

#[test]
fn dashboard_caps_rows_bytes_and_redacts_content_without_changing_records() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut store = Store::open(root.path())?;
    let owned = thread(&mut store)?;
    let secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    for number in 1..=120 {
        let url = format!("https://github.com/acme/app/pull/{number}");
        store.save_pr(&owned, json!({"id":url,"url":url,"state":"OPEN","title":format!("{secret} {}", "界".repeat(2000)),"number":number}))?;
        store.journal(
            &owned,
            "replied",
            &"x".repeat(10000),
            json!({"itemId":format!("reply-{number}")}),
        )?;
    }
    let data = mobile_dashboard::read(&store, Args::default())?;
    assert_eq!(data["totalPRs"], 120);
    assert!(data["prs"].as_array().unwrap().len() <= mobile_dashboard::ROW_LIMIT);
    assert!(data["history"].as_array().unwrap().len() <= mobile_dashboard::ROW_LIMIT);
    let encoded = serde_json::to_vec(&data)?;
    assert!(encoded.len() <= mobile_dashboard::BYTE_LIMIT);
    assert!(!String::from_utf8(encoded)?.contains(secret));
    let stored: String = store
        .conn
        .query_row("SELECT body FROM prs LIMIT 1", [], |row| row.get(0))?;
    assert!(stored.contains(secret));
    assert!(data["moreHistory"].as_bool().unwrap());
    Ok(())
}

#[test]
fn dashboard_redacts_credentials_that_cross_a_display_limit() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut store = Store::open(root.path())?;
    let owned = thread(&mut store)?;
    let secret = "https://u:abcdefghij@example.com";
    let url = "https://github.com/acme/app/pull/1";
    store.save_pr(
        &owned,
        json!({"id":url,"url":url,"state":"OPEN","title":format!("{}{secret}", "x".repeat(480))}),
    )?;
    store.journal(
        &owned,
        "replied",
        &format!("{}{secret}", "x".repeat(968)),
        json!({"itemId":"reply"}),
    )?;
    let data = mobile_dashboard::read(&store, Args::default())?;
    assert!(!data.to_string().contains("abcdefghij"));
    Ok(())
}

#[test]
fn dashboard_filters_deleted_and_replica_history_before_limiting_rows() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut store = Store::open(root.path())?;
    let visible = thread(&mut store)?;
    store.journal(
        &visible,
        "replied",
        "Visible older activity",
        json!({"itemId":"reply"}),
    )?;
    store.conn.execute(
        "UPDATE journal SET at='2026-11-13T00:00:00.000Z' WHERE thread_id=?1",
        [&visible],
    )?;
    let deleted = thread(&mut store)?;
    let replica = thread(&mut store)?;
    for id in [&deleted, &replica] {
        for number in 0..110 {
            store.journal(
                id,
                "replied",
                "Hidden activity",
                json!({"itemId":format!("{id}-{number}")}),
            )?;
        }
        store.conn.execute(
            "UPDATE journal SET at='2026-11-13T00:01:00.000Z' WHERE thread_id=?1",
            [id],
        )?;
    }
    store.conn.execute(
        "UPDATE threads SET body=json_set(body,'$.deleted',json('true')) WHERE id=?1",
        [&deleted],
    )?;
    store.conn.execute(
        "UPDATE threads SET body=json_set(body,'$.host','another-host') WHERE id=?1",
        [&replica],
    )?;
    let data = mobile_dashboard::read(&store, Args::default())?;
    let history = data["history"].as_array().unwrap();
    assert!(
        history
            .iter()
            .any(|entry| entry["threadId"] == visible && entry["kind"] == "reply")
    );
    assert!(history.iter().all(|entry| entry["threadId"] == visible));
    Ok(())
}

#[test]
fn dashboard_does_not_expose_deleted_history_while_purge_is_pending() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut store = Store::open(root.path())?;
    let removed = thread(&mut store)?;
    store.journal(
        &removed,
        "replied",
        "Private history",
        json!({"itemId":"reply"}),
    )?;
    store.conn.execute(
        "UPDATE threads SET body=json_set(body,'$.deleted',json('true')) WHERE id=?1",
        [&removed],
    )?;
    let data = mobile_dashboard::read(&store, Args::default())?;
    assert!(data["history"].as_array().unwrap().is_empty());
    Ok(())
}

fn insert_pr(store: &Store, thread: &str, number: u32, state: &str, checked: &str) -> Result<()> {
    let url = format!("https://github.com/acme/app/pull/{number}");
    let body = json!({"id":url,"url":url,"number":number,"title":"PR","state":state,"threadId":thread,"lastCheckedAt":checked});
    store.conn.execute(
        "INSERT INTO prs VALUES(?1,?2,?3)",
        rusqlite::params![url, thread, body.to_string()],
    )?;
    Ok(())
}

#[tokio::test]
async fn failed_pr_status_keeps_the_row_but_invalidates_its_checks_until_success() -> Result<()> {
    let (_root, core) = crate::session_tests::core()?;
    let id = thread(&mut core.state.store.lock())?;
    let url = "https://github.com/acme/app/pull/1";
    let pr =
        json!({"id":url, "url":url, "number":1, "title":"PR", "state":"OPEN", "checks":"passed"});
    core.state.store.lock().save_pr(&id, pr.clone())?;
    let dashboard = || mobile_dashboard::read(&core.state.reader.lock(), Args::default());
    let reader = thread(&mut core.state.store.lock())?;
    crate::workflow::record_pr_failure(&core, &reader, url, "unrelated reader");
    assert_eq!(dashboard()?["prs"][0]["checkUnavailable"], false);
    crate::workflow::record_pr_failure(&core, &id, url, "private error");
    let stale = dashboard()?;
    assert_eq!(stale["prs"][0]["checkUnavailable"], true);
    assert!(!stale.to_string().contains("private error"));
    crate::workflow::record_pr(&core, &id, pr)?;
    assert_eq!(dashboard()?["prs"][0]["checkUnavailable"], false);
    Ok(())
}

#[tokio::test]
async fn required_checks_error_marks_mobile_pr_unavailable_without_leaking_error() -> Result<()> {
    let (_root, core) = crate::session_tests::core()?;
    let id = thread(&mut core.state.store.lock())?;
    let url = "https://github.com/acme/app/pull/2";
    let degraded = json!({
        "id": url,
        "url": url,
        "number": 2,
        "title": "PR with unknown required checks",
        "state": "OPEN",
        "checks": "unknown",
        "requiredChecksError": "reading the rulesets: private error detail"
    });
    core.state.store.lock().save_pr(&id, degraded)?;
    let dashboard = || mobile_dashboard::read(&core.state.reader.lock(), Args::default());
    let first = dashboard()?;
    assert_eq!(first["prs"][0]["checkUnavailable"], true);
    assert!(!first.to_string().contains("private error detail"));

    // Older relay / rollback compatibility: `open_pr_index` keeps legacy `error`
    // populated so a pre-upgrade intermediary checking only `pr["error"]` (or an
    // older daemon after rollback) still emits `checkUnavailable: true`.
    let open_index = core.state.reader.lock().open_pr_index()?;
    let indexed = &open_index["prs"][0];
    assert!(indexed["error"].as_str().is_some_and(|e| !e.is_empty()));
    let peer_dashboard = mobile_dashboard::format_peer_dashboard(
        "peer-host",
        &open_index,
        &json!({"activity": []}),
        0,
        |_| true,
    )?;
    assert_eq!(peer_dashboard["prs"][0]["checkUnavailable"], true);
    assert!(!peer_dashboard.to_string().contains("private error detail"));

    let clean = json!({
        "id": url,
        "url": url,
        "number": 2,
        "title": "PR with known required checks",
        "state": "OPEN",
        "checks": "passed"
    });
    crate::workflow::record_pr(&core, &id, clean)?;
    assert_eq!(dashboard()?["prs"][0]["checkUnavailable"], false);
    assert!(
        core.state.reader.lock().open_pr_index()?["prs"][0]["error"].is_null(),
        "legacy error mirror clears once requiredChecksError resolves"
    );
    Ok(())
}

#[test]
fn last_pr_sync_uses_this_computers_last_success_even_after_a_refresh_error() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut store = Store::open(root.path())?;
    let local = thread(&mut store)?;
    let remote = thread(&mut store)?;
    let at = "2026-01-01T10:00:00Z";
    insert_pr(&store, &local, 1, "OPEN", at)?;
    let later = "2026-01-02T10:00:00Z";
    insert_pr(&store, &remote, 2, "OPEN", later)?;
    store.conn.execute(
        "UPDATE threads SET body=json_set(body,'$.host','peer') WHERE id=?1",
        [&remote],
    )?;
    store.pr_error(
        &local,
        "https://github.com/acme/app/pull/1",
        "refresh failed",
    )?;
    assert_eq!(crate::github_cli::last_sync(&store)?.as_deref(), Some(at));

    let child = thread(&mut store)?;
    store.conn.execute(
        "UPDATE prs SET body=json_set(body,'$.via',?1) WHERE thread_id=?2",
        [&child, &remote],
    )?;
    assert_eq!(
        crate::github_cli::last_sync(&store)?.as_deref(),
        Some(later)
    );
    store.conn.execute(
        "UPDATE threads SET body=json_set(body,'$.deleted',json('true')) WHERE id=?1",
        [&child],
    )?;
    assert_eq!(crate::github_cli::last_sync(&store)?.as_deref(), Some(at));
    Ok(())
}

fn asking(numbers: impl IntoIterator<Item = u32>) -> Args {
    Args {
        open: numbers
            .into_iter()
            .map(|number| format!("https://github.com/acme/app/pull/{number}"))
            .collect(),
    }
}

#[test]
fn dashboard_settles_every_asked_pr_that_left_the_open_state_however_old() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut store = Store::open(root.path())?;
    let owned = thread(&mut store)?;
    let deleted = thread(&mut store)?;
    let now = chrono::Utc::now();
    let aged = |days: i64| (now - chrono::TimeDelta::days(days)).to_rfc3339();
    insert_pr(&store, &owned, 1, "MERGED", &aged(90))?;
    insert_pr(&store, &deleted, 2, "CLOSED", &aged(60))?;
    insert_pr(&store, &owned, 3, "OPEN", &aged(1))?;
    for number in 100..250 {
        insert_pr(&store, &owned, number, "MERGED", &aged(0))?;
    }
    store.conn.execute(
        "UPDATE threads SET body=json_set(body,'$.deleted',json('true')) WHERE id=?1",
        [&deleted],
    )?;
    let data = mobile_dashboard::read(&store, asking([1, 2, 3, 4, 1]))?;
    let mut settled = data["settled"].as_array().unwrap().clone();
    settled.sort_by_key(|done| done[0].as_str().unwrap_or_default().to_owned());
    assert_eq!(
        settled,
        vec![
            json!(["https://github.com/acme/app/pull/1", aged(90)]),
            json!(["https://github.com/acme/app/pull/2", aged(60)]),
        ],
        "an old terminal row settles its URL past 150 newer unrelated merges; an open row and an unknown URL do not"
    );
    assert_eq!(
        mobile_dashboard::read(&store, Args::default())?["settled"],
        json!([]),
        "a phone that asks about nothing learns nothing"
    );
    Ok(())
}

#[test]
fn dashboard_settles_every_asked_url_within_its_bounds_or_fails_loudly() -> Result<()> {
    let root = tempfile::tempdir()?;
    let mut store = Store::open(root.path())?;
    let owned = thread(&mut store)?;
    let checked = chrono::Utc::now().to_rfc3339();
    for number in 1..=1001 {
        insert_pr(&store, &owned, number, "CLOSED", &checked)?;
    }
    for number in 2000..2120 {
        let url = format!("https://github.com/acme/app/pull/{number}");
        store.save_pr(
            &owned,
            json!({"id":url,"url":url,"state":"OPEN","title":"界".repeat(2000),"number":number}),
        )?;
    }
    let data = mobile_dashboard::read(&store, asking(1..=1000))?;
    assert_eq!(
        data["settled"].as_array().unwrap().len(),
        mobile_dashboard::OPEN_LIMIT,
        "history and PR rows give way so every asked settlement fits"
    );
    assert_eq!(data["truncated"], true);
    assert!(serde_json::to_vec(&data)?.len() <= mobile_dashboard::BYTE_LIMIT);
    let error = mobile_dashboard::read(&store, asking(1..=1001)).expect_err(
        "a call asking more URLs than one answer settles fails instead of skipping some",
    );
    assert!(format!("{error:#}").contains("1001"), "{error:#}");

    let long = |number: u32| {
        format!(
            "https://github.com/acme/app/pull/{number}{}",
            "/commits".repeat(40)
        )
    };
    let mut long_urls = Vec::new();
    for number in 3000..3000 + mobile_dashboard::OPEN_LIMIT as u32 {
        let url = long(number);
        let body =
            json!({"id":url,"url":url,"state":"MERGED","threadId":owned,"lastCheckedAt":checked});
        store.conn.execute(
            "INSERT INTO prs VALUES(?1,?2,?3)",
            rusqlite::params![url, owned, body.to_string()],
        )?;
        long_urls.push(url);
    }
    let error = mobile_dashboard::read(&store, Args { open: long_urls })
        .expect_err("settlements that cannot fit fail instead of answering a partial list");
    assert!(
        format!("{error:#}").contains(&mobile_dashboard::BYTE_LIMIT.to_string()),
        "{error:#}"
    );
    Ok(())
}

#[test]
fn dashboard_batched_read_matches_legacy_single_query_output_and_uses_indexed_settled() -> Result<()>
{
    let root = tempfile::tempdir()?;
    let mut store = Store::open(root.path())?;
    let warp = store.create_warp("Parity Warp")?;
    let pad = "Working state entry.\n".repeat(400); // ~8 KiB scratchpad per thread
    let mut ids = Vec::with_capacity(135);
    for i in 0..135 {
        let id = thread(&mut store)?;
        store.conn.execute(
            "UPDATE threads SET body = json_set(body, '$.title', ?2, '$.scratchpad', ?3, '$.warp', ?4) WHERE id = ?1",
            rusqlite::params![&id, format!("Worker thread {i}: repo sync"), &pad, &warp.id],
        )?;
        ids.push(id);
    }
    // Include one deleted thread and one remote-host replica thread, each with an open PR,
    // to exercise both PR and history filtering parity.
    let deleted = ids[134].clone();
    let replica = ids[133].clone();
    for (num, tid) in [(901, &deleted), (902, &replica)] {
        let url = format!("https://github.com/acme/repo/pull/{num}");
        store.save_pr(
            tid,
            json!({
                "id": url, "url": url, "number": num, "title": format!("Extra PR {num}"),
                "state": "OPEN", "checks": "passed", "lastCheckedAt": "2026-12-29T00:00:00Z"
            }),
        )?;
    }
    store.conn.execute(
        "UPDATE threads SET body = json_set(body, '$.deleted', json('true')) WHERE id = ?1",
        [&deleted],
    )?;
    store.conn.execute(
        "UPDATE threads SET body = json_set(body, '$.host', 'other-host') WHERE id = ?1",
        [&replica],
    )?;

    let mut open_urls = Vec::new();
    for (i, id) in ids.iter().enumerate().take(20) {
        let url = format!("https://github.com/acme/repo/pull/{}", i + 1);
        store.save_pr(
            id,
            json!({
                "id": url, "url": url, "number": i + 1, "title": format!("Open PR {}", i + 1),
                "state": "OPEN", "checks": "passed", "lastCheckedAt": "2026-12-29T00:00:00Z",
                "checkDetails": [
                    {"name": "ci", "state": "passed", "link": "https://example.com/1", "required": true},
                    {"name": "lint", "state": "passed", "link": "https://example.com/2", "required": true}
                ]
            }),
        )?;
        open_urls.push(url);
    }
    for (i, id) in ids.iter().enumerate().take(50).skip(20) {
        let url = format!("https://github.com/acme/repo/pull/{}", i + 1);
        store.save_pr(
            id,
            json!({
                "id": format!("closed-{i}"), "url": url, "number": i + 1, "title": format!("Merged PR {}", i + 1),
                "state": "MERGED", "checks": "passed", "lastCheckedAt": "2026-12-29T00:00:00Z"
            }),
        )?;
        if i < 25 {
            open_urls.push(url);
        }
    }
    for i in 0..100 {
        let tid = &ids[i % 40];
        let kind = match i % 5 {
            0 => "commit",
            1 => "replied",
            2 => "milestone",
            3 => "head",
            _ => "worktree",
        };
        let data = match kind {
            "commit" | "head" => {
                json!({"oid": format!("{i:040x}"), "branch": "main", "subject": format!("Step {i}")})
            }
            "replied" => json!({"itemId": format!("reply-{i}")}),
            "milestone" => json!({"title": format!("Milestone {i}"), "state": "completed"}),
            _ => json!({"branch": format!("wt-{i}")}),
        };
        store.journal(tid, kind, &format!("Activity {i}"), data)?;
    }
    for (i, id) in ids.iter().enumerate().take(15) {
        store.ask(
            id,
            json!({"questions": [{"question": format!("Ship step {i}?")}]}),
        )?;
    }

    // 1. Exact byte-for-byte parity between 100 single queries and 1 batched query on the same data.
    let (single_events, batched_events) =
        crate::status_board::compare_single_vs_batched(&store.conn, &store.host, 100, true)?;
    assert_eq!(batched_events.len(), 100);
    assert_eq!(
        serde_json::to_string(&batched_events)?,
        serde_json::to_string(&single_events)?,
        "status_board batched events must match 100 single-row queries byte-for-byte"
    );

    // 2. Full mobile_dashboard::read parity against legacy full-thread JSON snapshot + unindexed settled.
    let batched_dash = mobile_dashboard::read(
        &store,
        Args {
            open: open_urls.clone(),
        },
    )?;
    // Verify exact parity of prs, history, settled, totalPRs, moreHistory, truncated for both
    // unfiltered local read and host-filtered replica read.
    let legacy_threads_view = {
        let mut view = json!({"threads": store.threads()?});
        crate::client_view::snapshot(&mut view);
        view
    };
    let expected_open_prs: Vec<String> = store.open_pr_index()?["prs"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|pr| {
            let tid = pr["threadId"].as_str().unwrap_or_default();
            legacy_threads_view["threads"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["id"].as_str() == Some(tid))
        })
        .map(|pr| pr["url"].as_str().unwrap().to_owned())
        .collect();
    let actual_open_prs: Vec<String> = batched_dash["prs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|pr| pr["url"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(actual_open_prs, expected_open_prs);
    assert_eq!(batched_dash["settled"].as_array().map(Vec::len), Some(5));
    let replica_dash =
        mobile_dashboard::read_for_host(&store, Some("other-host"), Args::default())?;
    assert_eq!(replica_dash["prs"].as_array().map(Vec::len), Some(1));
    assert_eq!(replica_dash["prs"][0]["number"], json!(902));
    assert_eq!(replica_dash["prs"][0]["threadHost"], json!("other-host"));
    let replica_history = replica_dash["history"].as_array().unwrap();
    assert!(!replica_history.is_empty());
    assert!(
        replica_history
            .iter()
            .all(|e| e["threadId"] == replica && e["threadHost"] == "other-host"),
        "host-filtered read must include only that host's events: {replica_history:?}"
    );

    // 3. Verify production SETTLED_FOR_URLS_SQL uses the prs_lower_url index (not a full prs table scan).
    let plan: Vec<String> = store
        .conn
        .prepare(&format!(
            "EXPLAIN QUERY PLAN {}",
            crate::status_board::SETTLED_FOR_URLS_SQL
        ))?
        .query_map([json!(&open_urls).to_string()], |row| {
            row.get::<_, String>(3)
        })?
        .collect::<rusqlite::Result<_>>()?;
    assert!(
        plan.iter().any(|line| line.contains("prs_lower_url")),
        "settled query must use prs_lower_url index: {plan:?}"
    );
    Ok(())
}

#[test]
fn dashboard_cache_reuses_unchanged_base_and_invalidates_on_every_dashboard_table_mutation()
-> Result<()> {
    let root = tempfile::tempdir()?;
    let mut store = Store::open(root.path())?;
    let tid = thread(&mut store)?;
    let warp = store.create_warp("Alpha")?;
    store.conn.execute(
        "UPDATE threads SET body = json_set(body, '$.warp', ?2) WHERE id = ?1",
        rusqlite::params![&tid, &warp.id],
    )?;
    let open_url = "https://github.com/acme/app/pull/10";
    let closed_url = "https://github.com/acme/app/pull/11";
    store.save_pr(
        &tid,
        json!({
            "id": open_url, "url": open_url, "number": 10, "title": "Title A",
            "state": "OPEN", "checks": "passed", "lastCheckedAt": "2026-12-29T00:00:00Z"
        }),
    )?;
    store.save_pr(
        &tid,
        json!({
            "id": closed_url, "url": closed_url, "number": 11, "title": "Done",
            "state": "MERGED", "lastCheckedAt": "2026-12-29T00:00:00Z"
        }),
    )?;

    let cache = mobile_dashboard::Cache::default();
    let g0 = cache.generation(&store)?;
    let first = cache.read(&store, Args::default())?;
    assert_eq!(first["prs"][0]["title"], json!("Title A"));
    assert_eq!(first["settled"], json!([]));

    // Non-dashboard writes (events, non-question tool/assistant items, artifacts) must NOT bump generation.
    store.event(&json!({"kind": "command", "threadId": &tid, "text": "cargo test"}))?;
    store.event(&json!({"kind": "edit", "threadId": &tid, "path": "src/lib.rs"}))?;
    store.event(&json!({"kind": "skillRead", "threadId": &tid, "name": "ship"}))?;
    store.conn.execute(
        "INSERT INTO items VALUES(?1, 'tool-1', json_object('id','tool-1','kind','tool','state','complete','text','ok'), 1)",
        [&tid],
    )?;
    store.conn.execute(
        "INSERT INTO items VALUES(?1, 'msg-1', json_object('id','msg-1','kind','assistant','state','complete','text','hi'), 2)",
        [&tid],
    )?;
    store.conn.execute(
        "INSERT INTO artifacts VALUES('art-1', ?1, json_object('id','art-1','kind','brief','title','Note'))",
        [&tid],
    )?;
    assert_eq!(
        cache.generation(&store)?,
        g0,
        "non-dashboard tables and non-question items must not invalidate dashboard cache"
    );

    // Warm cache read still resolves caller-specific `args.open` settled PRs accurately.
    let with_settled = cache.read(
        &store,
        Args {
            open: vec![open_url.to_owned(), closed_url.to_owned()],
        },
    )?;
    assert_eq!(with_settled["prs"][0]["title"], json!("Title A"));
    assert_eq!(with_settled["settled"].as_array().map(Vec::len), Some(1));
    assert_eq!(with_settled["settled"][0][0], json!(closed_url));

    // 1. Same-byte-length in-place PR title update ("Title A" -> "Title B") invalidates cache.
    store.conn.execute(
        "UPDATE prs SET body = json_set(body, '$.title', 'Title B') WHERE id = ?1",
        [open_url],
    )?;
    let g1 = cache.generation(&store)?;
    assert!(g1 > g0, "same-length PR title edit must bump generation");
    assert_eq!(
        cache.read(&store, Args::default())?["prs"][0]["title"],
        json!("Title B")
    );

    // 2. Thread title update invalidates cache.
    store.conn.execute(
        "UPDATE threads SET body = json_set(body, '$.title', 'Renamed Worker') WHERE id = ?1",
        [&tid],
    )?;
    let g2 = cache.generation(&store)?;
    assert!(g2 > g1, "threads update must bump generation");
    assert_eq!(
        cache.read(&store, Args::default())?["prs"][0]["threadTitle"],
        json!("Renamed Worker")
    );

    // 3. Warp rename invalidates cache.
    store.conn.execute(
        "UPDATE warps SET body = json_set(body, '$.name', 'Omega') WHERE id = ?1",
        [&warp.id],
    )?;
    let g3 = cache.generation(&store)?;
    assert!(g3 > g2, "warps update must bump generation");

    // 4. Journal insert invalidates cache.
    store.journal(
        &tid,
        "commit",
        "Committed fix",
        json!({"oid": "abcdef1234", "branch": "main", "subject": "Fix"}),
    )?;
    let g4 = cache.generation(&store)?;
    assert!(g4 > g3, "journal insert must bump generation");
    let after_commit = cache.read(&store, Args::default())?;
    assert!(
        after_commit["history"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "commit")
    );

    // 5. Request insert and request-matching user item update/delete invalidate cache.
    store.conn.execute(
        "INSERT INTO requests VALUES('req-1', ?1, json_object('caller', json_object('kind','user')))",
        [&tid],
    )?;
    let g5 = cache.generation(&store)?;
    assert!(g5 > g4, "requests insert must bump generation");
    store.conn.execute(
        "INSERT INTO items VALUES(?1, 'req-1', json_object('id','req-1','kind','user','at','2026-12-29T00:00:01Z','text','Go'), 3)",
        [&tid],
    )?;
    let g5b = cache.generation(&store)?;
    assert!(g5b > g5, "request-linked item insert must bump generation");
    store.conn.execute(
        "DELETE FROM items WHERE thread_id = ?1 AND id = 'req-1'",
        [&tid],
    )?;
    let g5c = cache.generation(&store)?;
    assert!(g5c > g5b, "item delete must bump generation");

    // 6. Human decision insert invalidates cache.
    store.conn.execute(
        "INSERT INTO human_decisions VALUES('dec-1', ?1, json_object('title','Approve'))",
        [&tid],
    )?;
    let g6 = cache.generation(&store)?;
    assert!(g6 > g5c, "human_decisions insert must bump generation");

    // 7. Question item insert, update, and delete invalidate cache.
    store.ask(&tid, json!({"questions": [{"question": "Deploy?"}]}))?;
    let ask_id: String = store.conn.query_row(
        "SELECT id FROM items WHERE thread_id = ?1 AND json_extract(body, '$.kind') = 'question' LIMIT 1",
        [&tid],
        |row| row.get(0),
    )?;
    let g7 = cache.generation(&store)?;
    assert!(g7 > g6, "question item insert must bump generation");
    assert!(
        cache.read(&store, Args::default())?["history"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "question")
    );
    let updated = store.conn.execute(
        "UPDATE items SET body = json_set(body, '$.state', 'answered') WHERE thread_id = ?1 AND id = ?2",
        rusqlite::params![&tid, &ask_id],
    )?;
    assert_eq!(updated, 1);
    let g8 = cache.generation(&store)?;
    assert!(g8 > g7, "question item update must bump generation");
    let deleted = store.conn.execute(
        "DELETE FROM items WHERE thread_id = ?1 AND id = ?2",
        rusqlite::params![&tid, &ask_id],
    )?;
    assert_eq!(deleted, 1);
    let g9 = cache.generation(&store)?;
    assert!(g9 > g8, "question item delete must bump generation");

    // 8. log_self.generation reset invalidates cache.
    store.conn.execute(
        "UPDATE log_self SET generation = 'reset-gen-2' WHERE singleton = 1",
        [],
    )?;
    let g10 = cache.generation(&store)?;
    assert!(g10 > g9, "log generation reset must bump generation");

    // 9. Host-filter isolation keeps None and Some(other) cached independently.
    let other_dash = cache.read_for_host(&store, Some("other-host"), Args::default())?;
    assert_eq!(other_dash["prs"], json!([]));
    let own_dash = cache.read(&store, Args::default())?;
    assert_eq!(own_dash["prs"].as_array().map(Vec::len), Some(1));
    Ok(())
}

#[test]
fn dashboard_cache_invalidates_across_partial_and_full_log_prune() -> Result<()> {
    // Case A: partial prune deletes an unread PR change while a newer non-dashboard event remains.
    let root = tempfile::tempdir()?;
    let mut store = Store::open(root.path())?;
    let tid = thread(&mut store)?;
    let pr_url = "https://github.com/acme/app/pull/55";
    store.save_pr(
        &tid,
        json!({
            "id": pr_url, "url": pr_url, "number": 55, "title": "Before prune",
            "state": "OPEN", "checks": "passed", "lastCheckedAt": "2026-12-29T00:00:00Z"
        }),
    )?;
    let cache = mobile_dashboard::Cache::default();
    let g0 = cache.generation(&store)?;
    assert_eq!(
        cache.read(&store, Args::default())?["prs"][0]["title"],
        json!("Before prune")
    );
    // Land a dashboard change, prune log through that seq, then append a non-dashboard event.
    store.conn.execute(
        "UPDATE prs SET body = json_set(body, '$.title', 'After partial') WHERE id = ?1",
        [pr_url],
    )?;
    let pr_seq: i64 = store
        .conn
        .query_row("SELECT max(seq) FROM log", [], |row| row.get(0))?;
    store
        .conn
        .execute("DELETE FROM log WHERE seq <= ?1", [pr_seq])?;
    store.event(&json!({"kind": "command", "threadId": &tid, "text": "echo hi"}))?;
    let g1 = cache.generation(&store)?;
    assert!(
        g1 > g0,
        "partial log prune past last_log_seq must invalidate cache even when only non-dashboard rows remain"
    );
    assert_eq!(
        cache.read(&store, Args::default())?["prs"][0]["title"],
        json!("After partial")
    );

    // Case B: full prune empties the log from an initial empty-log watermark (last_log_seq == 0).
    let root2 = tempfile::tempdir()?;
    let mut store2 = Store::open(root2.path())?;
    let tid2 = thread(&mut store2)?;
    let pr_url2 = "https://github.com/acme/app/pull/56";
    store2.save_pr(
        &tid2,
        json!({
            "id": pr_url2, "url": pr_url2, "number": 56, "title": "Empty log V1",
            "state": "OPEN", "checks": "passed", "lastCheckedAt": "2026-12-29T00:00:00Z"
        }),
    )?;
    // Simulate a fresh/reset empty log with sqlite_sequence=0 before the cache initializes.
    store2.conn.execute("DELETE FROM log", [])?;
    store2
        .conn
        .execute("UPDATE sqlite_sequence SET seq = 0 WHERE name = 'log'", [])?;
    let cache2 = mobile_dashboard::Cache::default();
    let e0 = cache2.generation(&store2)?;
    assert_eq!(
        cache2.read(&store2, Args::default())?["prs"][0]["title"],
        json!("Empty log V1")
    );
    // Land a PR change (seq=1), then fully prune the log so max(seq) is NULL while sqlite_sequence=1.
    store2.conn.execute(
        "UPDATE prs SET body = json_set(body, '$.title', 'Empty log V2') WHERE id = ?1",
        [pr_url2],
    )?;
    store2.conn.execute("DELETE FROM log", [])?;
    let e1 = cache2.generation(&store2)?;
    assert!(
        e1 > e0,
        "full log prune from last_log_seq == 0 must invalidate cache via sqlite_sequence"
    );
    assert_eq!(
        cache2.read(&store2, Args::default())?["prs"][0]["title"],
        json!("Empty log V2")
    );
    Ok(())
}

#[tokio::test]
async fn phone_connected_while_agent_works_coalesces_refreshes_and_delivers_final_state()
-> Result<()> {
    use std::time::{Duration, Instant};

    use tokio::sync::mpsc;

    let _guard = crate::phones::lock_for_test().await;
    let root = tempfile::tempdir()?;
    let core = crate::projector_tests::core(root.path())?;
    crate::phones::own_core_for_test(&core);
    let worker_id;
    let mut open_urls = Vec::new();
    {
        let mut store = core.state.store.lock();
        let warp = store.create_warp("Phone Bench")?;
        let pad = "Working state entry.\n".repeat(400);
        let mut ids = Vec::with_capacity(135);
        for i in 0..135 {
            let id = thread(&mut store)?;
            store.conn.execute(
                "UPDATE threads SET body = json_set(body, '$.title', ?2, '$.scratchpad', ?3, '$.warp', ?4) WHERE id = ?1",
                rusqlite::params![&id, format!("Worker thread {i}: repo sync"), &pad, &warp.id],
            )?;
            ids.push(id);
        }
        worker_id = ids[0].clone();
        for (i, id) in ids.iter().enumerate().take(20) {
            let url = format!("https://github.com/acme/repo/pull/{}", i + 1);
            store.save_pr(
                id,
                json!({
                    "id": url, "url": url, "number": i + 1, "title": format!("Open PR {}", i + 1),
                    "state": "OPEN", "checks": "passed", "lastCheckedAt": "2026-12-29T00:00:00Z"
                }),
            )?;
            open_urls.push(url);
        }
        for i in 0..100 {
            let tid = &ids[i % 40];
            store.journal(
                tid,
                "commit",
                &format!("Activity {i}"),
                json!({"oid": format!("{i:040x}"), "branch": "main", "subject": format!("Step {i}")}),
            )?;
        }
    }

    let (tx, mut rx) = mpsc::channel(256);
    let sub =
        core.state
            .phone_feed
            .subscribe(&core.state.store.lock(), tx, core.state.host.clone())?;
    sub.watch(true);
    let feed = core.state.phone_feed.clone();
    let core_for_feed = core.clone();
    let runner = tokio::spawn(async move { feed.run(core_for_feed).await });
    // Wait for the feed's initial sync-head announcement (which also seeds last_own_gen).
    let sync_frame = tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .expect("initial sync head should arrive")
        .expect("feed channel should stay open");
    let sync_json: serde_json::Value = serde_json::from_str(&sync_frame)?;
    assert_eq!(sync_json["event"], json!("river-pilot-sync"));
    while rx.try_recv().is_ok() {}

    let initial =
        crate::remote_control::answer(&core, "dashboard", json!({"open": open_urls})).await?;
    assert_eq!(initial["totalPRs"], json!(20));

    // 80 agent tool steps (Edit/Command/SkillRead + tool items) must not trigger dashboard refreshes.
    let mut changed_frames = 0usize;
    let mut dashboard_calls = 0usize;
    for step in 0..80 {
        {
            let mut store = core.state.store.lock();
            store.event(&json!({
                "kind": if step % 3 == 0 {
                    "command"
                } else if step % 3 == 1 {
                    "edit"
                } else {
                    "skillRead"
                },
                "threadId": &worker_id,
                "text": format!("step {step}"),
            }))?;
        }
        core.emit("river-pilot-changed", json!(&worker_id))?;
        while let Ok(raw) = rx.try_recv() {
            let frame: serde_json::Value = serde_json::from_str(&raw)?;
            if frame["event"] == "river-pilot-changed" {
                changed_frames += 1;
                let _ =
                    crate::remote_control::answer(&core, "dashboard", json!({"open": open_urls}))
                        .await?;
                dashboard_calls += 1;
            }
        }
    }
    // Burst of 5 real PR title updates coalesces into 1 refresh delivering the final title.
    for burst in 0..5 {
        {
            let mut store = core.state.store.lock();
            store.save_pr(
                &worker_id,
                json!({
                    "id": "https://github.com/acme/repo/pull/1",
                    "url": "https://github.com/acme/repo/pull/1",
                    "number": 1,
                    "title": format!("Updated PR title {burst}"),
                    "state": "OPEN",
                    "checks": "passed",
                    "lastCheckedAt": "2026-12-29T01:00:00Z"
                }),
            )?;
        }
        core.emit("river-pilot-changed", json!(&worker_id))?;
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut last_pr_title = String::new();
    while Instant::now() < deadline {
        if let Ok(Some(raw)) = tokio::time::timeout(Duration::from_millis(100), rx.recv()).await {
            let frame: serde_json::Value = serde_json::from_str(&raw)?;
            if frame["event"] == "river-pilot-changed" {
                changed_frames += 1;
                let dash =
                    crate::remote_control::answer(&core, "dashboard", json!({"open": open_urls}))
                        .await?;
                dashboard_calls += 1;
                if let Some(title) = dash["prs"].as_array().and_then(|prs| {
                    prs.iter()
                        .find(|pr| pr["number"] == 1)
                        .and_then(|pr| pr["title"].as_str())
                }) {
                    last_pr_title = title.to_owned();
                }
                if last_pr_title == "Updated PR title 4" {
                    break;
                }
            }
        }
    }
    runner.abort();
    assert_eq!(
        last_pr_title, "Updated PR title 4",
        "coalescing must always deliver the final state"
    );
    assert_eq!(
        changed_frames, 1,
        "80 tool steps + 1 burst of 5 PR updates must produce 1 changed frame"
    );
    assert_eq!(dashboard_calls, 1, "phone must only refresh dashboard once");
    Ok(())
}
