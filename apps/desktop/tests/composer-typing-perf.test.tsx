// @vitest-environment jsdom
import { act, memo, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThreadChat } from '../src/ThreadChat';
import {
  setComposeHosts,
  useComposerDraft,
  useLegacyFailedSends,
  useOrphanDrafts,
} from '../src/composerDrafts';
import { fitTextHeight, useGrowWithText } from '../src/composerAssist';
import { ThreadDirectory } from '../src/hooks';
import { matchThreads, type MentionCandidate } from '../src/threadMentions';
import { createTranscriptCache } from '../src/transcripts';
import { defaultConfig, type Item, type Thread } from '../src/types';

const {
  headerRenders,
  markdownRenders,
  statusSlotRenders,
  activityTimingRenders,
  decisionDockRenders,
  attachmentsRenders,
  hostSegmentRenders,
  matchThreadsCalls,
} = vi.hoisted(() => ({
  headerRenders: vi.fn(),
  markdownRenders: vi.fn(),
  statusSlotRenders: vi.fn(),
  activityTimingRenders: vi.fn(),
  decisionDockRenders: vi.fn(),
  attachmentsRenders: vi.fn(),
  hostSegmentRenders: vi.fn(),
  matchThreadsCalls: vi.fn(),
}));

vi.mock('../src/compose', () => ({
  useLaunchCommitted: () => true,
  launchCommitted: () => Promise.resolve(),
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string) => (command === 'list_workspace_files' ? [] : null)),
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/api', () => ({
  act: vi.fn(async () => ({})),
  workflow: vi.fn(async () => null),
  isLinkError: () => false,
  backend: vi.fn(async () => ({ docs: [], skills: [], invalidSkills: [] })),
}));
vi.mock('../src/ThreadHeader', () => ({
  ThreadHeader: () => {
    headerRenders();
    return null;
  },
}));
vi.mock('../src/SessionRestore', () => ({ ResumeThread: () => null }));
vi.mock('../src/Markdown', () => ({
  Markdown: ({ text }: { text: string }) => {
    markdownRenders();
    return <p>{text}</p>;
  },
}));
vi.mock('../src/StatusSlot', async (original) => {
  const actual = await original<typeof import('../src/StatusSlot')>();
  return {
    ...actual,
    StatusSlot: (props: Parameters<typeof actual.StatusSlot>[0]) => {
      statusSlotRenders();
      return actual.StatusSlot(props);
    },
  };
});
vi.mock('../src/ActivityTiming', () => ({
  ActivityTiming: ({ children }: { children?: React.ReactNode }) => {
    activityTimingRenders();
    return <div className="activity-timing-mock">{children}</div>;
  },
}));
vi.mock('../src/DecisionDock', () => ({
  DecisionDock: () => {
    decisionDockRenders();
    return null;
  },
}));
vi.mock('../src/ComposerAttachments', async (original) => {
  const actual = await original<typeof import('../src/ComposerAttachments')>();
  return {
    ...actual,
    ComposerAttachments: memo(function SpyComposerAttachments(
      props: React.ComponentProps<typeof actual.ComposerAttachments>,
    ) {
      attachmentsRenders();
      return <actual.ComposerAttachments {...props} />;
    }),
  };
});
vi.mock('../src/HostSegment', () => ({
  HostSegment: () => {
    hostSegmentRenders();
    return null;
  },
}));
vi.mock('../src/threadMentions', async (original) => {
  const actual = await original<typeof import('../src/threadMentions')>();
  return {
    ...actual,
    matchThreads: (...args: Parameters<typeof actual.matchThreads>) => {
      matchThreadsCalls(args[1], args[0].length);
      return actual.matchThreads(...args);
    },
  };
});

let container: HTMLDivElement;
let root: Root;
const fail = vi.fn();

