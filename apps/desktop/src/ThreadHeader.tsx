import { memo, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { copyText } from './clipboard';
import { ErrorDetails } from './ErrorDetails';
import { showToast } from './Toast';
import { applyContextEvent } from './ContextUsage';
import { useDismiss } from './hooks';
import { listen } from '@tauri-apps/api/event';
import { workflow } from './api';
import { applyReplyDelta, type ReplyDeltaWire } from './replyDelta';
import { rowsStore, watchRows } from './rows';
import { isLinkError } from './linkError';
import { hostOf, hostOffline, useHostDirectory, type HostLink } from './hosts';
import { usePeerRead } from './usePeerRead';
import type { RuntimeEvent, Thread, ThreadDetails } from './types';

const LIVE_STATS = ['usage', 'context', 'compaction'];
/** Event rows the stats are fetched again for; a compaction also for its count. */
const REFETCH_STATS = (kind: string) => kind !== 'usage' && kind !== 'context';
const DETAILS_TABLES = [
  'prs',
  'artifacts',
  'milestones',
  'journal',
  'workspaces',
  'requests',
] as const;

const NEWEST = { milestones: 'newest' };

/** Maximum number of threads kept in the warm/local details LRU caches. */
export const DETAILS_CACHE_LIMIT = 64;

/** Details fetched ahead of a visit, so the header and status bar render on the first frame. */
const warmDetails = new Map<string, ThreadDetails>();
/** Unmodified server replies and delta tokens, paired with `warmDetails` for `since` requests. */
const detailsBase = new Map<string, { value: ThreadDetails; token?: string }>();
/** Last successful details fetch start timestamp per thread, persisted across unmount/remount. */
const detailsLastRefresh = new Map<string, number>();
/** Monotonic dirty sequence per warm/in-flight thread; cleared only when a refresh started at/after it succeeds. */
let dirtySequence = 0;
const detailsDirtySeq = new Map<string, number>();
/** Latest in-flight request generation per thread so cold unmounted loads still record row invalidations. */
const detailsPending = new Map<string, number>();
interface LiveStatState {
  usageRevision: number;
  contextRevision: number;
  compactionRevision: number;
  liveCompactions?: number;
  early: RuntimeEvent[];
}
/** Per-thread live stat revisions and pre-first-load events, persisted across unmount/remount. */
const liveStatRevisions = new Map<string, LiveStatState>();
const detailErrors = new Map<string, string>();
/** Per-thread monotonic request generation that survives release/reacquisition to reject stale replies. */
const detailsGeneration = new Map<string, number>();

type DetailsSnapshot = { details?: ThreadDetails; error: string };
const EMPTY_DETAILS: DetailsSnapshot = { details: undefined, error: '' };
const detailSnapshots = new Map<string, DetailsSnapshot>();
const detailSubscribers = new Map<string, Set<() => void>>();

function evictInactiveLru<V>(
  map: Map<string, V>,
  limit = DETAILS_CACHE_LIMIT,
  onEvict?: (evicted: string) => void,
) {
  if (map.size <= limit) return;
  for (const candidate of map.keys()) {
    if (map.size <= limit) break;
    if (activeDetails.has(candidate)) continue;
    map.delete(candidate);
    onEvict?.(candidate);
  }
}

function lruPut<V>(
  map: Map<string, V>,
  key: string,
  value: V,
  limit = DETAILS_CACHE_LIMIT,
  onEvict?: (evicted: string) => void,
) {
  map.delete(key);
  map.set(key, value);
  evictInactiveLru(map, limit, onEvict);
}

function clearEvictedDetails(evicted: string) {
  detailErrors.delete(evicted);
  detailSnapshots.delete(evicted);
  detailsBase.delete(evicted);
  detailsLastRefresh.delete(evicted);
  detailsDirtySeq.delete(evicted);
  liveStatRevisions.delete(evicted);
}

function evictWarmExtras() {
  evictInactiveLru(warmDetails, DETAILS_CACHE_LIMIT, clearEvictedDetails);
  evictInactiveLru(detailErrors, DETAILS_CACHE_LIMIT);
}

function touchWarmDetails(id: string) {
  const existing = warmDetails.get(id);
  if (!existing) return;
  warmDetails.delete(id);
  warmDetails.set(id, existing);
}

function notifyDetails(id: string) {
  const details = warmDetails.get(id);
  const error = detailErrors.get(id) ?? '';
  const prev = detailSnapshots.get(id);
  if (prev && prev.details === details && prev.error === error) return;
  if (details === undefined && !error) detailSnapshots.delete(id);
  else detailSnapshots.set(id, { details, error });
  for (const listener of detailSubscribers.get(id) ?? []) listener();
}

function readDetailsSnapshot(id: string): DetailsSnapshot {
  const existing = detailSnapshots.get(id);
  if (existing) return existing;
  const details = warmDetails.get(id);
  const error = detailErrors.get(id) ?? '';
  if (details === undefined && !error) return EMPTY_DETAILS;
  const snap: DetailsSnapshot = { details, error };
  detailSnapshots.set(id, snap);
  return snap;
}

const noopSubscribe = () => () => {};
const emptyDetailsSnapshot = () => EMPTY_DETAILS;

function subscribeDetails(id: string, listener: () => void): () => void {
  let set = detailSubscribers.get(id);
  if (!set) {
    set = new Set();
    detailSubscribers.set(id, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (!set.size) detailSubscribers.delete(id);
  };
}

/** Clears module-level warm details cache and active watchers between isolated unit tests. */
export function resetWarmDetailsForTest() {
  for (const entry of activeDetails.values()) entry.stop();
  activeDetails.clear();
  detailSubscribers.clear();
  warmDetails.clear();
  detailsBase.clear();
  detailsLastRefresh.clear();
  detailsDirtySeq.clear();
  detailsPending.clear();
  liveStatRevisions.clear();
  dirtySequence = 0;
  detailErrors.clear();
  detailSnapshots.clear();
  detailsGeneration.clear();
}

/** A thread's details reply is large, so its rows refetch it at most this often. */
export const DETAILS_FLOOR_MS = 10_000;

interface ActiveDetails {
  refs: number;
  refreshNow: () => void;
  stop: () => void;
}

const activeDetails = new Map<string, ActiveDetails>();

function markDetailsDirty(id: string) {
  detailsDirtySeq.set(id, ++dirtySequence);
}

function isTrackedDetails(id: string) {
  return warmDetails.has(id) || detailsPending.has(id) || activeDetails.has(id);
}

function liveStatsOf(id: string): LiveStatState {
  let state = liveStatRevisions.get(id);
  if (!state) {
    state = { usageRevision: 0, contextRevision: 0, compactionRevision: 0, early: [] };
    liveStatRevisions.set(id, state);
  }
  return state;
}

function applyLiveStatEvent(id: string, payload: RuntimeEvent) {
  const state = liveStatsOf(id);
  if (payload.kind !== 'context') state.usageRevision += 1;
  if (payload.kind !== 'usage') state.contextRevision += 1;
  if (payload.compactions !== undefined) {
    state.compactionRevision += 1;
    state.liveCompactions = payload.compactions;
  }
  const current = warmDetails.get(id);
  if (current) {
    warmDetails.set(id, { ...current, stats: applyContextEvent(current.stats, payload) });
    notifyDetails(id);
  } else {
    state.early.push(payload);
  }
}

// Keep every warm, active, or cold-in-flight thread aware of row changes and
// live stat events so unmounting before a deferred refresh fires or while a
// fetch is in flight never loses invalidations or newer live usage/context
// updates across remounts.
rowsStore.onChanges((changes) => {
  if (warmDetails.size === 0 && detailsPending.size === 0 && activeDetails.size === 0) return;
  if (changes.everything) {
    for (const id of warmDetails.keys()) markDetailsDirty(id);
    for (const id of detailsPending.keys()) markDetailsDirty(id);
    for (const id of activeDetails.keys()) markDetailsDirty(id);
    return;
  }
  for (const table of DETAILS_TABLES) {
    const threads = changes.touched.get(table);
    if (!threads) continue;
    for (const id of threads) {
      if (isTrackedDetails(id)) markDetailsDirty(id);
    }
  }
  for (const event of changes.events) {
    const id = event.threadId;
    if (!isTrackedDetails(id)) continue;
    const kind = String(event.body.kind);
    if (LIVE_STATS.includes(kind)) {
      applyLiveStatEvent(id, event.body as unknown as RuntimeEvent);
    }
    if (REFETCH_STATS(kind)) markDetailsDirty(id);
  }
});

/** Refetches `id`'s details now, past `DETAILS_FLOOR_MS`: the user's own action changed them. */
export function refreshDetailsNow(id: string) {
  const active = activeDetails.get(id);
  if (active) {
    active.refreshNow();
    return;
  }
  // Supersede any in-flight pre-action reply so it cannot re-stamp the floor.
  detailsGeneration.set(id, (detailsGeneration.get(id) ?? 0) + 1);
  detailsPending.delete(id);
  detailsLastRefresh.delete(id);
  markDetailsDirty(id);
}

function acquireDetails(id: string): () => void {
  const existing = activeDetails.get(id);
  if (existing) {
    existing.refs += 1;
    touchWarmDetails(id);
    return () => releaseDetails(id, existing);
  }
  touchWarmDetails(id);
  const now = Date.now();
  const cached = warmDetails.get(id);
  const previousRefresh = detailsLastRefresh.get(id) ?? 0;
  const withinFloor =
    cached !== undefined &&
    !cached.ownerOffline &&
    !detailErrors.has(id) &&
    previousRefresh > 0 &&
    now >= previousRefresh &&
    now - previousRefresh < DETAILS_FLOOR_MS;
  let active = true;
  let request = 0;
  let replica: ThreadDetails | undefined = cached?.ownerOffline ? cached : undefined;
  const putWarm = (value: ThreadDetails) => {
    lruPut(warmDetails, id, value, DETAILS_CACHE_LIMIT, clearEvictedDetails);
  };
  const refresh = (startedAt: number) => {
    const requested = ++request;
    const generation = (detailsGeneration.get(id) ?? 0) + 1;
    detailsGeneration.set(id, generation);
    detailsPending.set(id, generation);
    const liveState = liveStatsOf(id);
    liveState.early = [];
    const usageAtRequest = liveState.usageRevision;
    const contextAtRequest = liveState.contextRevision;
    const compactionAtRequest = liveState.compactionRevision;
    const dirtyAtRequest = detailsDirtySeq.get(id) ?? 0;
    const prevBase = detailsBase.get(id);
    const input =
      prevBase?.token && !prevBase.value.ownerOffline
        ? { ...NEWEST, since: prevBase.token }
        : NEWEST;
    const applyWire = async (wire: ReplyDeltaWire<ThreadDetails>) => {
      const decoded = applyReplyDelta(prevBase?.value, wire);
      if (decoded) {
        const unchangedDelta =
          wire.delta === true &&
          prevBase !== undefined &&
          Object.keys(wire.changes ?? {}).every((k) => k === 'localTime');
        return { decoded, unchangedDelta };
      }
      const whole = await workflow<ReplyDeltaWire<ThreadDetails>>(id, 'details', NEWEST);
      const full = applyReplyDelta(undefined, whole);
      if (!full) throw new Error('details returned a delta without a base');
      return { decoded: full, unchangedDelta: false };
    };
    return workflow<ReplyDeltaWire<ThreadDetails>>(id, 'details', input)
      .then(applyWire)
      .then(
        ({ decoded, unchangedDelta }) => {
          // Drop any reply superseded by a newer request, even across release/reacquisition.
          if (detailsGeneration.get(id) !== generation) return;
          const d = decoded.value;
          detailsBase.set(id, { value: d, token: decoded.token });
          detailsLastRefresh.set(id, startedAt);
          if ((detailsDirtySeq.get(id) ?? 0) === dirtyAtRequest) detailsDirtySeq.delete(id);
          if (active && requested === request) {
            replica = d.ownerOffline ? d : undefined;
          }
          const current = warmDetails.get(id);
          if (unchangedDelta && current) {
            liveState.early = [];
            if (detailErrors.delete(id)) notifyDetails(id);
            return;
          }
          const missed = liveState.early;
          const dStats =
            liveState.compactionRevision !== compactionAtRequest
              ? { ...d.stats, compactions: liveState.liveCompactions }
              : d.stats;
          const next: ThreadDetails = current
            ? {
                ...d,
                stats: {
                  ...dStats,
                  usage:
                    liveState.usageRevision === usageAtRequest ? dStats.usage : current.stats.usage,
                  context:
                    liveState.contextRevision === contextAtRequest
                      ? dStats.context
                      : current.stats.context,
                },
              }
            : { ...d, stats: missed.reduce(applyContextEvent, dStats) };
          liveState.early = [];
          putWarm(next);
          detailErrors.delete(id);
          notifyDetails(id);
        },
        (e) => {
          if (detailsGeneration.get(id) !== generation) return;
          // A dead link keeps whatever details are on screen; the chip
          // says the host is away and the resync refreshes them.
          if (active && requested === request && !isLinkError(e)) {
            lruPut(detailErrors, id, String(e));
            notifyDetails(id);
          }
        },
      )
      .finally(() => {
        if (detailsPending.get(id) === generation) detailsPending.delete(id);
      });
  };
  let lastRefresh = withinFloor ? previousRefresh : 0;
  let soon: ReturnType<typeof setTimeout> | undefined;
  let inFlight = false;
  let wanted = false;
  let urgent = false;
  const run = () => {
    clearTimeout(soon);
    soon = undefined;
    const startedAt = Date.now();
    lastRefresh = startedAt;
    inFlight = true;
    void refresh(startedAt).finally(() => {
      inFlight = false;
      if (wanted && active) {
        wanted = false;
        const now = urgent;
        urgent = false;
        if (now) run();
        else refreshSoon();
      }
    });
  };
  const refreshNow = () => {
    if (!inFlight) return run();
    wanted = true;
    urgent = true;
  };
  // One request at a time, at most one per `DETAILS_FLOOR_MS`: a reply
  // slower than the floor is never superseded before it lands.
  const refreshSoon = () => {
    if (inFlight) {
      wanted = true;
      return;
    }
    if (soon) return;
    soon = setTimeout(run, Math.max(0, lastRefresh + DETAILS_FLOOR_MS - Date.now()));
  };
  if (withinFloor) {
    if (detailsDirtySeq.has(id)) refreshSoon();
  } else {
    run();
  }
  // Usage, context and compaction rows apply to the stats as they arrive;
  // every other event row, and a compaction for its count, refetches them.
  const stopDetails = watchRows(DETAILS_TABLES, id, refreshSoon, ({ events }) =>
    events.some(({ threadId, body }) => threadId === id && REFETCH_STATS(String(body.kind))),
  );
  // Another host's latency sample can't restore an offline owner. Once the
  // link returns, keep retrying until the owner itself answers.
  const hosts = listen<{ hosts: HostLink[] }>('river-pilot-hosts', ({ payload }) => {
    if (!active || !replica) return;
    const owner = replica.thread.host;
    if (owner && payload.hosts.some((link) => link.id === owner && hostOffline(link))) return;
    void refresh(Date.now());
  });
  const entry: ActiveDetails = {
    refs: 1,
    refreshNow,
    stop: () => {
      active = false;
      clearTimeout(soon);
      if (wanted) markDetailsDirty(id);
      if (urgent) detailsLastRefresh.delete(id);
      stopDetails();
      void hosts.then((stop) => stop());
    },
  };
  activeDetails.set(id, entry);
  return () => releaseDetails(id, entry);
}

function releaseDetails(id: string, entry: ActiveDetails) {
  entry.refs -= 1;
  if (entry.refs > 0) return;
  if (activeDetails.get(id) === entry) activeDetails.delete(id);
  entry.stop();
  evictWarmExtras();
}

export function useDetails(id: string | undefined) {
  const subscribe = useCallback(
    (listener: () => void) => (id ? subscribeDetails(id, listener) : noopSubscribe()),
    [id],
  );
  const getSnapshot = useCallback(
    () => (id ? readDetailsSnapshot(id) : emptyDetailsSnapshot()),
    [id],
  );
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(() => {
    if (!id) return;
    return acquireDetails(id);
  }, [id]);
  return snapshot;
}

export function CopyValue({
  label,
  value,
  fail,
  children,
}: {
  label: string;
  value: string;
  fail(error: unknown): void;
  children?: React.ReactNode;
}) {
  const [menu, setMenu] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);
  useDismiss(menu, anchor, () => setMenu(false));
  const copy = () => {
    void copyText(value)
      .then(() => {
        setMenu(false);
        showToast(`Copied ${label}`, anchor.current);
      })
      .catch(fail);
  };
  return (
    <span className="copy-value" ref={anchor}>
      <button
        type="button"
        className="property"
        title={`Copy ${label}: ${value}`}
        aria-label={`Copy ${label}`}
        onClick={copy}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu(!menu);
        }}
      >
        {children ?? value}
      </button>
      {menu && (
        <button type="button" className="copy-menu" role="menuitem" onClick={copy}>
          Copy {label}
        </button>
      )}
    </span>
  );
}

