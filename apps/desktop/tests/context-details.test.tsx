// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { SETTLE_MS, rowsStore } from '../src/rows';
import {
  DETAILS_CACHE_LIMIT,
  DETAILS_FLOOR_MS,
  refreshDetailsNow,
  resetWarmDetailsForTest,
  useDetails,
} from '../src/ThreadHeader';
import type { RuntimeEvent, ThreadDetails } from '../src/types';

const pending = vi.hoisted(() => ({
  requests: [] as ((details: unknown) => void)[],
  inputs: [] as Array<Record<string, unknown> | undefined>,
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));
vi.mock('../src/api', () => ({
  workflow: (_id: string, _op: string, input?: Record<string, unknown>) =>
    new Promise<unknown>((resolve) => {
      pending.inputs.push(input);
      pending.requests.push(resolve);
    }),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, listener: (event: { payload: unknown }) => void) => {
    pending.listeners.set(name, listener);
    return () => pending.listeners.delete(name);
  },
}));

it('keeps live compaction counts through stale refreshes and accepts fresh snapshots', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const container = document.createElement('div');
  const root = createRoot(container);
  function Probe() {
    const { details } = useDetails('thread');
    return <span>{details?.stats.compactions}</span>;
  }
  const details = (compactions: number) => ({ stats: { compactions } }) as ThreadDetails;
  let seq = 0;
  const emit = async (payload: RuntimeEvent) => {
    seq += 1;
    await act(async () =>
      rowsStore.apply({
        entries: [
          {
            tbl: 'events',
            key: String(seq),
            thread: payload.threadId,
            seq,
            row: { body: payload },
          },
        ],
        through: seq,
      }),
    );
  };
  const settle = () =>
    act(async () => {
      seq += 1;
      rowsStore.apply({
        entries: [{ tbl: 'prs', key: `pr-${seq}`, thread: 'thread', seq, row: { body: {} } }],
        through: seq,
      });
      await vi.advanceTimersByTimeAsync(SETTLE_MS + DETAILS_FLOOR_MS);
    });
  try {
    await act(async () => root.render(<Probe />));
    await emit({ threadId: 'thread', kind: 'compaction', compactions: 41 });
    await act(async () => pending.requests.shift()!(details(40)));
    expect(container.textContent).toBe('41');
    await settle();
    await emit({ threadId: 'thread', kind: 'compaction', compactions: 42 });
    expect(container.textContent).toBe('42');
    await act(async () => pending.requests.shift()!(details(41)));
    expect(container.textContent).toBe('42');
    await emit({ threadId: 'other', kind: 'compaction', compactions: 100 });
    expect(container.textContent).toBe('42');
    await settle();
    await act(async () => pending.requests.shift()!(details(43)));
    await emit({ threadId: 'thread', kind: 'compaction', compactions: 43 });
    expect(container.textContent).toBe('43');
    await settle();
    await act(async () => pending.requests.shift()!(details(43)));
    expect(pending.requests).toHaveLength(0);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

let row = 1000;
const event = (payload: RuntimeEvent) =>
  act(async () => {
    row += 1;
    rowsStore.apply({
      entries: [
        {
          tbl: 'events',
          key: String(row),
          thread: payload.threadId,
          seq: row,
          row: { body: payload },
        },
      ],
      through: row,
    });
  });

it('keeps a provider count that arrives before the first details load', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  function Probe() {
    const { details } = useDetails('early');
    return <span>{details?.stats.usage?.used ?? 'none'}</span>;
  }
  try {
    await act(async () => root.render(<Probe />));
    await event({ threadId: 'early', kind: 'usage', used: 27200, window: 272000 });
    await act(async () =>
      pending.requests.shift()!({ stats: { usage: null, context: null } } as ThreadDetails),
    );
    expect(container.textContent).toBe('27200');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('replays only the events that arrived after the accepted first details request', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const container = document.createElement('div');
  const root = createRoot(container);
  function Probe() {
    const { details } = useDetails('resynced');
    return (
      <span>
        {details?.stats.compactions}:{details?.stats.usage?.used ?? 'none'}
      </span>
    );
  }
  try {
    await act(async () => root.render(<Probe />));
    await event({ threadId: 'resynced', kind: 'compaction', compactions: 41 });
    await act(async () => {
      rowsStore.invalidate();
      await vi.advanceTimersByTimeAsync(SETTLE_MS + DETAILS_FLOOR_MS);
    });
    await act(async () =>
      pending.requests.shift()!({ stats: { compactions: 40 } } as ThreadDetails),
    );
    await act(async () => vi.advanceTimersByTimeAsync(SETTLE_MS + DETAILS_FLOOR_MS));
    await act(async () =>
      pending.requests.shift()!({
        stats: { compactions: 42, usage: { used: 1000, window: 272000 }, context: null },
      } as unknown as ThreadDetails),
    );
    expect(container.textContent).toBe('42:1000');
    expect(pending.requests).toHaveLength(0);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('marks a reply from the hub replica as owner offline and refetches when hosts change until the owner answers', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  function Probe() {
    const { details } = useDetails('peer-thread');
    return (
      <span>{details?.ownerOffline ? 'owner offline' : details?.stats.skillsRead.join(',')}</span>
    );
  }
  const details = (skillsRead: string[], ownerOffline?: boolean) =>
    ({ thread: { host: 'vm' }, stats: { skillsRead }, ownerOffline }) as ThreadDetails;
  const hosts = (state: 'reconnecting' | 'connected', rttMs: number) =>
    act(async () =>
      pending.listeners.get('river-pilot-hosts')!({
        payload: {
          hosts: [
            { id: 'vm', state },
            { id: 'other', state: 'connected', rttMs },
          ],
        },
      }),
    );
  vi.useFakeTimers();
  let seq = 2_000_000;
  const prsChanged = () =>
    act(async () => {
      seq += 1;
      rowsStore.apply({
        entries: [
          { tbl: 'prs', key: `peer-pr-${seq}`, thread: 'peer-thread', seq, row: { body: {} } },
        ],
        through: seq,
      });
      await vi.advanceTimersByTimeAsync(SETTLE_MS + DETAILS_FLOOR_MS);
    });
  try {
    await act(async () => root.render(<Probe />));
    await act(async () => pending.requests.shift()!(details(['release'])));
    expect(container.textContent).toBe('release');
    await hosts('connected', 12);
    expect(pending.requests).toHaveLength(0);
    await prsChanged();
    await act(async () => pending.requests.shift()!(details([], true)));
    expect(container.textContent).toBe('owner offline');
    await hosts('reconnecting', 12);
    await hosts('reconnecting', 16);
    expect(pending.requests).toHaveLength(0);
    await hosts('connected', 16);
    await act(async () => pending.requests.shift()!(details(['release', 'ship'])));
    expect(container.textContent).toBe('release,ship');
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('keeps live usage that arrives between asking for details and the reply', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  function Probe() {
    const { details } = useDetails('thread');
    return <span>{details?.stats.usage?.used ?? 'none'}</span>;
  }
  try {
    await act(async () => root.render(<Probe />));
    expect(pending.requests).toHaveLength(1);
    await act(async () =>
      rowsStore.apply({
        entries: [
          {
            tbl: 'events',
            key: 'usage-between',
            thread: 'thread',
            seq: 3_000_001,
            row: {
              body: {
                threadId: 'thread',
                kind: 'usage',
                used: 27200,
                estimated: false,
                window: 272000,
                trigger: 197600,
              },
            },
          },
        ],
        through: 3_000_001,
      }),
    );
    await act(async () => pending.requests.shift()!({ stats: {} } as ThreadDetails));
    expect(container.textContent).toBe('27200');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('never supersedes a details reply slower than the refetch floor while rows keep changing', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const container = document.createElement('div');
  const root = createRoot(container);
  function Probe() {
    const { details } = useDetails('slow');
    return <span>{details?.stats.compactions ?? 'none'}</span>;
  }
  let seq = 5000;
  const touch = () =>
    act(async () => {
      seq += 1;
      rowsStore.apply({
        entries: [{ tbl: 'prs', key: `slow-${seq}`, thread: 'slow', seq, row: { body: {} } }],
        through: seq,
      });
      await vi.advanceTimersByTimeAsync(SETTLE_MS);
    });
  try {
    await act(async () => root.render(<Probe />));
    await act(async () =>
      pending.requests.shift()!({ stats: { compactions: 1 } } as ThreadDetails),
    );
    await act(async () => vi.advanceTimersByTimeAsync(DETAILS_FLOOR_MS));
    await touch();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(pending.requests).toHaveLength(1);
    for (let second = 0; second < 15; second++) {
      await touch();
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
    }
    expect(pending.requests).toHaveLength(1);
    await act(async () =>
      pending.requests.shift()!({ stats: { compactions: 2 } } as ThreadDetails),
    );
    expect(container.textContent).toBe('2');
  } finally {
    pending.requests.length = 0;
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it("refetches at once, past the floor, when the user's own action changed the details", async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const container = document.createElement('div');
  const root = createRoot(container);
  function Probe() {
    const { details } = useDetails('acted');
    return <span>{details?.stats.compactions ?? 'none'}</span>;
  }
  const reply = (compactions: number) =>
    act(async () => pending.requests.shift()!({ stats: { compactions } } as ThreadDetails));
  try {
    await act(async () => root.render(<Probe />));
    await reply(1);
    expect(pending.requests).toHaveLength(0);
    await act(async () => refreshDetailsNow('acted'));
    expect(pending.requests).toHaveLength(1);
    await act(async () => refreshDetailsNow('acted'));
    expect(pending.requests).toHaveLength(1);
    await reply(2);
    expect(pending.requests).toHaveLength(1);
    await reply(3);
    expect(container.textContent).toBe('3');
    await act(async () => refreshDetailsNow('other'));
    expect(pending.requests).toHaveLength(0);
  } finally {
    pending.requests.length = 0;
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('keeps warmDetails LRU capacity at 64 threads to match transcript retention', () => {
  expect(DETAILS_CACHE_LIMIT).toBe(64);
});

it('caps warmDetails and useDetails cached entries to an LRU of DETAILS_CACHE_LIMIT threads', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  resetWarmDetailsForTest();
  const container = document.createElement('div');
  const root = createRoot(container);
  const snapshots: Array<number | undefined> = [];
  function Probe({ id }: { id: string }) {
    const { details } = useDetails(id);
    snapshots.push(details?.stats.compactions);
    return <span>{details?.stats.compactions ?? 'cold'}</span>;
  }
  const visit = async (id: string, compactions: number) => {
    await act(async () => root.render(<Probe id={id} />));
    await act(async () => pending.requests.shift()!({ stats: { compactions } } as ThreadDetails));
  };
  try {
    // Fill exactly DETAILS_CACHE_LIMIT threads (lru-0 .. lru-63).
    for (let i = 0; i < DETAILS_CACHE_LIMIT; i++) {
      await visit(`lru-${i}`, i + 1);
    }
    // Revisit lru-0 within DETAILS_FLOOR_MS so it becomes MRU without issuing a redundant RPC;
    // lru-1 is now the oldest (LRU).
    await act(async () => root.render(<Probe id="lru-0" />));
    expect(pending.requests).toHaveLength(0);
    // Visiting one more thread must evict lru-1 while keeping lru-0 and lru-2..63.
    await visit('lru-overflow', 999);

    // Returning to lru-1 starts cold (evicted from both local cached and warmDetails).
    snapshots.length = 0;
    await act(async () => root.render(<Probe id="lru-1" />));
    expect(snapshots[0]).toBeUndefined();
    expect(container.textContent).toBe('cold');
    await act(async () =>
      pending.requests.shift()!({ stats: { compactions: 202 } } as ThreadDetails),
    );

    // Returning to lru-0 renders warm immediately on the first frame (not evicted)
    // and honors DETAILS_FLOOR_MS without refetching.
    snapshots.length = 0;
    await act(async () => root.render(<Probe id="lru-0" />));
    expect(snapshots[0]).toBe(1);
    expect(pending.requests).toHaveLength(0);

    // A freshly mounted consumer also sees warmDetails capped to DETAILS_CACHE_LIMIT
    // (lru-2 was evicted when lru-1 was re-inserted above).
    await act(async () => root.unmount());
    const fresh = createRoot(container);
    try {
      snapshots.length = 0;
      await act(async () => fresh.render(<Probe id="lru-2" />));
      expect(snapshots[0]).toBeUndefined();
      await act(async () =>
        pending.requests.shift()!({ stats: { compactions: 3 } } as ThreadDetails),
      );
    } finally {
      await act(async () => fresh.unmount());
    }
  } finally {
    pending.requests.length = 0;
    resetWarmDetailsForTest();
    vi.unstubAllGlobals();
  }
});

it('deduplicates details RPCs and shares live updates across concurrent consumers of the same thread', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  resetWarmDetailsForTest();
  pending.requests.length = 0;
  const container = document.createElement('div');
  const root = createRoot(container);
  function Consumer({ label }: { label: string }) {
    const { details } = useDetails('shared-thread');
    return <span data-consumer={label}>{details?.stats.usage?.used ?? 'none'}</span>;
  }
  try {
    await act(async () =>
      root.render(
        <>
          <Consumer label="chat" />
          <Consumer label="pane" />
          <Consumer label="status" />
        </>,
      ),
    );
    // Three simultaneous consumers share exactly one details RPC.
    expect(pending.requests).toHaveLength(1);
    await act(async () =>
      pending.requests.shift()!({
        stats: { usage: { used: 1200, window: 200_000 }, context: null },
      } as unknown as ThreadDetails),
    );
    expect(container.querySelector('[data-consumer="chat"]')?.textContent).toBe('1200');
    expect(container.querySelector('[data-consumer="pane"]')?.textContent).toBe('1200');
    expect(container.querySelector('[data-consumer="status"]')?.textContent).toBe('1200');
    // Live usage updates fan out to all consumers without issuing another RPC.
    await event({ threadId: 'shared-thread', kind: 'usage', used: 2400, window: 200_000 });
    expect(container.querySelector('[data-consumer="chat"]')?.textContent).toBe('2400');
    expect(container.querySelector('[data-consumer="pane"]')?.textContent).toBe('2400');
    expect(pending.requests).toHaveLength(0);
  } finally {
    pending.requests.length = 0;
    await act(async () => root.unmount());
    resetWarmDetailsForTest();
    vi.unstubAllGlobals();
  }
});

it('rejects stale replies from an earlier acquisition so A -> B -> A never overwrites fresher details', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  resetWarmDetailsForTest();
  pending.requests.length = 0;
  const container = document.createElement('div');
  const root = createRoot(container);
  function Probe({ id }: { id: string }) {
    const { details } = useDetails(id);
    return <span>{details?.stats.compactions ?? 'none'}</span>;
  }
  try {
    await act(async () => root.render(<Probe id="reacquire-a" />));
    const staleReplyA = pending.requests.shift()!;
    await act(async () => root.render(<Probe id="reacquire-b" />));
    pending.requests.shift()!({ stats: { compactions: 1 } } as ThreadDetails);
    await act(async () => root.render(<Probe id="reacquire-a" />));
    const freshReplyA = pending.requests.shift()!;

    // Newer acquisition resolves first with compactions = 9.
    await act(async () => freshReplyA({ stats: { compactions: 9 } } as ThreadDetails));
    expect(container.textContent).toBe('9');

    // Older acquisition resolves late with compactions = 2 — must be dropped, not written to warmDetails.
    await act(async () => staleReplyA({ stats: { compactions: 2 } } as ThreadDetails));
    expect(container.textContent).toBe('9');

    // A subsequent live event must keep the fresh details (compactions = 9), not the dropped stale reply.
    await event({ threadId: 'reacquire-a', kind: 'usage', used: 500, window: 200_000 });
    expect(container.textContent).toBe('9');
  } finally {
    pending.requests.length = 0;
    await act(async () => root.unmount());
    resetWarmDetailsForTest();
    vi.unstubAllGlobals();
  }
});

it('never evicts an actively subscribed thread from warmDetails when visiting more than DETAILS_CACHE_LIMIT other threads', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  resetWarmDetailsForTest();
  pending.requests.length = 0;
  const container = document.createElement('div');
  const root = createRoot(container);
  function Split({ other }: { other: string }) {
    const pinned = useDetails('pinned-pane');
    const visiting = useDetails(other);
    return (
      <span data-pinned={pinned.details?.stats.usage?.used ?? 'none'}>
        {visiting.details?.stats.compactions ?? 'cold'}
      </span>
    );
  }
  try {
    await act(async () => root.render(<Split other="visit-0" />));
    await act(async () =>
      pending.requests.shift()!({
        stats: { usage: { used: 111, window: 200_000 }, compactions: 1 },
      } as unknown as ThreadDetails),
    );
    await act(async () =>
      pending.requests.shift()!({ stats: { compactions: 10 } } as ThreadDetails),
    );

    // Visit DETAILS_CACHE_LIMIT + 4 distinct threads in the other pane while pinned-pane stays mounted.
    for (let i = 1; i <= DETAILS_CACHE_LIMIT + 4; i++) {
      await act(async () => root.render(<Split other={`visit-${i}`} />));
      await act(async () =>
        pending.requests.shift()!({ stats: { compactions: 10 + i } } as ThreadDetails),
      );
    }

    // Pinned pane still holds its details and still receives live usage events.
    expect(container.querySelector('span')?.getAttribute('data-pinned')).toBe('111');
    await event({ threadId: 'pinned-pane', kind: 'usage', used: 222, window: 200_000 });
    expect(container.querySelector('span')?.getAttribute('data-pinned')).toBe('222');
  } finally {
    pending.requests.length = 0;
    await act(async () => root.unmount());
    resetWarmDetailsForTest();
    vi.unstubAllGlobals();
  }
});

it('honors DETAILS_FLOOR_MS across unmount/remount, tracks background row changes, and sends since deltas', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  resetWarmDetailsForTest();
  pending.requests.length = 0;
  pending.inputs.length = 0;
  const container = document.createElement('div');
  const root = createRoot(container);
  let renders = 0;
  function Probe({ id }: { id: string }) {
    renders += 1;
    const { details } = useDetails(id);
    const prTitle = details?.prs?.[0]?.title ?? 'none';
    return (
      <span>
        {details?.stats.compactions ?? 'cold'}:{prTitle}
      </span>
    );
  }
  try {
    // Initial cold mount fetches whole details (no `since` token).
    await act(async () => root.render(<Probe id="floor-a" />));
    expect(pending.requests).toHaveLength(1);
    expect(pending.inputs.shift()).toEqual({ milestones: 'newest' });
    await act(async () =>
      pending.requests.shift()!({
        token: 'tok-1',
        localTime: '2026-12-28T10:00:00Z',
        prs: [{ id: 'pr-1', title: 'Initial' }],
        stats: { compactions: 5 },
      }),
    );
    expect(container.textContent).toBe('5:Initial');

    // Switch away to floor-b and back to floor-a well within DETAILS_FLOOR_MS:
    // floor-a renders warm immediately with zero new RPC.
    await act(async () => root.render(<Probe id="floor-b" />));
    expect(pending.requests).toHaveLength(1);
    pending.inputs.shift();
    await act(async () =>
      pending.requests.shift()!({ token: 'tok-b', prs: [], stats: { compactions: 1 } }),
    );
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    await act(async () => root.render(<Probe id="floor-a" />));
    expect(container.textContent).toBe('5:Initial');
    expect(pending.requests).toHaveLength(0);

    // Switch away again, emit a PR row change for floor-a while unmounted,
    // then return within DETAILS_FLOOR_MS: still no immediate RPC, but a deferred
    // refresh fires once DETAILS_FLOOR_MS elapses and sends `since: 'tok-1'`.
    await act(async () => root.render(<Probe id="floor-b" />));
    expect(pending.requests).toHaveLength(0);
    await act(async () => {
      rowsStore.apply({
        entries: [
          { tbl: 'prs', key: 'pr-1', thread: 'floor-a', seq: 9_000_001, row: { body: {} } },
        ],
        through: 9_000_001,
      });
    });
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    await act(async () => root.render(<Probe id="floor-a" />));
    expect(pending.requests).toHaveLength(0);
    await act(async () => vi.advanceTimersByTimeAsync(DETAILS_FLOOR_MS));
    expect(pending.requests).toHaveLength(1);
    expect(pending.inputs.shift()).toEqual({ milestones: 'newest', since: 'tok-1' });

    // Apply a keyed-row delta reply: updates PR title and keeps stats intact.
    await act(async () =>
      pending.requests.shift()!({
        delta: true,
        token: 'tok-2',
        changes: {
          localTime: { value: '2026-12-28T10:00:12Z' },
          prs: { key: 'id', rows: [{ id: 'pr-1', title: 'Updated via delta' }] },
        },
      }),
    );
    expect(container.textContent).toBe('5:Updated via delta');

    // After DETAILS_FLOOR_MS elapses, remounting sends `since: 'tok-2'`.
    // A localTime-only unchanged delta avoids notifying subscribers (zero extra rerender).
    await act(async () => root.render(<Probe id="floor-b" />));
    // `floor-b` itself is past DETAILS_FLOOR_MS now, so it sends its own `since: 'tok-b'` delta.
    expect(pending.requests).toHaveLength(1);
    expect(pending.inputs.shift()).toEqual({ milestones: 'newest', since: 'tok-b' });
    await act(async () =>
      pending.requests.shift()!({
        delta: true,
        token: 'tok-b',
        changes: { localTime: { value: '2026-12-28T10:00:14Z' } },
      }),
    );
    await act(async () => vi.advanceTimersByTimeAsync(DETAILS_FLOOR_MS));
    await act(async () => root.render(<Probe id="floor-a" />));
    expect(pending.requests).toHaveLength(1);
    expect(pending.inputs.shift()).toEqual({ milestones: 'newest', since: 'tok-2' });
    const rendersBeforeDelta = renders;
    await act(async () =>
      pending.requests.shift()!({
        delta: true,
        token: 'tok-2',
        changes: { localTime: { value: '2026-12-28T10:00:25Z' } },
      }),
    );
    expect(renders).toBe(rendersBeforeDelta);
    expect(container.textContent).toBe('5:Updated via delta');

    // Calling refreshDetailsNow while unmounted bypasses DETAILS_FLOOR_MS on next mount.
    await act(async () => root.render(<Probe id="floor-b" />));
    // `floor-b` is also past DETAILS_FLOOR_MS after the 10s advance above; drain its delta.
    expect(pending.requests).toHaveLength(1);
    pending.inputs.shift();
    await act(async () =>
      pending.requests.shift()!({
        delta: true,
        token: 'tok-b',
        changes: { localTime: { value: '2026-12-28T10:00:25Z' } },
      }),
    );
    refreshDetailsNow('floor-a');
    await act(async () => root.render(<Probe id="floor-a" />));
    expect(pending.requests).toHaveLength(1);
    expect(pending.inputs.shift()).toEqual({ milestones: 'newest', since: 'tok-2' });
    await act(async () =>
      pending.requests.shift()!({
        token: 'tok-3',
        prs: [{ id: 'pr-1', title: 'Forced' }],
        stats: { compactions: 6 },
      }),
    );
    expect(container.textContent).toBe('6:Forced');
  } finally {
    pending.requests.length = 0;
    pending.inputs.length = 0;
    await act(async () => root.unmount());
    resetWarmDetailsForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('preserves dirty state across unmount/remount before a floor-deferred refresh fires', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  resetWarmDetailsForTest();
  pending.requests.length = 0;
  pending.inputs.length = 0;
  const container = document.createElement('div');
  const root = createRoot(container);
  function Probe({ id }: { id: string }) {
    const { details } = useDetails(id);
    return <span>{details?.prs?.[0]?.title ?? 'cold'}</span>;
  }
  try {
    // Load persist-a and persist-b.
    await act(async () => root.render(<Probe id="persist-a" />));
    await act(async () =>
      pending.requests.shift()!({
        token: 'pa-1',
        prs: [{ id: 'pr-1', title: 'v1' }],
        stats: { compactions: 1 },
      }),
    );
    pending.inputs.shift();
    expect(container.textContent).toBe('v1');

    // Case 1: Row change arrives WHILE persist-a is mounted; user switches away before
    // DETAILS_FLOOR_MS fires, then returns within DETAILS_FLOOR_MS -> must still refresh at floor.
    await act(async () => {
      rowsStore.apply({
        entries: [
          { tbl: 'prs', key: 'pr-1', thread: 'persist-a', seq: 9_100_001, row: { body: {} } },
        ],
        through: 9_100_001,
      });
    });
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    await act(async () => root.render(<Probe id="persist-b" />));
    await act(async () =>
      pending.requests.shift()!({ token: 'pb-1', prs: [], stats: { compactions: 0 } }),
    );
    pending.inputs.shift();
    await act(async () => vi.advanceTimersByTimeAsync(1_000));

    // Return to persist-a within floor (arms deferred timer), then switch away AGAIN before
    // the deferred timer fires, then return a second time within floor.
    await act(async () => root.render(<Probe id="persist-a" />));
    expect(pending.requests).toHaveLength(0);
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    await act(async () => root.render(<Probe id="persist-b" />));
    expect(pending.requests).toHaveLength(0);
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    await act(async () => root.render(<Probe id="persist-a" />));
    expect(pending.requests).toHaveLength(0);

    // Once the remaining floor elapses, the deferred refresh must fire and update the UI.
    await act(async () => vi.advanceTimersByTimeAsync(DETAILS_FLOOR_MS));
    expect(pending.requests).toHaveLength(1);
    expect(pending.inputs.shift()).toEqual({ milestones: 'newest', since: 'pa-1' });
    await act(async () =>
      pending.requests.shift()!({
        delta: true,
        token: 'pa-2',
        changes: { prs: { key: 'id', rows: [{ id: 'pr-1', title: 'v2' }] } },
      }),
    );
    expect(container.textContent).toBe('v2');
  } finally {
    pending.requests.length = 0;
    pending.inputs.length = 0;
    await act(async () => root.unmount());
    resetWarmDetailsForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('updates the subscriber snapshot when an in-flight refresh reply lands while unmounted', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  resetWarmDetailsForTest();
  pending.requests.length = 0;
  pending.inputs.length = 0;
  const container = document.createElement('div');
  const root = createRoot(container);
  function Probe({ id }: { id: string }) {
    const { details } = useDetails(id);
    return <span>{details?.prs?.[0]?.title ?? 'cold'}</span>;
  }
  try {
    // Initial load of away-a.
    await act(async () => root.render(<Probe id="away-a" />));
    await act(async () =>
      pending.requests.shift()!({
        token: 'aa-1',
        prs: [{ id: 'pr-1', title: 'Initial' }],
        stats: { compactions: 1 },
      }),
    );
    pending.inputs.shift();
    expect(container.textContent).toBe('Initial');

    // Start a refresh while mounted, then unmount to away-b before the reply arrives.
    await act(async () => refreshDetailsNow('away-a'));
    expect(pending.requests).toHaveLength(1);
    const inFlightReplyA = pending.requests.shift()!;
    pending.inputs.shift();
    await act(async () => root.render(<Probe id="away-b" />));
    await act(async () =>
      pending.requests.shift()!({ token: 'ab-1', prs: [], stats: { compactions: 0 } }),
    );
    pending.inputs.shift();

    // Reply for away-a lands while away-a is unmounted.
    await act(async () =>
      inFlightReplyA({
        delta: true,
        token: 'aa-2',
        changes: { prs: { key: 'id', rows: [{ id: 'pr-1', title: 'Refreshed While Away' }] } },
      }),
    );

    // Returning to away-a within DETAILS_FLOOR_MS must immediately display the refreshed snapshot
    // with zero extra RPC.
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    await act(async () => root.render(<Probe id="away-a" />));
    expect(container.textContent).toBe('Refreshed While Away');
    expect(pending.requests).toHaveLength(0);
  } finally {
    pending.requests.length = 0;
    pending.inputs.length = 0;
    await act(async () => root.unmount());
    resetWarmDetailsForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('preserves row invalidations arriving while a cold unmounted first details load is in flight', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  resetWarmDetailsForTest();
  pending.requests.length = 0;
  pending.inputs.length = 0;
  const container = document.createElement('div');
  const root = createRoot(container);
  function Probe({ id }: { id: string }) {
    const { details } = useDetails(id);
    return <span>{details?.prs?.[0]?.title ?? 'cold'}</span>;
  }
  try {
    // Cold mount cold-a, then unmount to cold-b BEFORE the first reply arrives.
    await act(async () => root.render(<Probe id="cold-a" />));
    expect(pending.requests).toHaveLength(1);
    const staleFirstReplyA = pending.requests.shift()!;
    pending.inputs.shift();

    await act(async () => root.render(<Probe id="cold-b" />));
    await act(async () =>
      pending.requests.shift()!({ token: 'cb-1', prs: [], stats: { compactions: 0 } }),
    );
    pending.inputs.shift();

    // A PR row change arrives for cold-a while unmounted and before its first reply lands.
    await act(async () => {
      rowsStore.apply({
        entries: [{ tbl: 'prs', key: 'pr-1', thread: 'cold-a', seq: 9_200_001, row: { body: {} } }],
        through: 9_200_001,
      });
    });

    // The pre-change first reply now lands while cold-a is still unmounted.
    await act(async () =>
      staleFirstReplyA({
        token: 'ca-1',
        prs: [{ id: 'pr-1', title: 'Stale First' }],
        stats: { compactions: 1 },
      }),
    );

    // Remounting cold-a within DETAILS_FLOOR_MS renders warm immediately without bypassing
    // the floor, AND arms a deferred refresh so the stale first reply is reconciled at the floor.
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    await act(async () => root.render(<Probe id="cold-a" />));
    expect(container.textContent).toBe('Stale First');
    expect(pending.requests).toHaveLength(0);

    await act(async () => vi.advanceTimersByTimeAsync(DETAILS_FLOOR_MS));
    expect(pending.requests).toHaveLength(1);
    expect(pending.inputs.shift()).toEqual({ milestones: 'newest', since: 'ca-1' });
    await act(async () =>
      pending.requests.shift()!({
        delta: true,
        token: 'ca-2',
        changes: {
          prs: { key: 'id', rows: [{ id: 'pr-1', title: 'Fresh After Cold Invalidation' }] },
        },
      }),
    );
    expect(container.textContent).toBe('Fresh After Cold Invalidation');
  } finally {
    pending.requests.length = 0;
    pending.inputs.length = 0;
    await act(async () => root.unmount());
    resetWarmDetailsForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('preserves live usage and context updates when a whole or delta refresh reply lands while unmounted', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  resetWarmDetailsForTest();
  pending.requests.length = 0;
  pending.inputs.length = 0;
  const container = document.createElement('div');
  const root = createRoot(container);
  function Probe({ id }: { id: string }) {
    const { details } = useDetails(id);
    return (
      <span>
        {details?.prs?.[0]?.title ?? 'none'}:{details?.stats.usage?.used ?? 'none'}:
        {details?.stats.context?.conversation ?? 'none'}
      </span>
    );
  }
  const breakdown = (conversation: number) => ({
    system: 100,
    projectDocs: 0,
    skills: 0,
    tools: 0,
    summary: 0,
    conversation,
  });
  try {
    // Initial warm load for live-a.
    await act(async () => root.render(<Probe id="live-a" />));
    await act(async () =>
      pending.requests.shift()!({
        token: 'la-1',
        prs: [{ id: 'pr-1', title: 'v1' }],
        stats: {
          usage: { used: 1000, window: 200_000 },
          context: breakdown(1000),
        },
      }),
    );
    pending.inputs.shift();
    expect(container.textContent).toBe('v1:1000:1000');

    // Case 1 (whole reply): start refresh, unmount to live-b, receive newer usage & context
    // events while unmounted, then land the stale pre-event whole reply.
    await act(async () => refreshDetailsNow('live-a'));
    const wholeReplyA = pending.requests.shift()!;
    pending.inputs.shift();
    await act(async () => root.render(<Probe id="live-b" />));
    await act(async () =>
      pending.requests.shift()!({ token: 'lb-1', prs: [], stats: { usage: null, context: null } }),
    );
    pending.inputs.shift();

    await event({ threadId: 'live-a', kind: 'usage', used: 4200, window: 200_000 });
    await event({
      threadId: 'live-a',
      kind: 'context',
      breakdown: breakdown(4200),
    } as unknown as RuntimeEvent);

    await act(async () =>
      wholeReplyA({
        token: 'la-2',
        prs: [{ id: 'pr-1', title: 'v2-whole' }],
        stats: {
          usage: { used: 1000, window: 200_000 },
          context: breakdown(1000),
        },
      }),
    );

    // Remounting live-a within DETAILS_FLOOR_MS must show the refreshed PR title AND keep
    // the newer live usage/context stats without needing another RPC.
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    await act(async () => root.render(<Probe id="live-a" />));
    expect(container.textContent).toBe('v2-whole:4200:4200');
    expect(pending.requests).toHaveLength(0);

    // Case 2 (nonempty delta reply): start refresh, unmount, receive newer usage/context
    // events, then land a nonempty delta carrying older stats + new PR title.
    await act(async () => refreshDetailsNow('live-a'));
    const deltaReplyA = pending.requests.shift()!;
    pending.inputs.shift();
    await act(async () => root.render(<Probe id="live-b" />));
    expect(pending.requests).toHaveLength(0);

    await event({ threadId: 'live-a', kind: 'usage', used: 8800, window: 200_000 });
    await event({
      threadId: 'live-a',
      kind: 'context',
      breakdown: breakdown(8800),
    } as unknown as RuntimeEvent);

    await act(async () =>
      deltaReplyA({
        delta: true,
        token: 'la-3',
        changes: {
          prs: { key: 'id', rows: [{ id: 'pr-1', title: 'v3-delta' }] },
          stats: {
            value: {
              usage: { used: 4200, window: 200_000 },
              context: breakdown(4200),
            },
          },
        },
      }),
    );

    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    await act(async () => root.render(<Probe id="live-a" />));
    expect(container.textContent).toBe('v3-delta:8800:8800');
    expect(pending.requests).toHaveLength(0);
  } finally {
    pending.requests.length = 0;
    pending.inputs.length = 0;
    await act(async () => root.unmount());
    resetWarmDetailsForTest();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
