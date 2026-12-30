import { coalesceToFrame } from './nextFrame';
import type { Changes } from './rows';
import type { Item, RuntimeEvent } from './types';

const TERMINAL_THREAD_STATUSES = new Set(['idle', 'failed', 'disconnected', 'killed']);

export interface LiveQueue {
  /** Queue the newest running snapshot for `(threadId, item.id)`. */
  push(threadId: string, item: Item): void;
  /** Flush every queued snapshot synchronously. */
  flush(): void;
  /** Drop queued snapshots superseded by a settled or newer row batch. */
  dropForRows(changes: Pick<Changes, 'items' | 'deletedItems' | 'deletedThreads'>): void;
  /** Drop queued snapshots superseded or discarded by a runtime event. */
  dropForEvent(event: RuntimeEvent): void;
  /** Drop queued snapshots (all, or for one thread) without applying them. */
  clear(threadId?: string): void;
  /** Cancel pending timers and ignore any further updates. */
  dispose(): void;
}

/**
 * Coalesces bursts of `river-pilot-live` snapshots to at most one apply per
 * animation frame (with `coalesceToFrame`'s hidden-window fallback), keeping
 * only the newest revision per `(threadId, item.id)`.
 */
export function createLiveQueue(
  apply: (threadId: string, item: Item) => void,
  fallbackMs = 250,
): LiveQueue {
  const pending = new Map<string, { threadId: string; item: Item }>();
  let disposed = false;
  const flush = () => {
    frame.cancel();
    if (disposed || pending.size === 0) return;
    const batch = [...pending.values()];
    pending.clear();
    for (const { threadId, item } of batch) {
      if (disposed) return;
      apply(threadId, item);
    }
  };
  const frame = coalesceToFrame(flush, fallbackMs);
  const dropForRows: LiveQueue['dropForRows'] = (changes) => {
    if (disposed || pending.size === 0) return;
    if (changes.deletedThreads.length) {
      const gone = new Set(changes.deletedThreads);
      for (const [key, entry] of pending) {
        if (gone.has(entry.threadId)) pending.delete(key);
      }
    }
    for (const { threadId, id } of changes.deletedItems) {
      pending.delete(`${threadId}\0${id}`);
    }
    for (const item of changes.items) {
      const key = `${item.threadId}\0${item.id}`;
      const existing = pending.get(key);
      if (!existing) continue;
      // Mirrors `transcripts.ts`: finished states always win, stale `pending`
      // rows never beat a queued `running` snapshot, and between running copies
      // compare `rev` when both carry one — otherwise preserve arrival order
      // for older daemons that omit `rev`.
      const superseded =
        (item.state !== 'running' && item.state !== 'pending') ||
        (item.state === 'running' &&
          (existing.item.rev === undefined ||
            item.rev === undefined ||
            item.rev >= existing.item.rev));
      if (superseded) pending.delete(key);
    }
    if (pending.size === 0) frame.cancel();
  };
  const clear: LiveQueue['clear'] = (threadId) => {
    if (threadId === undefined) {
      pending.clear();
      frame.cancel();
      return;
    }
    const prefix = `${threadId}\0`;
    for (const key of pending.keys()) {
      if (key.startsWith(prefix)) pending.delete(key);
    }
    if (pending.size === 0) frame.cancel();
  };
  return {
    push(threadId, item) {
      if (disposed) return;
      const key = `${threadId}\0${item.id}`;
      const existing = pending.get(key);
      if (
        existing &&
        existing.item.rev !== undefined &&
        item.rev !== undefined &&
        item.rev < existing.item.rev
      ) {
        return;
      }
      pending.set(key, { threadId, item });
      frame.request();
    },
    flush,
    dropForRows,
    dropForEvent(event) {
      if (disposed || pending.size === 0) return;
      if (event.kind === 'threadDeleted' || event.thread?.deleted) {
        clear(event.threadId);
        return;
      }
      if ((event.kind === 'item' || event.kind === 'notification') && event.item) {
        dropForRows({
          items: [{ ...event.item, threadId: event.item.threadId || event.threadId }],
          deletedItems: [],
          deletedThreads: [],
        });
      }
      if (event.kind === 'retry' && event.discarded?.length) {
        dropForRows({
          items: [],
          deletedItems: event.discarded.map((id) => ({ threadId: event.threadId, id })),
          deletedThreads: [],
        });
      }
      if (event.items?.length) {
        dropForRows({
          items: event.items.map((item) => ({
            ...item,
            threadId: item.threadId || event.threadId,
          })),
          deletedItems: [],
          deletedThreads: [],
        });
      }
      if (event.status && TERMINAL_THREAD_STATUSES.has(event.status)) {
        clear(event.threadId);
      }
    },
    clear,
    dispose() {
      disposed = true;
      pending.clear();
      frame.cancel();
    },
  };
}