export const ThreadHeader = memo(function ThreadHeader({
  thread,
  details,
  detailsError,
}: {
  thread: Thread;
  details?: ThreadDetails;
  detailsError: string;
}) {
  // A thread its host has not confirmed is not asked about (`provisional.ts`).
  const provisional = !!thread.provisional;
  const loadWorkspace = useCallback(
    () => (provisional ? Promise.resolve(undefined) : workflow(thread.id, 'workspace')),
    [thread.id, provisional],
  );
  const workspace = usePeerRead(thread.host, loadWorkspace);
  const { retry: refreshWorkspace } = workspace;
  useEffect(() => {
    const interval = setInterval(refreshWorkspace, 30_000);
    return () => clearInterval(interval);
  }, [refreshWorkspace]);
  const workspaceCwd = useRef(thread.cwd);
  useEffect(() => {
    if (workspaceCwd.current === thread.cwd) return;
    workspaceCwd.current = thread.cwd;
    refreshWorkspace();
  }, [thread.cwd, refreshWorkspace]);
  const owner = useHostDirectory((hosts) => hostOf(thread, hosts));
  const ownerOffline = !!details?.ownerOffline || hostOffline(owner);
  const offline = ownerOffline || workspace.error === 'offline' || isLinkError(detailsError);
  const notice = offline ? `${owner?.name ?? 'Its host'} is offline; retrying` : '';
  return (
    <>
      <header className="thread-header" data-tauri-drag-region="deep">
        <div className="header-main">
          {thread.hold && <small className="hold-badge">Hold: {thread.hold}</small>}
          <small className="header-offline" role="status">
            {notice}
          </small>
        </div>
      </header>
      {!offline && (workspace.detail || detailsError) && (
        <ErrorDetails
          message="Couldn’t refresh this workspace."
          detail={workspace.detail || detailsError}
        />
      )}
    </>
  );
});
