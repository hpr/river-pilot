// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { groupWork, WorkContent } from '../src/WorkBlock';
import { Markdown } from '../src/Markdown';
import { Reasoning } from '../src/Trace';
import * as streamingMarkdownMod from '../src/streamingMarkdown';
import { applyTranscriptEvent } from '../src/transcripts';
import type { Item } from '../src/types';

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const call = (id: string, name: string, state: Item['state'] = 'running'): Item => ({
  id,
  threadId: 'thread',
  kind: 'tool',
  state,
  text: '',
  tool: { name, arguments: { path: `${id}.ts` } },
});

async function render(items: Item[], continuing = true) {
  const runs = groupWork(items, continuing).filter((entry) => entry.kind === 'work');
  await act(async () => root.render(runs.map((run) => <WorkContent key={run.id} run={run} />)));
}

it.each([
  ['read_file', 'Exploring', 'Explored'],
  ['edit_file', 'Editing', 'Edited'],
])(
  'keeps a %s group active across batches without reopening completed calls',
  async (name, active, done) => {
    let items = [call('first', name), call('second', name)];
    const update = async (item: Item) => {
      items = applyTranscriptEvent(items, { kind: 'item', threadId: 'thread', item });
      await render(items);
    };
    const headline = () => container.querySelector('.tool-group > summary strong span')!;
    await render(items);
    expect(headline().textContent).toBe(active);
    for (const id of ['second', 'first']) {
      await update(call(id, name, 'complete'));
      expect(headline().textContent).toBe(active);
      expect(headline().classList.contains('shimmer')).toBe(true);
      expect(container.querySelector(`[data-call-id="${id}"]`)?.getAttribute('aria-busy')).toBe(
        'false',
      );
    }
    await update(call('third', name, 'pending'));
    await update(call('third', name, 'complete'));
    expect(headline().textContent).toBe(active);
    expect(container.querySelectorAll('.tool-line[aria-busy="true"]')).toHaveLength(0);
    expect(container.querySelector('.edit-filename')).toBeNull();
    await update({
      ...call('command', 'bash'),
      tool: { name: 'bash', arguments: { command: 'npm run check' } },
    });
    expect(headline().textContent).toBe(done);
    expect(headline().classList.contains('shimmer')).toBe(false);
    expect(container.querySelector('.run-title.shimmer')).not.toBeNull();
  },
);

it.each(['read_file', 'edit_file'])(
  'does not extend a %s group across a visible boundary',
  async (name) => {
    const items = [
      {
        ...call('command', 'bash'),
        tool: { name: 'bash', arguments: { command: 'npm run check' } },
      },
      call('first', name, 'complete'),
      call('second', name, 'complete'),
    ];
    for (const kind of ['assistant', 'user', 'approval', 'error'] as const) {
      await render(items);
      expect(container.querySelector('.tool-group > summary .shimmer')).not.toBeNull();
      await render([
        ...items,
        { ...call('boundary', ''), kind, text: 'Boundary', state: 'complete' },
      ]);
      const group = container.querySelector('.tool-group')!;
      expect(group.getAttribute('aria-busy')).toBe('false');
      expect(group.querySelector(':scope > summary .shimmer')).toBeNull();
      expect(container.querySelector('.run-title.shimmer')).not.toBeNull();
    }
  },
);

it.each(['read_file', 'edit_file'])(
  'settles a %s group when the turn waits or stops',
  async (name) => {
    const items = [call('first', name, 'complete'), call('second', name, 'complete')];
    await render(items);
    expect(container.querySelector('.tool-group > summary .shimmer')).not.toBeNull();
    await render(items, false);
    expect(container.querySelector('.tool-group')?.getAttribute('aria-busy')).toBe('false');
    expect(container.querySelector('.shimmer')).toBeNull();
  },
);

it('labels hosted web search and code execution rows', async () => {
  const hosted = (
    id: string,
    name: string,
    args: Record<string, unknown>,
    state: Item['state'],
  ): Item => ({
    id,
    threadId: 'thread',
    kind: 'tool',
    state,
    text: '',
    tool: { name, arguments: args },
  });
  await render(
    [
      hosted('ws_1', 'web_search', { query: 'latest rust' }, 'running'),
      hosted('ws_2', 'open_page', { url: 'https://blog.rust-lang.org/' }, 'complete'),
      hosted('srv_1', 'code_execution', { code: 'print(1)' }, 'complete'),
    ],
    true,
  );
  const text = container.textContent ?? '';
  expect(text).toContain('Searching the web');
  expect(text).toContain('latest rust');
  expect(text).toContain('https://blog.rust-lang.org/');
  expect(text).toContain('Ran code');
});

it('uses incremental streaming markdown for an expanded running reasoning block and matches a full parse on completion', async () => {
  const spy = vi.spyOn(streamingMarkdownMod, 'streamingMarkdown');
  try {
    const at = '2026-12-28T21:18:00Z';
    const prelude = '*Reasoning step.*\n\n'.repeat(130);
    const makeReasoning = (text: string, state: Item['state']): Item => ({
      id: 'reason-1',
      threadId: 'thread',
      kind: 'reasoning',
      state,
      text,
      at,
    });

    await act(async () => root.render(<Reasoning items={[makeReasoning(prelude, 'running')]} />));
    // Collapsed by default: no markdown mounted yet.
    expect(spy).toHaveBeenCalledTimes(0);

    const details = container.querySelector<HTMLDetailsElement>('.reasoning-trace')!;
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
    });
    expect(spy).toHaveBeenCalledTimes(1);

    // Streaming updates reuse the same incremental renderer, and settling to complete
    // produces output identical to a fresh non-streaming full parse.
    const finalText = prelude + 'Final **reasoning** conclusion.';
    await act(async () => root.render(<Reasoning items={[makeReasoning(finalText, 'running')]} />));
    expect(spy).toHaveBeenCalledTimes(1);

    await act(async () =>
      root.render(<Reasoning items={[makeReasoning(finalText, 'complete')]} />),
    );
    expect(spy).toHaveBeenCalledTimes(1);
    const streamedHtml = container.querySelector('.reasoning-text')!.innerHTML;

    const fullHost = document.createElement('div');
    document.body.append(fullHost);
    const fullRoot = createRoot(fullHost);
    try {
      await act(async () => fullRoot.render(<Markdown text={finalText} at={at} />));
      expect(streamedHtml).toBe(fullHost.innerHTML);
    } finally {
      await act(async () => fullRoot.unmount());
      fullHost.remove();
    }

    // Collapsing and re-opening a completed reasoning block mounts cleanly without streaming.
    spy.mockClear();
    await act(async () => {
      details.open = false;
      details.dispatchEvent(new Event('toggle'));
    });
    expect(container.querySelector('.reasoning-text')).toBeNull();
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event('toggle'));
    });
    expect(spy).toHaveBeenCalledTimes(0);
    expect(container.querySelector('.reasoning-text')!.innerHTML).toBe(streamedHtml);

    // A reasoning block that mounts already completed does not allocate a streaming cache.
    spy.mockClear();
    await act(async () =>
      root.render(
        <Reasoning items={[{ ...makeReasoning(finalText, 'complete'), id: 'reason-done' }]} />,
      ),
    );
    expect(spy).toHaveBeenCalledTimes(0);
  } finally {
    spy.mockRestore();
  }
});
