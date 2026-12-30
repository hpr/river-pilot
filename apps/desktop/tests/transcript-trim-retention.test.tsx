// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { ThreadChat } from '../src/ThreadChat';
import { DaemonCapabilities } from '../src/hooks';
import { findTranscriptItem } from '../src/riverPilotLinks';
import { rowsStore, type Entry } from '../src/rows';
import {
  createTranscriptCache,
  followTurnsTrim,
  type TranscriptPage,
  type TranscriptRange,
} from '../src/transcripts';
import { MAX_RETAINED_TURN_ROWS, resetTurnPaging } from '../src/useTurns';
import type { TurnEntry } from '../src/transcriptView';
import { defaultConfig, type Item, type Thread } from '../src/types';

vi.mock('../src/compose', () => ({
  useLaunchCommitted: () => true,
  launchCommitted: () => Promise.resolve(),
}));
vi.mock('../src/Markdown', () => ({
  Markdown: ({ text }: { text: string }) => <p>{text}</p>,
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/ThreadHeader', () => ({ ThreadHeader: () => null }));
vi.mock('../src/SessionRestore', () => ({ ResumeThread: () => null }));
vi.mock('../src/api', () => ({
  act: vi.fn(async () => ({})),
  workflow: vi.fn(async () => null),
  backend: vi.fn(async () => ({ docs: [], skills: [], invalidSkills: [] })),
}));

const VIEWPORT_HEIGHT = 600;
const ROW_HEIGHT = 80;
// 3× MAX_RETAINED_TURN_ROWS (150 turns = 600 items per thread), crossing the
// 50-turn trim boundary across multiple full windows while keeping jsdom fast.
const RETENTION_TURNS = MAX_RETAINED_TURN_ROWS * 3;
const STREAM_BATCH_SIZE = 25;

let container: HTMLDivElement;
let root: Root;
let disposeLayout: () => void;
let scrollElementTo: (el: HTMLElement, top: number) => void;
const fail = vi.fn();
const fork = vi.fn(async () => {});
const openPalette = vi.fn();

interface SyntheticThreadHistory {
  threadId: string;
  turns: Entry[];
  items: Item[];
  byId: Map<string, Item>;
  bySeq: Map<number, Item>;
}

/** Builds `turnCount` turns (4 items each: user, reasoning, bash tool, assistant reply). */
function buildSyntheticHistory(threadId: string, turnCount: number): SyntheticThreadHistory {
  const turns: Entry[] = [];
  const items: Item[] = [];
  const byId = new Map<string, Item>();
  const bySeq = new Map<number, Item>();
  const reasoningChunk = 'Inspecting module boundaries and verifying invariants. '.repeat(24);
  const toolOutputChunk = 'PASS tests/core/worker.test.ts (142 ms)\n'.repeat(100);
  const replyChunk = 'Completed step and verified tests pass without regressions. '.repeat(24);

  for (let t = 0; t < turnCount; t++) {
    const baseSeq = t * 4 + 1;
    const at = `2026-12-29T00:${String(Math.floor(t / 6)).padStart(2, '0')}:${String((t % 6) * 10).padStart(2, '0')}Z`;
    const user: Item = {
      id: `user-${threadId}-${t}`,
      threadId,
      seq: baseSeq,
      rev: baseSeq,
      kind: 'user',
      state: 'complete',
      at,
      text: `Step ${t}: run check and summarize findings`,
      message: { type: 'text', text: `Step ${t}: run check and summarize findings` },
    };
    const reasoning: Item = {
      id: `reason-${threadId}-${t}`,
      threadId,
      seq: baseSeq + 1,
      rev: baseSeq + 1,
      kind: 'reasoning',
      state: 'complete',
      at,
      text: `Turn ${t} reasoning: ${reasoningChunk}`,
    };
    const tool: Item = {
      id: `tool-${threadId}-${t}`,
      threadId,
      seq: baseSeq + 2,
      rev: baseSeq + 2,
      kind: 'tool',
      state: 'complete',
      at,
      text: `Tool output ${t}`,
      tool: {
        name: 'bash',
        arguments: { command: `cargo test --test step_${t}` },
        output: `Turn ${t}:\n${toolOutputChunk}`,
      },
    };
    const assistant: Item = {
      id: `reply-${threadId}-${t}`,
      threadId,
      seq: baseSeq + 3,
      rev: baseSeq + 3,
      kind: 'assistant',
      state: 'complete',
      at,
      text: `Reply ${t}: ${replyChunk}`,
    };
    for (const item of [user, reasoning, tool, assistant]) {
      items.push(item);
      byId.set(item.id, item);
      bySeq.set(item.seq!, item);
    }
    const rowEntries: TurnEntry[] = [
      {
        id: user.id,
        seq: user.seq,
        rev: user.rev,
        kind: 'user',
        state: 'complete',
        at,
        text: user.text,
        message: { type: 'text', text: '' },
      },
      {
        kind: 'work',
        id: `work-${threadId}-${t}`,
        seq: reasoning.seq!,
        through: tool.seq!,
        events: 2,
        startAt: at,
        endAt: at,
        unfinished: 0,
        lastTool: 'bash',
      },
      {
        id: assistant.id,
        seq: assistant.seq,
        rev: assistant.rev,
        kind: 'assistant',
        state: 'complete',
        at,
        text: assistant.text,
      },
    ];
    turns.push({
      seq: baseSeq + 3,
      tbl: 'turns',
      key: JSON.stringify([threadId, baseSeq]),
      thread: threadId,
      row: { seq: baseSeq, through: baseSeq + 3, body: { entries: rowEntries } },
    });
  }
  return { threadId, turns, items, byId, bySeq };
}

function makeThread(id: string, patch: Partial<Thread> = {}): Thread {
  return {
    id,
    title: `Thread ${id}`,
    cwd: '/tmp/repo',
    model: '',
    effort: '',
    window: 0,
    contextWindow: null,
    instructions: '',
    placement: 'active',
    hold: '',
    position: 0,
    draft: '',
    document: '',
    scroll: 0,
    status: 'idle',
    unread: false,
    untitled: false,
    queuePaused: false,
    warp: null,
    ...patch,
  };
}

function setupLayout() {
  const scrollTops = new WeakMap<HTMLElement, number>();
  let cachedContent: Element | null = null;
  let cachedBoxes: {
    totalHeight: number;
    boxes: Map<Element, { top: number; height: number }>;
  } | null = null;
  const domInvalidator = new MutationObserver(() => {
    cachedBoxes = null;
  });
  domInvalidator.observe(container, { childList: true, subtree: true, attributes: true });
  const rowBoxes = (content: Element) => {
    if (cachedBoxes && cachedContent === content) return cachedBoxes;
    const boxes = new Map<Element, { top: number; height: number }>();
    let top = 0;
    for (const child of content.children) {
      const height = child.classList.contains('message') ? ROW_HEIGHT : 0;
      boxes.set(child, { top, height });
      top += height;
    }
    cachedContent = content;
    cachedBoxes = { totalHeight: top, boxes };
    return cachedBoxes;
  };
  const floorHeight = (viewport: HTMLElement) => {
    const content = viewport.querySelector('.messages-content');
    const floor = viewport.querySelector<HTMLElement>('.messages-floor');
    const natural = content ? rowBoxes(content).totalHeight : 0;
    const min = Number.parseFloat(floor?.style.minHeight ?? '0') || 0;
    return Math.max(natural, min);
  };
  const clamp = (viewport: HTMLElement, value: number) =>
    Math.max(0, Math.min(value, Math.max(0, floorHeight(viewport) - VIEWPORT_HEIGHT)));

  const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
  const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
  const origScrollTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTop');
  const origRect = Element.prototype.getBoundingClientRect;

  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains('messages') ? VIEWPORT_HEIGHT : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains('messages') ? floorHeight(this) : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains('messages') ? clamp(this, scrollTops.get(this) ?? 0) : 0;
    },
    set(this: HTMLElement, value: number) {
      if (this.classList.contains('messages')) scrollTops.set(this, clamp(this, value));
    },
  });
  Element.prototype.getBoundingClientRect = function (this: Element) {
    if (this.classList.contains('messages')) {
      return {
        top: 0,
        bottom: VIEWPORT_HEIGHT,
        left: 0,
        right: 600,
        width: 600,
        height: VIEWPORT_HEIGHT,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect;
    }
    const viewport = this.closest<HTMLElement>('.messages');
    const content = viewport?.querySelector('.messages-content');
    if (viewport && content) {
      const scrollTop = clamp(viewport, scrollTops.get(viewport) ?? 0);
      const { totalHeight, boxes } = rowBoxes(content);
      if (this === content) {
        return {
          top: -scrollTop,
          bottom: totalHeight - scrollTop,
          left: 0,
          right: 600,
          width: 600,
          height: totalHeight,
          x: 0,
          y: -scrollTop,
          toJSON: () => ({}),
        } as DOMRect;
      }
      const row = this.closest('.messages-content > .message');
      const box = row ? boxes.get(row) : undefined;
      if (box) {
        return {
          top: box.top - scrollTop,
          bottom: box.top + box.height - scrollTop,
          left: 0,
          right: 600,
          width: 600,
          height: box.height,
          x: 0,
          y: box.top - scrollTop,
          toJSON: () => ({}),
        } as DOMRect;
      }
    }
    return {
      top: 0,
      bottom: 0,
      left: 0,
      right: 0,
      width: 0,
      height: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
  };
  scrollElementTo = (el, top) => {
    scrollTops.set(el, clamp(el, top));
    el.dispatchEvent(new Event('scroll'));
  };
  return () => {
    domInvalidator.disconnect();
    if (origClientHeight)
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight);
    if (origScrollHeight)
      Object.defineProperty(HTMLElement.prototype, 'scrollHeight', origScrollHeight);
    if (origScrollTop) Object.defineProperty(HTMLElement.prototype, 'scrollTop', origScrollTop);
    Element.prototype.getBoundingClientRect = origRect;
  };
}

function wireHostBackend(
  histories: Map<string, SyntheticThreadHistory>,
  initialTurnCounts: Map<string, number>,
) {
  const mockedInvoke = vi.mocked(invoke);
  mockedInvoke.mockImplementation(async (command: string, payload?: unknown) => {
    if (command !== 'pull') return null;
    const { call, args } = payload as {
      call: string;
      args: { threadId: string; before?: number };
    };
    if (call !== 'turns') return null;
    const hist = histories.get(args.threadId);
    if (!hist) return { entries: [], before: null };
    const availableCount = initialTurnCounts.get(args.threadId) ?? hist.turns.length;
    const all = hist.turns.slice(0, availableCount);
    const pageSize = 25;
    let slice: Entry[];
    if (args.before === undefined) {
      slice = all.slice(Math.max(0, all.length - pageSize));
    } else {
      const older = all.filter(
        (entry) => (JSON.parse(entry.key) as [string, number])[1] < args.before!,
      );
      slice = older.slice(Math.max(0, older.length - pageSize));
    }
    const oldestSeq = slice.length ? (JSON.parse(slice[0].key) as [string, number])[1] : null;
    const firstSeq = all.length ? (JSON.parse(all[0].key) as [string, number])[1] : null;
    return {
      entries: slice,
      before: oldestSeq !== null && firstSeq !== null && oldestSeq > firstSeq ? oldestSeq : null,
      asOf: slice.at(-1)?.seq ?? 0,
    };
  });

  const fetchRange = vi.fn(
    async (threadId: string, range: TranscriptRange): Promise<TranscriptPage> => {
      const hist = histories.get(threadId);
      if (!hist) return { threadId, items: [], before: null };
      if ('item' in range) {
        const found = hist.byId.get(range.item);
        return { threadId, items: found ? [found] : [], before: null };
      }
      const through = range.through ?? Infinity;
      const found = hist.items.filter(
        (item) => item.seq !== undefined && item.seq >= range.from && item.seq <= through,
      );
      return { threadId, items: found, before: null };
    },
  );
  const transcripts = createTranscriptCache(
    async (threadId) => ({ threadId, items: [], before: null }),
    undefined,
    () => false,
    () => false,
    fetchRange,
  );
  return { transcripts, fetchRange };
}

/**
 * Streams turns `[from, to)` to every target history in small batches per
 * React `act`, plus individual single-turn `act` ticks for the final few turns,
 * so multi-turn bursts and single-turn trims are both exercised without 300+
 * redundant jsdom full-tree reconciliations.
 */
async function streamTurns(
  targets: readonly SyntheticThreadHistory[],
  from: number,
  to: number,
  transcripts: ReturnType<typeof createTranscriptCache>,
  availableCounts: Map<string, number>,
  onAfterAct?: (deliveredThrough: number) => void,
) {
  const singleTurnStart = Math.max(from, to - 3);
  for (let start = from; start < singleTurnStart; start += STREAM_BATCH_SIZE) {
    const end = Math.min(singleTurnStart, start + STREAM_BATCH_SIZE);
    await act(async () => {
      for (let t = start; t < end; t++) {
        for (const hist of targets) deliverTurn(hist, t, transcripts, availableCounts);
      }
    });
    onAfterAct?.(end);
  }
  for (let t = singleTurnStart; t < to; t++) {
    await act(async () => {
      for (const hist of targets) deliverTurn(hist, t, transcripts, availableCounts);
    });
    onAfterAct?.(t + 1);
  }
}

function renderChat(
  thread: Thread,
  transcripts: ReturnType<typeof createTranscriptCache>,
  extra: Partial<Parameters<typeof ThreadChat>[0]> = {},
  chatKey = thread.id,
) {
  return (
    <DaemonCapabilities value={['pull', 'transcript_rows']}>
      <ThreadChat
        key={chatKey}
        thread={thread}
        detailsError=""
        config={defaultConfig}
        controlItems={[]}
        queued={[]}
        transcripts={transcripts}
        save={vi.fn(async () => thread)}
        fail={fail}
        fork={fork}
        openPalette={openPalette}
        {...extra}
      />
    </DaemonCapabilities>
  );
}

/** Simulates App.tsx `applyRows`: rowsStore.apply followed by transcripts.applyRows. */
function deliverTurn(
  hist: SyntheticThreadHistory,
  turnIndex: number,
  transcripts: ReturnType<typeof createTranscriptCache>,
  availableCounts: Map<string, number>,
) {
  const turnEntry = hist.turns[turnIndex];
  const turnItems = hist.items.slice(turnIndex * 4, turnIndex * 4 + 4);
  const itemEntries: Entry[] = turnItems.map((item) => ({
    seq: item.seq!,
    tbl: 'items',
    key: JSON.stringify([hist.threadId, item.id]),
    thread: hist.threadId,
    row: { seq: item.seq!, body: item },
  }));
  availableCounts.set(
    hist.threadId,
    Math.max(availableCounts.get(hist.threadId) ?? 0, turnIndex + 1),
  );
  const changes = rowsStore.apply({
    entries: [...itemEntries, turnEntry],
    through: turnEntry.seq,
  });
  transcripts.applyRows(changes);
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  rowsStore.reset({ entries: [], through: 0 });
  resetTurnPaging();
  container = document.createElement('div');
  document.body.append(container);
  disposeLayout = setupLayout();
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  disposeLayout();
  container.remove();
  rowsStore.reset({ entries: [], through: 0 });
  resetTurnPaging();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('rowsMode transcript retention & trimming', () => {
  it('bounds memory and DOM rows for both a shown thread and a warm thread across multiple trim windows, while scrolling back loads everything', async () => {
    const shownHist = buildSyntheticHistory('shown', RETENTION_TURNS);
    const warmHist = buildSyntheticHistory('warm', RETENTION_TURNS);
    const histories = new Map([
      ['shown', shownHist],
      ['warm', warmHist],
    ]);
    const available = new Map([
      ['shown', 20],
      ['warm', 20],
    ]);
    const { transcripts, fetchRange } = wireHostBackend(histories, available);
    const warmThread = makeThread('warm');
    const shownThread = makeThread('shown');

    // 1. Open warm thread first, expand one early work span, then switch to shown thread.
    await act(async () => {
      root.render(renderChat(warmThread, transcripts));
    });
    await act(async () => {
      await transcripts.span('warm', warmHist.items[1].seq!, warmHist.items[2].seq!);
    });
    expect(transcripts.get('warm').spans?.size).toBe(1);

    await act(async () => {
      root.render(renderChat(shownThread, transcripts));
    });
    // Also expand an early work span in the shown thread.
    await act(async () => {
      await transcripts.span('shown', shownHist.items[1].seq!, shownHist.items[2].seq!);
    });
    expect(transcripts.get('shown').spans?.size).toBe(1);

    const checkpoints: {
      turn: number;
      shownItems: number;
      warmItems: number;
      domRows: number;
    }[] = [];

    // 2. Stream past 3× the 50-turn retention window (150 turns = 600 items each) to BOTH threads.
    await streamTurns(
      [shownHist, warmHist],
      20,
      RETENTION_TURNS,
      transcripts,
      available,
      (turn) => {
        if (turn >= MAX_RETAINED_TURN_ROWS) {
          checkpoints.push({
            turn,
            shownItems: transcripts.get('shown').items.length,
            warmItems: transcripts.get('warm').items.length,
            domRows: container.querySelectorAll('.messages-content > .message').length,
          });
        }
      },
    );

    const shownState = transcripts.get('shown');
    const warmState = transcripts.get('warm');
    const shownTurnRows = rowsStore.get().turns.get('shown')?.size ?? 0;
    const warmTurnRows = rowsStore.get().turns.get('warm')?.size ?? 0;
    const shownDomRows = container.querySelectorAll('.messages-content > .message').length;

    // Steady-state checkpoints across multiple trim cycles and final single-turn ticks stay flat.
    expect(checkpoints.length).toBeGreaterThanOrEqual(3);
    expect(checkpoints.at(-1)?.turn).toBe(RETENTION_TURNS);
    for (const cp of checkpoints) {
      expect(cp.shownItems).toBeLessThanOrEqual(MAX_RETAINED_TURN_ROWS * 4);
      expect(cp.warmItems).toBeLessThanOrEqual(MAX_RETAINED_TURN_ROWS * 4);
      expect(cp.domRows).toBeLessThanOrEqual(MAX_RETAINED_TURN_ROWS * 3 + 5);
    }

    // Both shown and warm threads must stay bounded to the retained 50-turn window (<= 200 items).
    expect(shownTurnRows).toBe(MAX_RETAINED_TURN_ROWS);
    expect(warmTurnRows).toBe(MAX_RETAINED_TURN_ROWS);
    expect(shownDomRows).toBeLessThanOrEqual(MAX_RETAINED_TURN_ROWS * 3 + 5);
    expect(shownState.items.length).toBeLessThanOrEqual(MAX_RETAINED_TURN_ROWS * 4);
    expect(warmState.items.length).toBeLessThanOrEqual(MAX_RETAINED_TURN_ROWS * 4);
    expect(shownState.spans?.size ?? 0).toBe(0);
    expect(warmState.spans?.size ?? 0).toBe(0);

    // 3. Scrolling back to the top loads the full history all the way back to turn 0.
    const viewport = container.querySelector<HTMLElement>('.messages')!;
    for (let page = 0; page < 10; page++) {
      if (container.querySelector('[data-item-id="user-shown-0"]')) break;
      await act(async () => {
        scrollElementTo(viewport, 0);
      });
    }
    expect(container.querySelector('[data-item-id="user-shown-0"]')).not.toBeNull();
    expect(container.querySelector('[data-item-id="reply-shown-0"]')).not.toBeNull();
    expect(
      container.querySelector(`[data-item-id="reply-shown-${RETENTION_TURNS - 1}"]`),
    ).not.toBeNull();

    // Expanding the previously-trimmed early work span fetches its items cleanly from the host.
    fetchRange.mockClear();
    await act(async () => {
      await transcripts.span('shown', shownHist.items[1].seq!, shownHist.items[2].seq!);
    });
    expect(fetchRange).toHaveBeenCalledWith('shown', {
      from: shownHist.items[1].seq!,
      through: shownHist.items[2].seq!,
    });
    expect(transcripts.get('shown').items.some((i) => i.id === 'tool-shown-0')).toBe(true);
  }, 15_000);

  it('never trims a live reply that is still streaming', async () => {
    const hist = buildSyntheticHistory('live', 80);
    const histories = new Map([['live', hist]]);
    const available = new Map([['live', 10]]);
    const { transcripts } = wireHostBackend(histories, available);
    const thread = makeThread('live', { status: 'running' });

    await act(async () => {
      root.render(renderChat(thread, transcripts));
    });

    // Inject a live streaming reply at an older seq (seq 12) and stream 70 more turns past it.
    const liveReply: Item = {
      id: 'streaming-reply-early',
      threadId: 'live',
      seq: 12,
      rev: 1,
      kind: 'assistant',
      state: 'running',
      at: '2026-12-29T00:01:00Z',
      text: 'Still streaming partial response...',
    };
    await act(async () => {
      transcripts.applyLive('live', liveReply);
    });

    await streamTurns([hist], 10, 80, transcripts, available);
    // Also stream a tail live reply without a seq yet (provisional live frame).
    const tailLive: Item = {
      id: 'streaming-reply-tail',
      threadId: 'live',
      rev: 2,
      kind: 'assistant',
      state: 'running',
      at: '2026-12-29T00:59:00Z',
      text: 'Streaming latest token...',
    };
    await act(async () => {
      transcripts.applyLive('live', tailLive);
    });

    const cached = transcripts.get('live').items;
    expect(cached.find((i) => i.id === 'streaming-reply-early')?.text).toBe(
      'Still streaming partial response...',
    );
    expect(cached.find((i) => i.id === 'streaming-reply-tail')?.text).toBe(
      'Streaming latest token...',
    );
    // Settled older items delivered via applyRows before the 50-row window ARE trimmed.
    expect(cached.some((i) => i.id === 'reply-live-10')).toBe(false);
    expect(cached.some((i) => i.id === 'tool-live-10')).toBe(false);
  });

  it('lands Back to reading position (#37678 openAt) on the right trimmed message and resumes trimming after returning to bottom', async () => {
    const hist = buildSyntheticHistory('back', 140);
    const histories = new Map([['back', hist]]);
    const available = new Map([['back', 20]]);
    const { transcripts } = wireHostBackend(histories, available);
    const thread = makeThread('back');

    await act(async () => {
      root.render(renderChat(thread, transcripts));
    });
    await streamTurns([hist], 20, 90, transcripts, available);
    // Switch away so rows and transcript items before the newest 50 turns (turn < 40) are trimmed.
    await act(async () => {
      root.render(renderChat(makeThread('other'), transcripts));
    });
    expect(transcripts.get('back').items.some((i) => i.id === 'reply-back-25')).toBe(false);

    // Press Back to saved reading position at reply-back-25 (which was trimmed!).
    await act(async () => {
      root.render(
        renderChat(thread, transcripts, {
          openAt: { id: 'reply-back-25', offset: 16 },
        }),
      );
    });
    // Flush async anchor lookup + backward paging turns until reply-back-25 is restored.
    for (let step = 0; step < 15; step++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      if (container.querySelector('[data-item-id="reply-back-25"]')) break;
    }
    const target = container.querySelector('[data-item-id="reply-back-25"]');
    expect(target).not.toBeNull();
    const viewport = container.querySelector<HTMLElement>('.messages')!;
    // Target message sits at the saved offset (16 px) inside the viewport.
    expect(Math.abs(target!.getBoundingClientRect().top - 16)).toBeLessThanOrEqual(2);

    // Scroll back down to the bottom -> useTurnsPinned trims immediately before any new turn arrives.
    await act(async () => {
      scrollElementTo(viewport, viewport.scrollHeight);
    });
    expect(rowsStore.get().turns.get('back')?.size ?? 0).toBeLessThanOrEqual(
      MAX_RETAINED_TURN_ROWS,
    );
    expect(transcripts.get('back').items.length).toBeLessThanOrEqual(MAX_RETAINED_TURN_ROWS * 4);
    await streamTurns([hist], 90, 140, transcripts, available);
    const finalTurnRows = rowsStore.get().turns.get('back')?.size ?? 0;
    const finalDomRows = container.querySelectorAll('.messages-content > .message').length;
    const finalCachedItems = transcripts.get('back').items.length;
    expect(finalTurnRows).toBeLessThanOrEqual(MAX_RETAINED_TURN_ROWS);
    expect(finalDomRows).toBeLessThanOrEqual(MAX_RETAINED_TURN_ROWS * 3 + 5);
    expect(finalCachedItems).toBeLessThanOrEqual(MAX_RETAINED_TURN_ROWS * 4);
  });

  it('preserves a live streaming turn row in rowsStore.trimTurns and keeps answered questions referenced by kept turns or queued answers', async () => {
    const hist = buildSyntheticHistory('keep', 70);
    const histories = new Map([['keep', hist]]);
    const available = new Map([['keep', 1]]);
    const { transcripts } = wireHostBackend(histories, available);
    const thread = makeThread('keep', { status: 'running' });

    await act(async () => {
      root.render(renderChat(thread, transcripts));
    });

    // Inject an older resolved question at seq 2 whose answer sits in queued_messages.
    const olderQuestion: Item = {
      id: 'q-old',
      threadId: 'keep',
      seq: 2,
      rev: 2,
      kind: 'question',
      state: 'resolved',
      at: '2026-12-29T00:00:01Z',
      text: 'Choose option',
      request: {
        id: 'q-old',
        question: true,
        questions: [{ id: 'q1', question: 'Pick?', answer: { selected: ['A'], text: '' } }],
      },
    };
    await act(async () => {
      const changes = rowsStore.apply({
        entries: [
          {
            seq: 2,
            tbl: 'items',
            key: JSON.stringify(['keep', 'q-old']),
            thread: 'keep',
            row: { seq: 2, body: olderQuestion },
          },
          {
            seq: 3,
            tbl: 'queued_messages',
            key: 'qm-1',
            thread: 'keep',
            row: {
              rowid: 1,
              body: {
                id: 'qm-1',
                threadId: 'keep',
                text: 'A',
                answerTo: 'q-old',
                at: '2026-12-29T00:00:02Z',
              },
            },
          },
        ],
        through: 3,
      });
      transcripts.applyRows(changes);
    });

    // Stream 69 more turns -> turns 0..19 are trimmed, but q-old is kept because qm-1 references it.
    await streamTurns([hist], 1, 70, transcripts, available);
    expect(transcripts.get('keep').items.some((i) => i.id === 'q-old')).toBe(true);
    expect(transcripts.get('keep').items.some((i) => i.id === 'reply-keep-1')).toBe(false);

    // Direct rowsStore.trimTurns must stop before any turn row containing a running entry.
    const liveRowSeq = 9999;
    rowsStore.holdTurns('live-row-thread');
    const entries: Entry[] = [
      {
        seq: liveRowSeq,
        tbl: 'turns',
        key: JSON.stringify(['live-row-thread', 1]),
        thread: 'live-row-thread',
        row: {
          seq: 1,
          through: 1,
          body: {
            entries: [
              { id: 'done-1', seq: 1, rev: 1, kind: 'assistant', state: 'complete', text: 'old' },
            ],
          },
        },
      },
      {
        seq: liveRowSeq + 1,
        tbl: 'turns',
        key: JSON.stringify(['live-row-thread', 2]),
        thread: 'live-row-thread',
        row: {
          seq: 2,
          through: 2,
          body: {
            entries: [
              {
                id: 'live-2',
                seq: 2,
                rev: 1,
                kind: 'assistant',
                state: 'running',
                text: 'streaming...',
              },
            ],
          },
        },
      },
      ...Array.from({ length: 55 }, (_, i) => ({
        seq: liveRowSeq + 2 + i,
        tbl: 'turns',
        key: JSON.stringify(['live-row-thread', 3 + i]),
        thread: 'live-row-thread',
        row: {
          seq: 3 + i,
          through: 3 + i,
          body: {
            entries: [
              {
                id: `later-${i}`,
                seq: 3 + i,
                rev: 1,
                kind: 'assistant' as const,
                state: 'complete' as const,
                text: `later ${i}`,
              },
            ],
          },
        },
      })),
    ];
    rowsStore.apply({ entries, through: liveRowSeq + 60 });
    const trimmed = rowsStore.trimTurns('live-row-thread', 50);
    expect(trimmed?.floor).toBe(2);
    expect(rowsStore.get().turns.get('live-row-thread')?.has(1)).toBe(false);
    expect(rowsStore.get().turns.get('live-row-thread')?.has(2)).toBe(true);
    rowsStore.releaseTurns('live-row-thread');
  });

  it('re-fetches an expanded work span on Back (#37678 openAt) after the span was trimmed', async () => {
    const hist = buildSyntheticHistory('back-span', 90);
    const histories = new Map([['back-span', hist]]);
    const available = new Map([['back-span', 20]]);
    const { transcripts, fetchRange } = wireHostBackend(histories, available);
    const thread = makeThread('back-span');

    await act(async () => {
      root.render(renderChat(thread, transcripts));
    });
    // Expand turn 25's work span after streaming up to turn 89.
    await streamTurns([hist], 20, 30, transcripts, available);
    const spanFrom = hist.items[25 * 4 + 1].seq!;
    const spanThrough = hist.items[25 * 4 + 2].seq!;
    await act(async () => {
      await transcripts.span('back-span', spanFrom, spanThrough);
    });
    expect(transcripts.get('back-span').spans?.has(spanFrom)).toBe(true);

    // Stream 60 more turns -> turn 25 and its expanded span are trimmed.
    await streamTurns([hist], 30, 90, transcripts, available);
    expect(transcripts.get('back-span').spans?.has(spanFrom) ?? false).toBe(false);
    expect(transcripts.get('back-span').items.some((i) => i.id === 'tool-back-span-25')).toBe(
      false,
    );

    // Switch away, then press Back to tool-back-span-25 (inside the trimmed work span!).
    await act(async () => {
      root.render(renderChat(makeThread('other-span'), transcripts));
    });
    fetchRange.mockClear();
    await act(async () => {
      root.render(
        renderChat(thread, transcripts, {
          openAt: { id: 'tool-back-span-25', offset: 20 },
        }),
      );
    });
    for (let step = 0; step < 15; step++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      if (transcripts.get('back-span').spans?.has(spanFrom)) break;
    }
    // Both item lookup and span re-fetch ran so the trimmed work block opens on the right item.
    expect(fetchRange).toHaveBeenCalledWith('back-span', { item: 'tool-back-span-25' });
    expect(fetchRange).toHaveBeenCalledWith('back-span', { from: spanFrom, through: spanThrough });
    expect(transcripts.get('back-span').items.some((i) => i.id === 'tool-back-span-25')).toBe(true);
  });

  it('drops stale in-flight span reads below rowsFloor and releases unshown warm entries on releaseTurns', async () => {
    let resolveSpan!: (page: TranscriptPage) => void;
    const fetchRange = vi.fn(
      () =>
        new Promise<TranscriptPage>((resolve) => {
          resolveSpan = resolve;
        }),
    );
    const transcripts = createTranscriptCache(
      async (threadId) => ({ threadId, items: [], before: null }),
      undefined,
      () => false,
      () => false,
      fetchRange,
    );
    const stop = followTurnsTrim(transcripts);
    const stop2 = followTurnsTrim(transcripts);
    try {
      // Idempotent duplicate stop on one caller must keep the second caller active.
      stop2();
      stop2();
      transcripts.rows('race');
      const inFlight = transcripts.span('race', 10, 14);
      // Trim advances the floor past seq 10 while the span read is still in flight.
      transcripts.trimRows('race', 100);
      resolveSpan({
        threadId: 'race',
        items: [
          {
            id: 'stale-10',
            threadId: 'race',
            seq: 10,
            kind: 'tool',
            state: 'complete',
            text: 'stale',
          },
        ],
        before: null,
      });
      await inFlight;
      expect(transcripts.get('race').items).toHaveLength(0);
      expect(transcripts.get('race').spans).toBeUndefined();

      // Releasing an unshown warm thread's turns drops its rows-mode transcript cache entry.
      transcripts.applyLive('race', {
        id: 'warm-item',
        threadId: 'race',
        seq: 120,
        kind: 'assistant',
        state: 'complete',
        text: 'warm',
      });
      expect(transcripts.get('race').items).toHaveLength(1);
      rowsStore.releaseTurns('race');
      expect(transcripts.get('race').items).toHaveLength(0);
    } finally {
      stop();
    }
  });

  it('lowers rowsFloor on refolded rows crossing the floor so span expansion and item updates succeed', async () => {
    const fetchRange = vi.fn(
      async (threadId: string, range: TranscriptRange): Promise<TranscriptPage> => {
        if ('from' in range) {
          return {
            threadId,
            items: [
              {
                id: 'refold-tool-95',
                threadId,
                seq: 95,
                kind: 'tool',
                state: 'complete',
                text: 'regrouped work',
              },
              {
                id: 'refold-tool-105',
                threadId,
                seq: 105,
                kind: 'tool',
                state: 'complete',
                text: 'regrouped work 2',
              },
            ],
            before: null,
          };
        }
        return { threadId, items: [], before: null };
      },
    );
    const transcripts = createTranscriptCache(
      async (threadId) => ({ threadId, items: [], before: null }),
      undefined,
      () => false,
      () => false,
      fetchRange,
    );
    const stop = followTurnsTrim(transcripts);
    try {
      rowsStore.holdTurns('refold');
      rowsStore.floorTurns('refold', 100);
      transcripts.rows('refold');

      // A refolded turns row starting at seq 90 with through 110 crosses floor 100 and is accepted.
      const changes = rowsStore.apply({
        entries: [
          {
            seq: 200,
            tbl: 'turns',
            key: JSON.stringify(['refold', 90]),
            thread: 'refold',
            row: {
              seq: 90,
              through: 110,
              body: {
                entries: [
                  {
                    kind: 'work',
                    id: 'w-90',
                    seq: 90,
                    through: 110,
                    events: 2,
                    unfinished: 0,
                  },
                ],
              },
            },
          },
          {
            seq: 201,
            tbl: 'items',
            key: JSON.stringify(['refold', 'refold-item-92']),
            thread: 'refold',
            row: {
              seq: 92,
              body: {
                id: 'refold-item-92',
                threadId: 'refold',
                seq: 92,
                kind: 'reasoning',
                state: 'complete',
                text: 'within regrouped row',
              },
            },
          },
        ],
        through: 201,
      });
      transcripts.applyRows(changes);
      expect(rowsStore.turnsFloor('refold')).toBe(90);
      expect(transcripts.get('refold').items.some((i) => i.id === 'refold-item-92')).toBe(true);

      // Expanding the displayed regrouped work span (90..110) must succeed instead of being discarded.
      await transcripts.span('refold', 90, 110);
      expect(transcripts.get('refold').spans?.get(90)).toBe(110);
      expect(transcripts.get('refold').items.some((i) => i.id === 'refold-tool-95')).toBe(true);
      expect(transcripts.get('refold').items.some((i) => i.id === 'refold-tool-105')).toBe(true);
    } finally {
      stop();
      rowsStore.releaseTurns('refold');
    }
  });

  it('preserves rowsFloor across reread(), in-flight fetchPage transition to rows(), and standalone ThreadChat unmount', async () => {
    let resolvePage!: (page: TranscriptPage) => void;
    const fetchPage = vi.fn(
      () =>
        new Promise<TranscriptPage>((resolve) => {
          resolvePage = resolve;
        }),
    );
    const transcripts = createTranscriptCache(fetchPage);
    const stop = followTurnsTrim(transcripts);
    try {
      rowsStore.holdTurns('reread-t');
      rowsStore.floorTurns('reread-t', 100);
      // Start a page read, then transition to rows() while it is still in flight.
      const pending = transcripts.ensure('reread-t');
      transcripts.rows('reread-t');
      resolvePage({
        threadId: 'reread-t',
        items: [
          {
            id: 'old-50',
            threadId: 'reread-t',
            seq: 50,
            kind: 'assistant',
            state: 'complete',
            text: 'old',
          },
          {
            id: 'new-120',
            threadId: 'reread-t',
            seq: 120,
            kind: 'assistant',
            state: 'complete',
            text: 'new',
          },
        ],
        before: 50,
      });
      await pending;
      expect(transcripts.get('reread-t').items.map((i) => i.id)).toEqual(['new-120']);

      // reread() must preserve the existing finite turnsFloor so older items are not accepted after it.
      transcripts.reread(['reread-t']);
      transcripts.applyRows({
        threads: [],
        deletedThreads: [],
        items: [
          {
            id: 'stale-80',
            threadId: 'reread-t',
            seq: 80,
            kind: 'assistant',
            state: 'complete',
            text: 'stale',
          },
          {
            id: 'kept-130',
            threadId: 'reread-t',
            seq: 130,
            kind: 'assistant',
            state: 'complete',
            text: 'kept',
          },
        ],
        deletedItems: [],
        queued: [],
        events: [],
        touched: new Map([['items', new Set(['reread-t'])]]),
      });
      expect(transcripts.get('reread-t').items.map((i) => i.id)).toEqual(['kept-130']);
    } finally {
      stop();
      rowsStore.releaseTurns('reread-t');
    }

    // Standalone ThreadChat unmount (without App) must still trim transcripts via followTurnsTrim.
    const hist = buildSyntheticHistory('unmount-solo', 85);
    const histories = new Map([['unmount-solo', hist]]);
    const available = new Map([['unmount-solo', 20]]);
    const solo = wireHostBackend(histories, available);
    const soloThread = makeThread('unmount-solo');
    await act(async () => {
      root.render(renderChat(soloThread, solo.transcripts));
    });
    // Scroll up so rows accumulate beyond MAX_RETAINED_TURN_ROWS while shown.
    const viewport = container.querySelector<HTMLElement>('.messages')!;
    await act(async () => {
      scrollElementTo(viewport, 0);
    });
    await streamTurns([hist], 20, 85, solo.transcripts, available);
    expect(solo.transcripts.get('unmount-solo').items.length).toBeGreaterThan(
      MAX_RETAINED_TURN_ROWS * 4,
    );
    await act(async () => {
      root.render(null);
    });
    expect(rowsStore.get().turns.get('unmount-solo')?.size).toBe(MAX_RETAINED_TURN_ROWS);
    expect(solo.transcripts.get('unmount-solo').items.length).toBeLessThanOrEqual(
      MAX_RETAINED_TURN_ROWS * 4,
    );
  });

  it('prevents delayed item() and items() reads from restoring trimmed payloads while preserving seq lookups and keepIds', async () => {
    const resolvers = new Map<string, (page: TranscriptPage) => void>();
    const fetchRange = vi.fn(
      (_threadId: string, range: TranscriptRange) =>
        new Promise<TranscriptPage>((resolve) => {
          if ('item' in range) resolvers.set(range.item, resolve);
        }),
    );
    const transcripts = createTranscriptCache(
      async (threadId) => ({ threadId, items: [], before: null }),
      undefined,
      () => false,
      () => false,
      fetchRange,
    );
    transcripts.rows('delayed');

    // Start batched reads (a cut old reply + a required old question) and a single item read.
    const batchRead = transcripts.items('delayed', ['cut-old-20', 'q-needed-15', 'kept-120']);
    const singleRead = transcripts.item('delayed', 'single-old-10');

    // Intervening trim advances rowsFloor to 100, keeping only q-needed-15 via keepIds.
    transcripts.trimRows('delayed', 100, new Set(['q-needed-15']));

    resolvers.get('cut-old-20')!({
      threadId: 'delayed',
      items: [
        {
          id: 'cut-old-20',
          threadId: 'delayed',
          seq: 20,
          kind: 'assistant',
          state: 'complete',
          text: 'stale cut payload',
        },
      ],
      before: null,
    });
    resolvers.get('q-needed-15')!({
      threadId: 'delayed',
      items: [
        {
          id: 'q-needed-15',
          threadId: 'delayed',
          seq: 15,
          kind: 'question',
          state: 'resolved',
          text: 'needed question',
        },
      ],
      before: null,
    });
    resolvers.get('kept-120')!({
      threadId: 'delayed',
      items: [
        {
          id: 'kept-120',
          threadId: 'delayed',
          seq: 120,
          kind: 'assistant',
          state: 'complete',
          text: 'kept payload',
        },
      ],
      before: null,
    });
    resolvers.get('single-old-10')!({
      threadId: 'delayed',
      items: [
        {
          id: 'single-old-10',
          threadId: 'delayed',
          seq: 10,
          kind: 'assistant',
          state: 'complete',
          text: 'stale single payload',
        },
      ],
      before: null,
    });

    await batchRead;
    // Single item lookup still returns its seq (for anchor/jump callers) without caching stale payload.
    expect(await singleRead).toBe(10);
    expect(transcripts.get('delayed').items.map((i) => i.id)).toEqual(['q-needed-15', 'kept-120']);

    // Intentional history lookup after the trim (no intervening trim) still resolves and caches cleanly.
    const jumpRead = transcripts.item('delayed', 'jump-old-5');
    resolvers.get('jump-old-5')!({
      threadId: 'delayed',
      items: [
        {
          id: 'jump-old-5',
          threadId: 'delayed',
          seq: 5,
          kind: 'assistant',
          state: 'complete',
          text: 'jump target',
        },
      ],
      before: null,
    });
    expect(await jumpRead).toBe(5);
    expect(transcripts.get('delayed').items.some((i) => i.id === 'jump-old-5')).toBe(true);

    // findTranscriptItem for an older resolved question must still return the item when a trim
    // races the lookup, without re-caching the trimmed payload below rowsFloor.
    const questionLookup = findTranscriptItem(transcripts, 'delayed', 'q-link-8');
    transcripts.trimRows('delayed', 110);
    resolvers.get('q-link-8')!({
      threadId: 'delayed',
      items: [
        {
          id: 'q-link-8',
          threadId: 'delayed',
          seq: 8,
          kind: 'question',
          state: 'resolved',
          text: 'Old question link',
          request: { id: 'q-link-8', question: true, questions: [] },
        },
      ],
      before: null,
    });
    const foundQuestion = await questionLookup;
    expect(foundQuestion?.id).toBe('q-link-8');
    expect(foundQuestion?.seq).toBe(8);
    expect(transcripts.get('delayed').items.some((i) => i.id === 'q-link-8')).toBe(false);
  });
});
