// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecBlock } from '../src/ExecBlock';
import { ToolLine, ToolOutputLoader } from '../src/Trace';
import { applyExecEvent, clearExecTrace } from '../src/execTrace';
import type { Item } from '../src/types';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  clearExecTrace('call_exec_1');
  clearExecTrace('call_exec_2');
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function makeItem(
  id: string,
  state: Item['state'],
  execTrace?: NonNullable<Item['tool']>['execTrace'],
): Item {
  return {
    id,
    threadId: 't1',
    kind: 'tool',
    text: '',
    state,
    tool: {
      name: 'exec',
      arguments: {
        code: 'const a = await tools.search({ query: "x" });\ntext(a);',
        description: 'Search code',
      },
      output: state === 'complete' ? 'found 3' : undefined,
      execTrace,
    },
  };
}

describe('ExecBlock', () => {
  it('highlights active executing lines live from execProgress events', async () => {
    const code =
      'const a = await tools.search({ query: "x" });\nconst b = await tools.bash({ command: "cargo test" });\ntext(b);';
    const item = makeItem('call_exec_1', 'running');

    await act(async () => {
      root.render(
        <ExecBlock
          item={item}
          code={code}
          description="Search and test"
          output=""
          running={true}
          elapsed={null}
          stopButton={null}
        />,
      );
    });

    await act(async () => {
      applyExecEvent({
        kind: 'execProgress',
        threadId: 't1',
        callId: 'call_exec_1',
        entries: [
          { seq: 1, line: 1, tool: 'search', summary: 'x', state: 'done', durationMs: 120 },
          { seq: 2, line: 2, tool: 'bash', summary: 'cargo test', state: 'running' },
        ],
        emittedPreview: 'partial output',
      });
    });

    const line1 = container.querySelector('[data-line="1"]');
    const line2 = container.querySelector('[data-line="2"]');
    expect(line1?.className).toContain('exec-line-done');
    expect(line2?.className).toContain('exec-line-running');
    expect(line2?.textContent).toContain('bash "cargo test"');
    expect(container.querySelector('.run-output')?.textContent).toContain('partial output');
  });

  it('replays persisted execTrace halted line and inline callout on completed item', async () => {
    const code = 'try {\n  await tools.merge_pr({});\n} catch {}';
    const item = makeItem('call_exec_2', 'complete', [
      {
        seq: 1,
        line: 2,
        tool: 'merge_pr',
        summary: '',
        state: 'halted',
        durationMs: 45,
        error: 'Approval declined by the user for tool `merge_pr`.',
      },
    ]);

    await act(async () => {
      root.render(
        <ExecBlock
          item={item}
          code={code}
          description="Attempt merge"
          output="[Program stopped at line 2: Approval declined]"
          running={false}
          elapsed={null}
          stopButton={null}
        />,
      );
    });

    // Collapsed by default when completed; click header to expand code & trace.
    const header = container.querySelector<HTMLButtonElement>('.run-header');
    expect(header?.textContent).toContain('stopped');
    await act(async () => {
      header?.click();
    });

    const line2 = container.querySelector('[data-line="2"]');
    expect(line2?.className).toContain('exec-line-halted');
    expect(container.querySelector('.exec-line-callout.halted')?.textContent).toContain(
      'Approval declined',
    );
  });

  it('loads omitted output for lean exec transcript items via ToolOutputLoader', async () => {
    const loader = vi.fn().mockResolvedValue('lazy exec output line');
    const leanItem: Item = {
      id: 'exec-lean-1',
      threadId: 't1',
      kind: 'tool',
      text: '',
      state: 'complete',
      at: '2026-12-30T00:00:00Z',
      tool: {
        name: 'exec',
        arguments: { code: 'text("hello")', description: 'Lean cell' },
        outputBytes: 21,
        execTrace: [
          {
            seq: 1,
            line: 1,
            tool: 'search',
            summary: 'foo',
            state: 'done',
            durationMs: 4,
          },
        ],
      },
    };
    await act(async () => {
      root.render(
        <ToolOutputLoader.Provider value={loader}>
          <ToolLine item={leanItem} />
        </ToolOutputLoader.Provider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(loader).toHaveBeenCalled();
    expect(container.textContent).toContain('lazy exec output line');
  });

  it('retries loading persisted exec output after a transient fetch failure', async () => {
    const loader = vi
      .fn()
      .mockRejectedValueOnce(new Error('link down'))
      .mockResolvedValueOnce('recovered exec output');
    const leanItem: Item = {
      id: 'exec-lean-retry',
      threadId: 't1',
      kind: 'tool',
      text: '',
      state: 'complete',
      at: '2026-12-30T00:00:00Z',
      tool: {
        name: 'exec',
        arguments: { code: 'text("ok")', description: 'Retry cell' },
        outputBytes: 21,
        execTrace: [
          {
            seq: 1,
            line: 1,
            tool: 'search',
            summary: 'foo',
            state: 'done' as const,
            durationMs: 4,
          },
        ],
      },
    };
    await act(async () => {
      root.render(
        <ToolOutputLoader.Provider value={loader}>
          <ToolLine item={leanItem} />
        </ToolOutputLoader.Provider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.textContent).toContain('link down');
    const retryBtn = container.querySelector<HTMLButtonElement>('button.exec-retry-output');
    expect(retryBtn).not.toBeNull();
    await act(async () => {
      retryBtn!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(loader).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('recovered exec output');
  });
});
