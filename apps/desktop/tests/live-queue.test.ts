import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLiveQueue } from '../src/liveQueue';
import type { Item } from '../src/types';

function liveItem(
  threadId: string,
  id: string,
  text: string,
  opts: { rev?: number; state?: Item['state']; kind?: Item['kind']; tool?: Item['tool'] } = {},
): Item {
  return {
    id,
    threadId,
    kind: opts.kind ?? 'assistant',
    state: opts.state ?? 'running',
    ...(opts.rev !== undefined ? { rev: opts.rev } : {}),
    text,
    ...(opts.tool ? { tool: opts.tool } : {}),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('createLiveQueue', () => {
  it('coalesces a burst per (threadId, item.id) to the final revision on the next animation frame', () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frames.push(cb);
      return frames.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    const applied: Array<{ threadId: string; id: string; rev?: number; text?: string }> = [];
    const queue = createLiveQueue((threadId, item) =>
      applied.push({ threadId, id: item.id, rev: item.rev, text: item.text }),
    );

    for (let rev = 1; rev <= 50; rev++) {
      queue.push('t1', liveItem('t1', 'm1', `chunk ${rev}`, { rev }));
    }
    queue.push('t2', liveItem('t2', 'm2', 'other thread', { rev: 1 }));

    expect(applied).toEqual([]);
    expect(frames).toHaveLength(1);

    frames[0](16);
    expect(applied).toEqual([
      { threadId: 't1', id: 'm1', rev: 50, text: 'chunk 50' },
      { threadId: 't2', id: 'm2', rev: 1, text: 'other thread' },
    ]);
    queue.dispose();
  });

  it('ignores an older queued revision when a newer revision is already pending, and uses arrival order without rev', () => {
    const applied: Item[] = [];
    const queue = createLiveQueue((_t, item) => applied.push(item));
    queue.push('t1', liveItem('t1', 'm1', 'newer', { rev: 5 }));
    queue.push('t1', liveItem('t1', 'm1', 'stale', { rev: 4 }));
    queue.push('t1', liveItem('t1', 'm2', 'first no-rev'));
    queue.push('t1', liveItem('t1', 'm2', 'second no-rev'));
    queue.flush();
    expect(applied.map((i) => ({ id: i.id, rev: i.rev, text: i.text }))).toEqual([
      { id: 'm1', rev: 5, text: 'newer' },
      { id: 'm2', rev: undefined, text: 'second no-rev' },
    ]);
    queue.dispose();
  });

  it('still delivers the latest state via fallback timer when animation frames are paused', () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    const applied: Item[] = [];
    const queue = createLiveQueue((_t, item) => applied.push(item), 250);

    queue.push('t1', liveItem('t1', 'm1', 'first', { rev: 1 }));
    queue.push('t1', liveItem('t1', 'm1', 'final', { rev: 2 }));

    vi.advanceTimersByTime(249);
    expect(applied).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(applied.map((i) => i.text)).toEqual(['final']);
    queue.dispose();
  });

  it('drops superseded items on rows while keeping newer revisions and ignoring stale pending rows', () => {
    vi.useFakeTimers();
    const applied: Array<{ threadId: string; id: string; text?: string; rev?: number }> = [];
    const queue = createLiveQueue((threadId, item) =>
      applied.push({ threadId, id: item.id, text: item.text, rev: item.rev }),
    );

    queue.push('t1', liveItem('t1', 'm-complete', 'running copy', { rev: 5 }));
    queue.push('t1', liveItem('t1', 'm-resolved', 'running approval', { rev: 5 }));
    queue.push('t1', liveItem('t1', 'm-equal-rev', 'equal running', { rev: 5 }));
    queue.push('t1', liveItem('t1', 'm-newer-row', 'old running', { rev: 5 }));
    queue.push('t1', liveItem('t1', 'm-stale-row', 'newer live', { rev: 5 }));
    queue.push('t1', liveItem('t1', 'm-pending-row', 'running live', { rev: 5 }));
    queue.push('t1', liveItem('t1', 'm-deleted', 'deleted item', { rev: 1 }));
    queue.push('t2', liveItem('t2', 'm-del-thread', 'deleted thread', { rev: 2 }));
    queue.push('t3', liveItem('t3', 'm-untouched', 'still running', { rev: 1 }));

    queue.dropForRows({
      items: [
        liveItem('t1', 'm-complete', 'settled final', { rev: 6, state: 'complete' }),
        liveItem('t1', 'm-resolved', 'resolved control', { rev: 6, state: 'resolved' }),
        liveItem('t1', 'm-equal-rev', 'same rev row', { rev: 5, state: 'running' }),
        liveItem('t1', 'm-newer-row', 'newer running row', { rev: 6, state: 'running' }),
        liveItem('t1', 'm-stale-row', 'older running row', { rev: 4, state: 'running' }),
        liveItem('t1', 'm-pending-row', 'stale pending row', { rev: 1, state: 'pending' }),
      ],
      deletedItems: [{ threadId: 't1', id: 'm-deleted' }],
      deletedThreads: ['t2'],
    });

    queue.flush();
    expect(applied).toEqual([
      { threadId: 't1', id: 'm-stale-row', text: 'newer live', rev: 5 },
      { threadId: 't1', id: 'm-pending-row', text: 'running live', rev: 5 },
      { threadId: 't3', id: 'm-untouched', text: 'still running', rev: 1 },
    ]);
    queue.dispose();
  });

  it('preserves arrival order for revisionless older daemons when a running row follows a queued live snapshot', () => {
    vi.useFakeTimers();
    const applied: Item[] = [];
    const queue = createLiveQueue((_t, item) => applied.push(item));

    // Neither live nor row carries `rev` (older daemon): later running row supersedes queued live.
    queue.push('t1', liveItem('t1', 'm-text', 'earlier live text'));
    queue.push(
      't1',
      liveItem('t1', 'm-tool', '', {
        kind: 'tool',
        tool: { name: 'bash', arguments: { command: 'echo old' } },
      }),
    );
    // Mixed case where only one side has `rev`: cannot compare, so later running row still wins.
    queue.push('t1', liveItem('t1', 'm-mixed', 'earlier rev live', { rev: 3 }));

    queue.dropForRows({
      items: [
        liveItem('t1', 'm-text', 'later running row text'),
        liveItem('t1', 'm-tool', '', {
          kind: 'tool',
          tool: { name: 'bash', arguments: { command: 'echo new' } },
        }),
        liveItem('t1', 'm-mixed', 'later revisionless row'),
      ],
      deletedItems: [],
      deletedThreads: [],
    });

    vi.advanceTimersByTime(300);
    queue.flush();
    expect(applied).toEqual([]);
    queue.dispose();
  });

  it('clear and dispose cancel pending deliveries and ignore pushes after dispose', () => {
    vi.useFakeTimers();
    const applied: Item[] = [];
    const queue = createLiveQueue((_t, item) => applied.push(item));

    queue.push('t1', liveItem('t1', 'm1', 't1 stale'));
    queue.push('t2', liveItem('t2', 'm2', 't2 keep'));
    queue.clear('t1');
    queue.flush();
    expect(applied.map((i) => i.id)).toEqual(['m2']);

    applied.length = 0;
    queue.push('t1', liveItem('t1', 'm3', 'global clear'));
    queue.clear();
    vi.advanceTimersByTime(300);
    expect(applied).toEqual([]);

    queue.push('t1', liveItem('t1', 'm4', 'before dispose'));
    queue.dispose();
    queue.push('t1', liveItem('t1', 'm5', 'after dispose'));
    vi.advanceTimersByTime(300);
    queue.flush();
    expect(applied).toEqual([]);
  });

  it('drops superseded and discarded items across all settling RuntimeEvent shapes', () => {
    const applied: Array<{ threadId: string; id: string }> = [];
    const queue = createLiveQueue((threadId, item) => applied.push({ threadId, id: item.id }));

    queue.push('t-soft', liveItem('t-soft', 'm1', 'soft-deleted thread'));
    queue.push('t-retry', liveItem('t-retry', 'm-disc', 'discarded on retry'));
    queue.push('t-retry', liveItem('t-retry', 'm-keep', 'kept on retry'));
    queue.push('t-notif', liveItem('t-notif', 'm-notif', 'notification item'));
    queue.push('t-items', liveItem('t-items', 'm-batch', 'batch item'));
    queue.push('t-term', liveItem('t-term', 'm-term', 'terminal status'));

    queue.dropForEvent({
      kind: 'thread',
      threadId: 't-soft',
      thread: { id: 't-soft', deleted: true } as import('../src/types').Thread,
    });
    queue.dropForEvent({ kind: 'retry', threadId: 't-retry', discarded: ['m-disc'] });
    queue.dropForEvent({
      kind: 'notification',
      threadId: 't-notif',
      item: liveItem('t-notif', 'm-notif', 'final notif', { state: 'complete' }),
    });
    queue.dropForEvent({
      kind: 'thread',
      threadId: 't-items',
      items: [liveItem('t-items', 'm-batch', 'settled batch', { state: 'complete' })],
    });
    queue.dropForEvent({ kind: 'status', threadId: 't-term', status: 'idle' });

    queue.flush();
    expect(applied).toEqual([{ threadId: 't-retry', id: 'm-keep' }]);
    queue.dispose();
  });

  it('stops applying remaining batch items if dispose is called mid-flush', () => {
    const applied: string[] = [];
    const queue = createLiveQueue((_t, item) => {
      applied.push(item.id);
      if (item.id === 'm1') queue.dispose();
    });
    queue.push('t1', liveItem('t1', 'm1', 'first'));
    queue.push('t1', liveItem('t1', 'm2', 'second'));
    queue.flush();
    expect(applied).toEqual(['m1']);
  });
});
