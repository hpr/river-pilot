use std::io::Read as _;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use river_pilot_harness::context::PROJECT_DOC_MAX_BYTES;
use river_pilot_harness::policy::{ProtectedDirs, resolve_path};

use crate::model::Thread;

/// Matches `AGENTS.md`'s 32 KiB project document budget.
pub const MAX_BYTES: usize = PROJECT_DOC_MAX_BYTES;

/// Caps legacy saved instructions that already exceeded [`MAX_BYTES`] before
/// the limit was enforced, appending a plain visible note so existing threads
/// still open and run without a silent cut.
pub fn cap_saved(text: &str) -> String {
    if text.len() <= MAX_BYTES {
        return text.to_owned();
    }
    format!(
        "{}\n[... truncated to the {MAX_BYTES} byte thread instructions limit ...]",
        river_pilot_harness::context::truncate_bytes(text, MAX_BYTES)
    )
}

/// What the model reads for a thread with an instructions file: the file's
/// `text`, then the thread's standing `orders` under their own heading.
pub fn composed(text: &str, orders: &str) -> String {
    composed_with_warp(text, "", orders)
}

/// Composes a thread's base instructions (`text`), its warp's inherited
/// `warp_orders`, and the thread's own `thread_orders`, omitting empty sections.
pub fn composed_with_warp(text: &str, warp_orders: &str, thread_orders: &str) -> String {
    let mut parts: Vec<String> = Vec::new();
    let base = text.trim_end();
    if !base.is_empty() {
        parts.push(base.to_owned());
    }
    let warp_orders = warp_orders.trim();
    if !warp_orders.is_empty() {
        parts.push(format!("# Warp standing orders\n\n{warp_orders}"));
    }
    let thread_orders = thread_orders.trim();
    if !thread_orders.is_empty() {
        parts.push(format!("# Standing orders\n\n{thread_orders}"));
    }
    parts.join("\n\n")
}

/// Effective instructions for `thread`, inheriting its warp's `standing_orders`
/// live from `store` on every turn.
pub fn effective_for_thread(
    store: &crate::store::Store,
    thread: &Thread,
    file_text: Option<&str>,
) -> String {
    let warp_orders = thread
        .warp
        .as_deref()
        .and_then(|id| store.warp(id).ok())
        .map(|w| w.standing_orders_str().to_owned())
        .unwrap_or_default();
    match file_text {
        Some(text) if warp_orders.trim().is_empty() && thread.standing_orders.trim().is_empty() => {
            text.to_owned()
        }
        Some(text) => cap_saved(&composed_with_warp(
            text,
            &warp_orders,
            &thread.standing_orders,
        )),
        None if warp_orders.trim().is_empty() => cap_saved(&thread.instructions),
        None => cap_saved(&composed_with_warp(
            &cap_saved(&thread.instructions),
            &warp_orders,
            "",
        )),
    }
}

/// Reads an instructions file for `thread`, naming the path in every error.
/// Refuses files over [`MAX_BYTES`] or targeting River Pilot's own
/// config/data/state directories or sensitive credential directories
/// (`~/.ssh`, `~/.aws`, `~/.gnupg`), including through symlinks.
pub fn read(thread: &Thread, file: &str) -> Result<String> {
    open_and_read(thread, file, false)
}

/// Reads an already-attached instructions file for `thread`. Files that
/// exceed [`MAX_BYTES`] (for example pre-upgrade attachments or bound files
/// edited past the cap) are truncated cleanly at a UTF-8 boundary with a
/// visible note naming the file and limit instead of failing every model call.
pub fn read_capped(thread: &Thread, file: &str) -> Result<String> {
    open_and_read(thread, file, true)
}

