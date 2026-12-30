// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { ThreadChat } from '../src/ThreadChat';
import { DaemonCapabilities } from '../src/hooks';
import { rowsStore } from '../src/rows';
import { createTranscriptCache, type TranscriptPage } from '../src/transcripts';
import { resetTurnPaging } from '../src/useTurns';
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

const VIEWPORT_WIDTH = 600;
const VIEWPORT_HEIGHT = 400;

let container: HTMLDivElement;
let root: Root;
let sheet: HTMLStyleElement;
let paintFrame: () => void;
let disposeLayout: () => void;
const fail = vi.fn();
const fork = vi.fn(async () => {});
const openPalette = vi.fn();

function naturalRowHeight(element: Element): number {
  if (!element.classList.contains('message')) return 0;
  if (element.classList.contains('work-block')) return 32;
  if (element.classList.contains('user')) return 64;
  // A long reply is as tall as its text.
  if (element.classList.contains('assistant'))
    return Math.max(320, Math.round((element.textContent ?? '').length / 4));
  return 80;
}

function setupWebKitTranscriptLayout() {
  const remembered = new WeakMap<Element, number>();
  const scrollTops = new WeakMap<HTMLElement, number>();
  const observers = new Set<{
    callback: () => void;
    targets: Map<Element, { width: number; height: number }>;
  }>();
  let cachedContent: Element | null = null;
  let cachedLayout: {
    totalHeight: number;
    boxes: Map<Element, { top: number; height: number }>;
  } | null = null;
  const domInvalidator = new MutationObserver(() => {
    cachedLayout = null;
  });
  domInvalidator.observe(container, {
    attributes: true,
    childList: true,
    subtree: true,
    characterData: true,
  });

  function effectiveRowHeight(element: Element): number {
    if (!element.classList.contains('message')) return 0;
    const natural = naturalRowHeight(element);
    const style = getComputedStyle(element);
    if (style.getPropertyValue('content-visibility').trim() !== 'auto') {
      remembered.set(element, natural);
      return natural;
    }
    const prior = remembered.get(element);
    if (prior !== undefined) return prior;
    const intrinsic = style.getPropertyValue('contain-intrinsic-size').trim();
    const match = /(\d+(?:\.\d+)?)px\s*$/.exec(intrinsic);
    return match ? Number(match[1]) : natural;
  }

  function contentLayout(content: Element): {
    totalHeight: number;
    boxes: Map<Element, { top: number; height: number }>;
  } {
    if (cachedLayout && cachedContent === content) return cachedLayout;
    const boxes = new Map<Element, { top: number; height: number }>();
    let offset = 0;
    for (const child of content.children) {
      const height = effectiveRowHeight(child);
      boxes.set(child, { top: offset, height });
      offset += height;
    }
    cachedContent = content;
    cachedLayout = { totalHeight: offset, boxes };
    return cachedLayout;
  }

  function floorHeight(viewport: HTMLElement): number {
    const content = viewport.querySelector('.messages-content');
    const floor = viewport.querySelector<HTMLElement>('.messages-floor');
    const natural = content ? contentLayout(content).totalHeight : 0;
    const minHeight = Number.parseFloat(floor?.style.minHeight ?? '0') || 0;
    return Math.max(natural, minHeight);
  }

  function clampScrollTop(viewport: HTMLElement, value: number): number {
    const maxScroll = Math.max(0, floorHeight(viewport) - VIEWPORT_HEIGHT);
    return Math.max(0, Math.min(value, maxScroll));
  }

  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.classList.contains('messages') ? VIEWPORT_HEIGHT : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.classList.contains('messages') || this.classList.contains('messages-content')
      ? VIEWPORT_WIDTH
      : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.classList.contains('messages') ? Math.max(VIEWPORT_HEIGHT, floorHeight(this)) : 0;
  });
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    if (!this.classList.contains('messages')) return 0;
    const clamped = clampScrollTop(this, scrollTops.get(this) ?? 0);
    scrollTops.set(this, clamped);
    return clamped;
  });
  vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (
    this: HTMLElement,
    value: number,
  ) {
    if (!this.classList.contains('messages')) return;
    scrollTops.set(this, clampScrollTop(this, value));
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    const viewport = container.querySelector<HTMLElement>('.messages');
    const content = container.querySelector<HTMLElement>('.messages-content');
    const top = viewport?.scrollTop ?? 0;
    if (this === viewport) return new DOMRect(0, 0, VIEWPORT_WIDTH, VIEWPORT_HEIGHT);
    if (this.classList.contains('messages-floor') && viewport) {
      return new DOMRect(0, -top, VIEWPORT_WIDTH, floorHeight(viewport));
    }
    if (this === content) {
      const { totalHeight } = contentLayout(content);
      return new DOMRect(0, -top, VIEWPORT_WIDTH, totalHeight);
    }
    if (content && this.parentElement === content) {
      const box = contentLayout(content).boxes.get(this);
      if (box) return new DOMRect(0, box.top - top, VIEWPORT_WIDTH, box.height);
    }
    return new DOMRect();
  });

  vi.stubGlobal(
    'ResizeObserver',
    class {
      private record: {
        callback: () => void;
        targets: Map<Element, { width: number; height: number }>;
      };
      constructor(callback: () => void) {
        this.record = { callback, targets: new Map() };
        observers.add(this.record);
      }
      observe(target: Element) {
        const rect = (target as HTMLElement).getBoundingClientRect();
        this.record.targets.set(target, { width: rect.width, height: rect.height });
      }
      unobserve(target: Element) {
        this.record.targets.delete(target);
      }
      disconnect() {
        observers.delete(this.record);
      }
    },
  );

  return {
    paintFrame: () => {
      const viewport = container.querySelector<HTMLElement>('.messages');
      const content = container.querySelector<HTMLElement>('.messages-content');
      if (viewport && content) {
        // Settle rows entering the viewport as WebKit renders them on screen.
        for (let pass = 0; pass < 4; pass++) {
          const top = viewport.scrollTop;
          const { boxes } = contentLayout(content);
          let revealed = false;
          for (const [child, box] of boxes) {
            if (!child.classList.contains('message')) continue;
            if (box.top + box.height > top && box.top < top + VIEWPORT_HEIGHT) {
              const natural = naturalRowHeight(child);
              if (remembered.get(child) !== natural) {
                remembered.set(child, natural);
                cachedLayout = null;
                revealed = true;
              }
            }
          }
          if (!revealed) break;
        }
      }
      for (const observer of [...observers]) {
        let changed = false;
        for (const [target, prev] of observer.targets) {
          const rect = (target as HTMLElement).getBoundingClientRect();
          if (rect.width !== prev.width || rect.height !== prev.height) {
            observer.targets.set(target, { width: rect.width, height: rect.height });
            changed = true;
          }
        }
        if (changed) observer.callback();
      }
    },
    disposeLayout: () => {
      domInvalidator.disconnect();
      observers.clear();
    },
  };
}