function makeThread(id: string = crypto.randomUUID(), title = 'Long thread'): Thread {
  return {
    id,
    title,
    cwd: '/tmp/work',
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

function makeItems(threadId: string, turns: number): Item[] {
  return Array.from({ length: turns }, (_, turn) => [
    {
      id: `user-${turn}`,
      threadId,
      seq: turn * 2,
      kind: 'user' as const,
      state: 'complete' as const,
      text: `Prompt ${turn}`,
      at: '2026-12-28T10:00:00Z',
    },
    {
      id: `assistant-${turn}`,
      threadId,
      seq: turn * 2 + 1,
      kind: 'assistant' as const,
      state: 'complete' as const,
      text: `Answer ${turn} with some markdown prose.`,
      at: '2026-12-28T10:00:01Z',
    },
  ]).flat();
}

async function typeCharByChar(input: HTMLTextAreaElement, text: string) {
  let current = input.value;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  for (const ch of text) {
    current += ch;
    await act(async () => {
      input.focus();
      input.dispatchEvent(new Event('beforeinput', { bubbles: true, cancelable: true }));
      setter.call(input, current);
      input.setSelectionRange(current.length, current.length);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
}

async function setTextareaValue(input: HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  await act(async () => {
    input.focus();
    input.dispatchEvent(new Event('beforeinput', { bubbles: true, cancelable: true }));
    setter.call(input, value);
    input.setSelectionRange(value.length, value.length);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
    key: (index: number) => [...storage.keys()][index] ?? null,
    get length() {
      return storage.size;
    },
  });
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
  headerRenders.mockClear();
  markdownRenders.mockClear();
  statusSlotRenders.mockClear();
  activityTimingRenders.mockClear();
  decisionDockRenders.mockClear();
  attachmentsRenders.mockClear();
  hostSegmentRenders.mockClear();
  matchThreadsCalls.mockClear();
  fail.mockClear();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe('ThreadComposer typing isolation & performance', () => {
  it('never re-renders ThreadChat siblings, Transcript, composer controls, or other threads when typing', async () => {
    const activeThread = makeThread('thread-active', 'Active thread');
    const siblingThread = makeThread('thread-sibling', 'Sibling pane');
    const items = makeItems(activeThread.id, 30);
    const transcripts = createTranscriptCache(async () => ({
      threadId: activeThread.id,
      items,
      before: null,
    }));
    await transcripts.ensure(activeThread.id);
    setComposeHosts(['local']);
    const liveIds = new Set([activeThread.id, siblingThread.id]);

    const siblingComposerRenders = vi.fn();
    const orphanWatcherRenders = vi.fn();
    const legacyWatcherRenders = vi.fn();

    function SiblingDraftWatcher() {
      siblingComposerRenders();
      const [draft] = useComposerDraft(siblingThread, fail);
      return <span data-sibling={draft.text} />;
    }
    function OrphanWatcher() {
      orphanWatcherRenders();
      const orphans = useOrphanDrafts(liveIds);
      return <span data-orphans={orphans.length} />;
    }
    function LegacyWatcher() {
      legacyWatcherRenders();
      const sends = useLegacyFailedSends();
      return <span data-legacy={sends.length} />;
    }

    const directory: MentionCandidate[] = Array.from({ length: 2031 }, (_, i) => ({
      id: `dir-${i}`,
      title: i === 1234 ? 'Target Release Thread' : `Thread ${i}`,
      placement: i < 200 ? 'active' : 'retired',
      lastUsedAt: `2026-12-${String((i % 28) + 1).padStart(2, '0')}T12:00:00Z`,
    }));

    await act(async () =>
      root.render(
        <ThreadDirectory.Provider value={directory}>
          <ThreadChat
            thread={activeThread}
            transcripts={transcripts}
            controlItems={[]}
            queued={[]}
            detailsError=""
            save={vi.fn(async () => activeThread)}
            fail={fail}
            config={defaultConfig}
            openPalette={vi.fn()}
          />
          <SiblingDraftWatcher />
          <OrphanWatcher />
          <LegacyWatcher />
        </ThreadDirectory.Provider>,
      ),
    );

    const textarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Message"]',
    )!;
    expect(textarea).not.toBeNull();
    // Plain composer starts with zero mentions -> no `.mention-overlay` DOM node mounted.
    expect(container.querySelector('.mention-overlay')).toBeNull();

    // Clear all render counters after initial mount.
    headerRenders.mockClear();
    markdownRenders.mockClear();
    statusSlotRenders.mockClear();
    activityTimingRenders.mockClear();
    decisionDockRenders.mockClear();
    attachmentsRenders.mockClear();
    hostSegmentRenders.mockClear();
    siblingComposerRenders.mockClear();
    orphanWatcherRenders.mockClear();
    legacyWatcherRenders.mockClear();
    matchThreadsCalls.mockClear();

    // Type 20 characters one by one into the main chat composer.
    await typeCharByChar(textarea, 'Ship the fix cleanly');
    expect(textarea.value).toBe('Ship the fix cleanly');

    // ThreadChat itself, Transcript, Markdown, StatusSlot, ActivityTiming, DecisionDock,
    // ComposerControls (HostSegment), ComposerAttachments, sibling pane drafts, orphan drafts,
    // and legacy failed sends MUST NOT re-render on a single keystroke!
    expect(headerRenders).not.toHaveBeenCalled();
    expect(markdownRenders).not.toHaveBeenCalled();
    expect(statusSlotRenders).not.toHaveBeenCalled();
    expect(activityTimingRenders).not.toHaveBeenCalled();
    expect(decisionDockRenders).not.toHaveBeenCalled();
    expect(hostSegmentRenders).not.toHaveBeenCalled();
    expect(attachmentsRenders).not.toHaveBeenCalled();
    expect(siblingComposerRenders).not.toHaveBeenCalled();
    expect(orphanWatcherRenders).not.toHaveBeenCalled();
    expect(legacyWatcherRenders).not.toHaveBeenCalled();

    // Plain typing never scans the 2,031-thread directory and never mounts `.mention-overlay`.
    expect(matchThreadsCalls).not.toHaveBeenCalled();
    expect(container.querySelector('.mention-overlay')).toBeNull();

    // Opening `@` completion finds the target among 2,031 threads and inserts a chip.
    await typeCharByChar(textarea, ' @Target');
    expect(matchThreadsCalls).toHaveBeenCalled();
    const option = container.querySelector('[role="listbox"] [role="option"]');
    expect(option?.textContent).toContain('@Target Release Thread');

    await act(async () => {
      option!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    });
    // Now that a mention exists, `.mention-overlay` mounts with the chip.
    expect(container.querySelector('.mention-overlay')).not.toBeNull();
    expect(container.querySelector('.composer-mention')?.getAttribute('data-thread-id')).toBe(
      'dir-1234',
    );
    // Still zero re-renders of ThreadChat siblings or Transcript!
    expect(headerRenders).not.toHaveBeenCalled();
    expect(markdownRenders).not.toHaveBeenCalled();
    expect(activityTimingRenders).not.toHaveBeenCalled();

    // Clearing the draft removes `.mention-overlay` again.
    await setTextareaValue(textarea, '');
    expect(container.querySelector('.mention-overlay')).toBeNull();
  });

  it('grows and shrinks via fitTextHeight without mutating document.body after one-time mirror setup', () => {
    const area = document.createElement('textarea');
    area.style.boxSizing = 'border-box';
    area.style.minHeight = '50px';
    area.style.maxHeight = '160px';
    area.style.height = '50px';
    container.append(area);
    Object.defineProperty(area, 'clientWidth', { configurable: true, value: 400 });

    const scrollHeightSpy = vi
      .spyOn(HTMLTextAreaElement.prototype, 'scrollHeight', 'get')
      .mockImplementation(function (this: HTMLTextAreaElement) {
        const lines = Math.max(1, this.value.split('\n').length);
        return lines * 24 + 26;
      });
    const clientHeightSpy = vi
      .spyOn(HTMLTextAreaElement.prototype, 'clientHeight', 'get')
      .mockImplementation(function (this: HTMLTextAreaElement) {
        return parseFloat(this.style.height) || 50;
      });

    try {
      // Prime the one-time offscreen mirror host.
      area.value = 'line 1';
      fitTextHeight(area);
      expect(area.style.height).toBe('50px');
      // Closed shadow root keeps mirror invisible to document.body textarea queries.
      expect(document.body.querySelectorAll('textarea')).toHaveLength(1);

      const appendSpy = vi.spyOn(document.body, 'append');
      const appendChildSpy = vi.spyOn(document.body, 'appendChild');
      const removeChildSpy = vi.spyOn(document.body, 'removeChild');

      // Multi-line grow (Enter / paste).
      area.value = 'line 1\nline 2\nline 3';
      fitTextHeight(area);
      expect(area.style.height).toBe('98px');

      // Shrink on Backspace / delete.
      area.value = 'line 1\nline 2';
      fitTextHeight(area);
      expect(area.style.height).toBe('74px');

      // Paste past max-height.
      area.value = '1\n2\n3\n4\n5\n6\n7\n8';
      fitTextHeight(area);
      expect(area.style.height).toBe('218px');

      // Clear all back to single line.
      area.value = '';
      fitTextHeight(area);
      expect(area.style.height).toBe('50px');

      // Zero document.body child mutations across all grow/shrink/paste/clear measurements!
      expect(appendSpy).not.toHaveBeenCalled();
      expect(appendChildSpy).not.toHaveBeenCalled();
      expect(removeChildSpy).not.toHaveBeenCalled();
      expect(document.body.querySelectorAll('textarea')).toHaveLength(1);

      appendSpy.mockRestore();
      appendChildSpy.mockRestore();
      removeChildSpy.mockRestore();
    } finally {
      scrollHeightSpy.mockRestore();
      clientHeightSpy.mockRestore();
    }
  });

  it('skips mirror measurement in useGrowWithText on single-line backspaces and past max-height', async () => {
    let currentClientHeight = 50;
    let currentScrollHeight = 50;
    let mirrorReads = 0;

    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');

    const styleEl = document.createElement('style');
    styleEl.textContent = 'textarea.grow-probe { min-height: 50px; max-height: 140px; }';
    document.head.append(styleEl);

    let liveArea: HTMLTextAreaElement | null = null;
    Object.defineProperty(HTMLTextAreaElement.prototype, 'clientWidth', {
      configurable: true,
      get() {
        return 400;
      },
    });
    Object.defineProperty(HTMLTextAreaElement.prototype, 'clientHeight', {
      configurable: true,
      get() {
        if (this === liveArea) return currentClientHeight;
        return parseFloat((this as HTMLTextAreaElement).style.height) || 50;
      },
    });
    Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
      configurable: true,
      get() {
        if (this === liveArea) return currentScrollHeight;
        mirrorReads++;
        return currentScrollHeight;
      },
    });

    function Probe({ text }: { text: string }) {
      const ref = useRef<HTMLTextAreaElement>(null);
      useGrowWithText(ref, text, 14);
      return (
        <textarea
          ref={(el) => {
            ref.current = el;
            liveArea = el;
          }}
          className="grow-probe"
          value={text}
          readOnly
        />
      );
    }

    try {
      await act(async () => root.render(<Probe text="" />));
      expect(liveArea!.style.height).toBe('50px');
      mirrorReads = 0;

      // Single-line typing & backspacing while at min-height -> 0 mirror reads.
      for (const next of ['h', 'he', 'hel', 'he', 'h', '']) {
        await act(async () => root.render(<Probe text={next} />));
      }
      expect(mirrorReads).toBe(0);

      // Wrapping onto line 2 triggers mirror measurement and grows.
      currentScrollHeight = 76;
      await act(async () => root.render(<Probe text={'line 1\nline 2'} />));
      expect(mirrorReads).toBeGreaterThan(0);
      expect(liveArea!.style.height).toBe('76px');
      currentClientHeight = 76;
      mirrorReads = 0;

      // Backspacing on line 2 down to line 1 shrinks cleanly.
      currentScrollHeight = 50;
      await act(async () => root.render(<Probe text="line 1" />));
      expect(mirrorReads).toBeGreaterThan(0);
      expect(liveArea!.style.height).toBe('50px');
      currentClientHeight = 50;
      mirrorReads = 0;

      // Pasting past max-height grows once, then further typing/backspacing while overflowing skips mirror.
      currentScrollHeight = 180;
      await act(async () => root.render(<Probe text={'1\n2\n3\n4\n5\n6'} />));
      expect(mirrorReads).toBeGreaterThan(0);
      currentClientHeight = 140;
      mirrorReads = 0;

      currentScrollHeight = 200;
      await act(async () => root.render(<Probe text={'1\n2\n3\n4\n5\n6\n7'} />));
      currentScrollHeight = 180;
      await act(async () => root.render(<Probe text={'1\n2\n3\n4\n5\n6'} />));
      expect(mirrorReads).toBe(0);

      // Raising the viewport height (and CSS max-height cap) invalidates `atMax` and refits.
      const origInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
      const rafCallbacks: FrameRequestCallback[] = [];
      const rafSpy = vi
        .spyOn(window, 'requestAnimationFrame')
        .mockImplementation((cb: FrameRequestCallback) => {
          rafCallbacks.push(cb);
          return rafCallbacks.length;
        });
      try {
        styleEl.textContent = 'textarea.grow-probe { min-height: 50px; max-height: 300px; }';
        currentScrollHeight = 240;
        currentClientHeight = 180;
        Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
        await act(async () => {
          window.dispatchEvent(new Event('resize'));
          for (const cb of rafCallbacks.splice(0)) cb(performance.now());
        });
        expect(mirrorReads).toBeGreaterThan(0);
        expect(liveArea!.style.height).toBe('240px');

        // Even without a resize event, a raised CSS max-height invalidates the `atMax` guard on edit.
        styleEl.textContent = 'textarea.grow-probe { min-height: 50px; max-height: 220px; }';
        currentScrollHeight = 240;
        currentClientHeight = 220;
        await act(async () => root.render(<Probe text={'1\n2\n3\n4\n5\n6\n7'} />));
        mirrorReads = 0;
        styleEl.textContent = 'textarea.grow-probe { min-height: 50px; max-height: 320px; }';
        currentScrollHeight = 260;
        await act(async () => root.render(<Probe text={'1\n2\n3\n4\n5\n6\n7\n8'} />));
        expect(mirrorReads).toBeGreaterThan(0);
        expect(liveArea!.style.height).toBe('260px');
      } finally {
        rafSpy.mockRestore();
        if (origInnerHeight) Object.defineProperty(window, 'innerHeight', origInnerHeight);
      }
    } finally {
      styleEl.remove();
      if (origClientHeight)
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight);
      else delete (HTMLTextAreaElement.prototype as { clientHeight?: number }).clientHeight;
      if (origScrollHeight)
        Object.defineProperty(HTMLElement.prototype, 'scrollHeight', origScrollHeight);
      else delete (HTMLTextAreaElement.prototype as { scrollHeight?: number }).scrollHeight;
      if (origClientWidth)
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth);
      else delete (HTMLTextAreaElement.prototype as { clientWidth?: number }).clientWidth;
    }
  });

  it('ranks top thread matches consistently on 2,031 candidates without full sort regressions', () => {
    const candidates: MentionCandidate[] = Array.from({ length: 2031 }, (_, i) => ({
      id: `t-${i}`,
      title: i === 500 ? 'Alpha Beta' : i === 1500 ? 'Gamma Alpha' : `Thread ${i}`,
      placement: i < 200 ? 'active' : 'retired',
      lastUsedAt: `2026-12-28T${String(Math.floor(i / 60) % 24).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00Z`,
    }));
    const matches = matchThreads(candidates, 'alpha', 't-0', 5);
    expect(matches.map((m) => m.id)).toEqual(['t-500', 't-1500']);
  });

  it('folds ASCII and non-ASCII strings with consistent locale rules (Turkish I / Işık)', () => {
    const orig = String.prototype.toLocaleLowerCase;
    const spy = vi.spyOn(String.prototype, 'toLocaleLowerCase').mockImplementation(function (
      this: string,
      locales?: Intl.LocalesArgument,
    ) {
      return orig.call(this, locales ?? 'tr-TR');
    });
    try {
      const candidates: MentionCandidate[] = [
        { id: 'turkish', title: 'Işık', placement: 'active' },
        { id: 'other', title: 'Beta', placement: 'active' },
      ];
      expect(matchThreads(candidates, 'I', 'current', 5).map((m) => m.id)).toEqual(['turkish']);
    } finally {
      spy.mockRestore();
    }
  });
});