fn open_and_read(thread: &Thread, file: &str, cap: bool) -> Result<String> {
    let path = resolve(thread, file)?;
    ensure_allowed(&path, file)?;
    let err = || {
        format!(
            "Reading thread instructions file {file} ({}); fix the file, or clear it with set_thread_instructions file: \"\"",
            path.display()
        )
    };
    let f = fs_err::File::open(&path).with_context(err)?;
    let len = f.metadata().ok().map(|m| m.len());
    let mut bytes = Vec::new();
    if cap || len.is_none_or(|n| n <= MAX_BYTES as u64) {
        f.take(MAX_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .with_context(err)?;
    }
    let oversized = len.is_some_and(|n| n > MAX_BYTES as u64) || bytes.len() > MAX_BYTES;
    if oversized && !cap {
        let size = len
            .filter(|&n| n > MAX_BYTES as u64)
            .map_or_else(|| format!("over {MAX_BYTES}"), |n| n.to_string());
        bail!(
            "Thread instructions file {file} ({}) is {size} bytes; the limit is {MAX_BYTES} bytes. Shorten the file, or clear it with set_thread_instructions file: \"\"",
            path.display()
        );
    }
    if oversized {
        let head = &bytes[..bytes.len().min(MAX_BYTES)];
        let prefix = match std::str::from_utf8(head) {
            Ok(s) => s,
            Err(e) if e.error_len().is_none() => std::str::from_utf8(&head[..e.valid_up_to()])
                .expect("valid_up_to is a valid UTF-8 prefix"),
            Err(e) => return Err(anyhow::Error::from(e)).with_context(err),
        };
        return Ok(format!(
            "{prefix}\n[... {file} truncated to the {MAX_BYTES} byte thread instructions limit ...]"
        ));
    }
    String::from_utf8(bytes)
        .map_err(anyhow::Error::from)
        .with_context(err)
}

/// Refuses `path` if its canonical target lies inside River Pilot's config/data/state
/// directories or sensitive credential directories.
pub fn ensure_allowed(path: &Path, file: &str) -> Result<()> {
    ensure_allowed_with(path, file, &ProtectedDirs::from_env())
}

pub(crate) fn ensure_allowed_with(
    path: &Path,
    file: &str,
    protected: &ProtectedDirs,
) -> Result<()> {
    let resolved = resolve_path(path).with_context(|| {
        format!(
            "Resolving thread instructions file {file} ({}); fix the path, or clear it with set_thread_instructions file: \"\"",
            path.display()
        )
    })?;
    if protected.is_sensitive_path(&resolved) {
        bail!(
            "Thread instructions file {file} ({}) cannot read from River Pilot's config/data/state or credential directories",
            resolved.display()
        );
    }
    Ok(())
}

/// An absolute path as given; a relative one from the repository root that
/// contains the thread's workspace.
pub fn resolve(thread: &Thread, file: &str) -> Result<PathBuf> {
    let file = file.trim();
    let path = Path::new(file);
    if path.is_absolute() {
        return Ok(path.to_owned());
    }
    let cwd = Path::new(&thread.cwd);
    let Some(root) = cwd.ancestors().find(|dir| dir.join(".git").exists()) else {
        bail!(
            "Thread instructions file {file} is relative, but the thread's workspace {} is not in a Git repository; use an absolute path",
            cwd.display()
        );
    };
    Ok(root.join(path))
}

/// Like [`effective_for_thread`], but fails loudly when an attached
/// instructions file has grown on disk so that the file plus active warp or
/// thread standing orders exceeds [`MAX_BYTES`], rather than silently
/// truncating saved standing orders out of model input.
pub fn effective_checked_for_thread(
    store: &crate::store::Store,
    thread: &Thread,
    file_text: Option<&str>,
) -> Result<String> {
    let warp_orders = thread
        .warp
        .as_deref()
        .and_then(|id| store.warp(id).ok())
        .map(|w| w.standing_orders_str().to_owned())
        .unwrap_or_default();
    match file_text {
        Some(text)
            if !warp_orders.trim().is_empty() || !thread.standing_orders.trim().is_empty() =>
        {
            let combined = composed_with_warp(text, &warp_orders, &thread.standing_orders);
            if combined.len() > MAX_BYTES {
                let file = thread.instructions_file.as_deref().unwrap_or("<file>");
                bail!(
                    "Instructions file {file:?} plus standing orders is {} bytes; the limit is {MAX_BYTES} bytes. Trim the file or standing orders before continuing",
                    combined.len()
                );
            }
            Ok(combined)
        }
        None if !warp_orders.trim().is_empty() => {
            let combined = composed_with_warp(&thread.instructions, &warp_orders, "");
            if combined.len() > MAX_BYTES {
                bail!(
                    "Thread instructions plus warp standing orders is {} bytes; the limit is {MAX_BYTES} bytes. Trim instructions or warp standing orders before continuing",
                    combined.len()
                );
            }
            Ok(combined)
        }
        _ => Ok(effective_for_thread(store, thread, file_text)),
    }
}

/// Database `PRAGMA user_version` fence for persisted thread or warp standing
/// orders. Returns `12` while any non-purged thread or any warp carries
/// non-empty `standingOrders` so older daemons that rewrite full JSON rows
/// without knowing `standingOrders` refuse to open and erase them; drops back
/// to `2` once none remain.
pub(crate) fn standing_orders_fence(conn: &rusqlite::Connection) -> Result<i64> {
    let has_purged: bool = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='purged_threads')",
        [],
        |row| row.get(0),
    )?;
    let has_thread_orders: bool = if has_purged {
        conn.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM threads
                WHERE coalesce(json_extract(body,'$.standingOrders'),'')!=''
                  AND NOT (
                      json_extract(body,'$.deleted')=1
                      AND id IN (SELECT thread_id FROM purged_threads)
                  )
            )",
            [],
            |row| row.get(0),
        )?
    } else {
        conn.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM threads
                WHERE coalesce(json_extract(body,'$.standingOrders'),'')!=''
            )",
            [],
            |row| row.get(0),
        )?
    };
    if has_thread_orders {
        return Ok(12);
    }
    let has_warps: bool = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='warps')",
        [],
        |row| row.get(0),
    )?;
    let has_warp_orders: bool = has_warps
        && conn.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM warps
                WHERE coalesce(json_extract(body,'$.standingOrders'),'')!=''
            )",
            [],
            |row| row.get(0),
        )?;
    let has_readiness_fence: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM maintenance WHERE task='warp_orders_fenced' AND done=1)",
            [],
            |row| row.get(0),
        )
        .unwrap_or(false);
    Ok(if has_warp_orders || has_readiness_fence {
        12
    } else {
        2
    })
}