function makeThread(id: string): Thread {
  return {
    id,
    title: 'Long transcript',
    cwd: '/tmp',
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
  };
}

function buildItems(threadId: string, turns: number): Item[] {
  return Array.from({ length: turns }, (_, turn) => {
    const base = { threadId, state: 'complete' as const, at: '2026-10-02T14:00:00Z' };
    return [
      {
        ...base,
        id: `user-${turn}`,
        seq: turn * 3 + 1,
        kind: 'user' as const,
        text: `Ask ${turn}`,
      },
      {
        ...base,
        id: `tool-${turn}`,
        seq: turn * 3 + 2,
        kind: 'tool' as const,
        text: 'ok',
        tool: { name: 'bash', arguments: { command: 'true' } },
      },
      {
        ...base,
        id: `assistant-${turn}`,
        seq: turn * 3 + 3,
        kind: 'assistant' as const,
        text: `Reply ${turn}\n\n${'Detail paragraph.\n\n'.repeat(8)}`,
      },
    ];
  }).flat();
}

function firstVisibleMessageId(viewport: HTMLElement): string | null {
  const viewportTop = viewport.getBoundingClientRect().top;
  const rows = viewport.querySelectorAll<HTMLElement>('.messages-content > .message');
  for (const row of rows) {
    if (row.getBoundingClientRect().bottom > viewportTop) {
      return row.dataset.itemId ?? row.id ?? null;
    }
  }
  return null;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
  sheet = document.createElement('style');
  sheet.textContent = readFileSync('src/style.css', 'utf8');
  document.head.append(sheet);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  ({ paintFrame, disposeLayout } = setupWebKitTranscriptLayout());
});

afterEach(async () => {
  await act(async () => root.unmount());
  disposeLayout();
  resetTurnPaging();
  sheet.remove();
  container.remove();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it.each(['rows', 'items'] as const)(
  'keeps the visible row anchored without jumping back when scrolling up from the bottom (%s mode)',
  async (mode) => {
    const turnCount = 30;
    const thread = makeThread(`scroll-up-${mode}`);
    const allItems = buildItems(thread.id, turnCount);
    if (mode === 'rows') {
      const entries = Array.from({ length: turnCount }, (_, turn) => {
        const seq = turn * 3 + 1;
        return {
          seq: seq + 100,
          tbl: 'turns',
          key: JSON.stringify([thread.id, seq]),
          row: {
            thread_id: thread.id,
            seq,
            through: seq + 2,
            items: 3,
            shown: 2,
            body: {
              entries: [
                { kind: 'user', id: `user-${turn}`, seq, state: 'complete', text: `Ask ${turn}` },
                {
                  kind: 'work',
                  id: `work-${turn}`,
                  seq: seq + 1,
                  through: seq + 1,
                  events: 1,
                  unfinished: 0,
                },
                {
                  kind: 'assistant',
                  id: `assistant-${turn}`,
                  seq: seq + 2,
                  state: 'complete',
                  text: `Reply ${turn}`,
                },
              ],
            },
          },
        };
      });
      vi.mocked(invoke).mockImplementation(async (command) =>
        command === 'pull' ? { entries, before: null, related: [] } : null,
      );
    }

    const transcripts = createTranscriptCache(
      mode === 'rows' ? vi.fn() : async (threadId) => ({ threadId, items: allItems, before: null }),
    );

    await act(async () => {
      const chat = (
        <ThreadChat
          thread={thread}
          transcripts={transcripts}
          controlItems={[]}
          queued={[]}
          detailsError=""
          save={vi.fn(async () => thread)}
          fail={fail}
          fork={fork}
          config={defaultConfig}
          openPalette={openPalette}
        />
      );
      root.render(
        mode === 'rows' ? (
          <DaemonCapabilities value={['pull', 'transcript_rows']}>{chat}</DaemonCapabilities>
        ) : (
          chat
        ),
      );
    });
    await act(async () => {
      paintFrame();
    });

    const viewport = container.querySelector<HTMLElement>('.messages')!;
    const lastReply = container.querySelector<HTMLElement>(
      `[data-item-id="assistant-${turnCount - 1}"]`,
    )!;
    expect(viewport.scrollTop).toBe(viewport.scrollHeight - viewport.clientHeight);
    expect(firstVisibleMessageId(viewport)).toBe(`user-${turnCount - 1}`);
    const beforeReplyTop = lastReply.getBoundingClientRect().top;

    // Scroll up 120 px from the bottom across two wheel steps, then settle the frame.
    await act(async () => {
      viewport.scrollTop -= 60;
      viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(lastReply.getBoundingClientRect().top).toBe(beforeReplyTop + 60);
    expect(firstVisibleMessageId(viewport)).toBe(`assistant-${turnCount - 2}`);

    await act(async () => {
      viewport.scrollTop -= 60;
      viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    await act(async () => {
      paintFrame();
    });

    expect(lastReply.getBoundingClientRect().top).toBe(beforeReplyTop + 120);
    expect(firstVisibleMessageId(viewport)).toBe(`assistant-${turnCount - 2}`);
    expect(container.querySelector('[aria-label="Scroll to latest"]')).not.toBeNull();
  },
);

/** A thread shown from its rows, whose last reply is long and still being written. */
async function openStreamingThread(id: string) {
  const turnCount = 12;
  const thread: Thread = { ...makeThread(id), status: 'running' };
  const reply: Item = {
    id: `assistant-${turnCount - 1}`,
    threadId: id,
    seq: turnCount * 2,
    rev: 2,
    kind: 'assistant',
    state: 'running',
    text: 'w'.repeat(12_000),
  };
  /** The row of turn `turn`; `last` is the last reply as its row holds it. */
  const row = (turn: number, last: Record<string, unknown>, logSeq = 100 + turn) => {
    const seq = turn * 2 + 1;
    const answer = { kind: 'assistant', id: `assistant-${turn}`, seq: seq + 1, rev: 1 };
    return {
      seq: logSeq,
      tbl: 'turns',
      key: JSON.stringify([id, seq]),
      row: {
        thread_id: id,
        seq,
        through: seq + 1,
        items: 2,
        shown: 2,
        body: {
          entries: [
            { kind: 'user', id: `user-${turn}`, seq, state: 'complete', text: `Ask ${turn}` },
            turn === turnCount - 1
              ? { ...answer, ...last }
              : { ...answer, state: 'complete', text: `Reply ${turn}` },
          ],
        },
      },
    };
  };
  const entries = Array.from({ length: turnCount }, (_, turn) =>
    row(turn, { state: 'running', text: '' }),
  );
  vi.mocked(invoke).mockImplementation(async (command) =>
    command === 'pull' ? { entries, before: null, related: [] } : null,
  );
  let land: ((items: Item[]) => void)[] = [];
  const fetchRange = vi.fn(
    (threadId: string) =>
      new Promise<TranscriptPage>((resolve) => {
        land.push((items) => resolve({ threadId, items, before: null }));
      }),
  );
  const transcripts = createTranscriptCache(vi.fn(), undefined, undefined, undefined, fetchRange);
  await act(async () => {
    root.render(
      <DaemonCapabilities value={['pull', 'transcript_rows']}>
        <ThreadChat
          thread={thread}
          transcripts={transcripts}
          controlItems={[]}
          queued={[]}
          detailsError=""
          save={vi.fn(async () => thread)}
          fail={fail}
          fork={fork}
          config={defaultConfig}
          openPalette={openPalette}
        />
      </DaemonCapabilities>,
    );
  });
  const frame = async (change: () => void) => {
    await act(async () => change());
    await act(async () => paintFrame());
  };
  await frame(() => transcripts.applyLive(id, reply));
  const viewport = container.querySelector<HTMLElement>('.messages')!;
  land = [];
  return {
    transcripts,
    reply,
    viewport,
    frame,
    /** What `App` does once the window's connection to its daemon is back. */
    reconnect: () =>
      frame(() => {
        rowsStore.invalidate();
        transcripts.reread();
      }),
    /** The reads of the last reply since the last call answer with `items`. */
    answerReads: (items: Item[]) =>
      frame(() => {
        for (const resolve of land.splice(0)) resolve(items);
      }),
    /** The last reply's row arrives as the change log sends it. */
    tailRow: (last: Record<string, unknown>) =>
      rowsStore.apply({ entries: [row(turnCount - 1, last, 1000)], through: 1000 }),
    shown: () => container.querySelectorAll(`[data-item-id="${reply.id}"]`).length,
  };
}

const itemRows = (items: Item[], deletedItems: { threadId: string; id: string }[] = []) => ({
  threads: [],
  deletedThreads: [],
  items,
  deletedItems,
  queued: [],
  events: [],
  touched: new Map(),
});

it('keeps the streaming reply in place while the window reconnects', async () => {
  const chat = await openStreamingThread('reconnect-streaming');
  const { viewport, reply } = chat;
  const top = viewport.scrollTop;
  expect(top).toBe(viewport.scrollHeight - viewport.clientHeight);
  for (let round = 1; round <= 3; round++) {
    const before = viewport.scrollTop;
    await chat.reconnect();
    expect(viewport.scrollTop).toBe(before);
    expect(chat.shown()).toBe(1);
    const next = { ...reply, rev: 2 + round, text: reply.text + 'w'.repeat(400 * round) };
    await chat.frame(() => chat.transcripts.applyLive(reply.threadId, next));
    // The read began before that frame, so it answers with an older write.
    await chat.answerReads([reply]);
    expect(viewport.scrollTop).toBe(before + 100);
    expect(chat.shown()).toBe(1);
  }
});

it.each(['cut', 'running'] as const)(
  'keeps a long finished reply whole while the window reconnects (%s in its row)',
  async (held) => {
    const chat = await openStreamingThread(`reconnect-finished-${held}`);
    const { viewport, reply, transcripts } = chat;
    const finished: Item = { ...reply, rev: 3, state: 'complete' };
    await chat.frame(() => {
      transcripts.applyRows(itemRows([finished]));
      // The row is written again a moment after the reply ends.
      if (held === 'running') return;
      chat.tailRow({
        state: 'complete',
        rev: 3,
        text: reply.text.slice(0, 1024),
        textBytes: reply.text.length,
      });
    });
    const before = viewport.scrollTop;
    await chat.reconnect();
    expect(viewport.scrollTop).toBe(before);
    await chat.answerReads([finished]);
    expect(viewport.scrollTop).toBe(before);
    expect(chat.shown()).toBe(1);
  },
);

it.each(['log', 'read'] as const)(
  'shows a reply stopped while the window was disconnected once, as finished (%s first)',
  async (first) => {
    const chat = await openStreamingThread(`reconnect-stopped-${first}`);
    const { reply, transcripts } = chat;
    await chat.reconnect();
    // A stop ends the stored reply without a new `rev`.
    const stopped: Item = { ...reply, state: 'complete', text: 'Stopped here' };
    const log = () => chat.frame(() => transcripts.applyRows(itemRows([stopped])));
    if (first === 'log') await log();
    await chat.answerReads([stopped]);
    if (first === 'read') await log();
    // A frame sent before the stop does not start it again.
    await chat.frame(() => transcripts.applyLive(reply.threadId, reply));
    expect(chat.shown()).toBe(1);
    expect(transcripts.get(reply.threadId).items).toEqual([stopped]);
    expect(container.textContent).not.toContain(reply.text);
  },
);

it.each(['log', 'read'] as const)(
  'drops a reply discarded while the window was disconnected (%s first)',
  async (first) => {
    const chat = await openStreamingThread(`reconnect-discarded-${first}`);
    const { reply, transcripts } = chat;
    await chat.reconnect();
    const retried: Item = { ...reply, id: 'retried', seq: reply.seq! + 1, text: 'Second try' };
    const log = () =>
      chat.frame(() =>
        transcripts.applyRows(itemRows([], [{ threadId: reply.threadId, id: reply.id }])),
      );
    if (first === 'log') await log();
    await chat.answerReads(first === 'log' ? [] : [reply]);
    if (first === 'read') await log();
    await chat.frame(() => transcripts.applyLive(reply.threadId, reply));
    await chat.frame(() => transcripts.applyLive(reply.threadId, retried));
    expect(chat.shown()).toBe(0);
    expect(transcripts.get(reply.threadId).items).toEqual([retried]);
  },
);
