import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { registerCodeBlockCopy } from './ContentContextMenu';
import { clearExecTrace, useLiveExecTrace } from './execTrace';
import { type CodeRun, highlightedCode } from './highlightedCode';
import { localTimestamp } from './Timestamp';
import type { ExecStepState, ExecTraceEntry, Item } from './types';

function splitRunsByLine(runs: CodeRun[]): CodeRun[][] {
  const lines: CodeRun[][] = [[]];
  for (const run of runs) {
    if (run.text === '\n') {
      lines.push([]);
      continue;
    }
    const parts = run.text.split('\n');
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) lines.push([]);
      if (parts[i]) {
        lines[lines.length - 1].push(
          run.className ? { text: parts[i], className: run.className } : { text: parts[i] },
        );
      }
    }
  }
  return lines;
}

interface LineStatus {
  state: ExecStepState;
  count: number;
  totalMs: number;
  activeTools: { tool: string; summary: string; state: ExecStepState }[];
  error?: string;
}

function aggregateByLine(entries: readonly ExecTraceEntry[]): Map<number, LineStatus> {
  const map = new Map<number, LineStatus>();
  for (const entry of entries) {
    if (!entry.line || entry.line < 1) continue;
    let cur = map.get(entry.line);
    if (!cur) {
      cur = { state: entry.state, count: 0, totalMs: 0, activeTools: [] };
      map.set(entry.line, cur);
    }
    cur.count += 1;
    cur.totalMs += entry.durationMs ?? 0;
    if (entry.state === 'running' || entry.state === 'waiting_approval') {
      cur.activeTools.push({ tool: entry.tool, summary: entry.summary, state: entry.state });
      cur.state = entry.state;
    } else if (entry.state === 'halted') {
      cur.state = 'halted';
      if (entry.error) cur.error = entry.error;
    } else if (entry.state === 'error' && cur.state !== 'halted') {
      cur.state = 'error';
      if (entry.error) cur.error = entry.error;
    }
  }
  return map;
}

function summarizeCalls(entries: readonly ExecTraceEntry[]): string {
  if (entries.length === 0) return '';
  const counts = new Map<string, number>();
  for (const entry of entries) {
    counts.set(entry.tool, (counts.get(entry.tool) ?? 0) + 1);
  }
  const parts = [...counts.entries()].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name));
  return parts.length <= 4
    ? parts.join(' · ')
    : `${parts.slice(0, 4).join(' · ')} +${parts.length - 4}`;
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function firstMeaningfulLine(code: string): string {
  for (const raw of code.split('\n')) {
    const trimmed = raw.trim();
    if (trimmed && !trimmed.startsWith('//')) return trimmed.slice(0, 90);
  }
  return '';
}

export function ExecBlock({
  item,
  code,
  description,
  output,
  outputLoading,
  outputError,
  onRetryOutput,
  running,
  elapsed,
  stopButton,
}: {
  item: Item;
  code: string;
  description: string;
  output: string;
  outputLoading?: boolean;
  outputError?: string;
  onRetryOutput?: () => void;
  running: boolean;
  elapsed: ReactNode;
  stopButton: ReactNode;
}) {
  const live = useLiveExecTrace(item.id);
  const entries = useMemo<readonly ExecTraceEntry[]>(
    () => (running ? (live?.entries ?? []) : (item.tool?.execTrace ?? live?.entries ?? [])),
    [running, live?.entries, item.tool?.execTrace],
  );
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? running;

  useEffect(() => {
    if (!running && item.tool?.execTrace) {
      clearExecTrace(item.id);
    }
  }, [running, item.id, item.tool?.execTrace]);

  const [highlighted, setHighlighted] = useState<{ code: string; lines: CodeRun[][] }>();
  useEffect(() => {
    if (!open || !code) return;
    let active = true;
    void highlightedCode(code, 'javascript').then((runs) => {
      if (!active || !runs) return;
      setHighlighted({ code, lines: splitRunsByLine(runs) });
    });
    return () => {
      active = false;
    };
  }, [open, code]);

  const codeBlockRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = codeBlockRef.current;
    if (!node || !open || !code) return;
    return registerCodeBlockCopy(node, () => code);
  }, [open, code]);

  const lineStatuses = useMemo(() => aggregateByLine(entries), [entries]);
  const callPills = useMemo(() => summarizeCalls(entries), [entries]);
  const activeLineNumber = useMemo(() => {
    for (const entry of entries) {
      if (entry.line && (entry.state === 'running' || entry.state === 'waiting_approval')) {
        return entry.line;
      }
    }
    return undefined;
  }, [entries]);

  const activeRowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!running || !open || !activeLineNumber) return;
    activeRowRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [running, open, activeLineNumber]);

  const title =
    description ||
    firstMeaningfulLine(code) ||
    (running ? 'Writing a program…' : 'Code Mode program');
  const rawLines = useMemo(() => (code ? code.split('\n') : []), [code]);
  const highlightedLines = highlighted?.code === code ? highlighted.lines : undefined;

  const liveOutput = running ? (live?.emittedPreview ?? '') : output;
  const outputLines = liveOutput ? liveOutput.split('\n') : [];
  const tail = outputLines.slice(-4).join('\n');
  const hasHalted = entries.some((e) => e.state === 'halted');
  const hasError = entries.some((e) => e.state === 'error');

  return (
    <div
      className={`trace run-block exec-block ${open ? 'open' : ''}`}
      aria-busy={running}
      data-call-id={item.id}
      data-described={!!description || undefined}
    >
      <button
        type="button"
        className="run-header"
        title={localTimestamp(item.at)}
        aria-expanded={open}
        onClick={() => setUserOpen(!open)}
      >
        <span className="run-icon exec-icon" aria-hidden="true">
          JS
        </span>
        <span className={`run-title${running ? ' shimmer' : ''}`}>{title}</span>
        {hasHalted && <span className="exec-badge halted">stopped</span>}
        {!hasHalted && hasError && <span className="exec-badge error">error</span>}
        {callPills && <span className="run-programs">{callPills}</span>}
        {elapsed}
      </button>
      {stopButton}
      {open && rawLines.length > 0 && (
        <div
          ref={codeBlockRef}
          className="exec-code markdown-code-block"
          role="region"
          aria-label="JavaScript program"
        >
          {rawLines.map((plain, idx) => {
            const lineNo = idx + 1;
            const status = lineStatuses.get(lineNo);
            const isActive = status?.state === 'running' || status?.state === 'waiting_approval';
            const runs = highlightedLines?.[idx];
            const rowClass = ['exec-line', status ? `exec-line-${status.state}` : '']
              .filter(Boolean)
              .join(' ');
            return (
              <div
                key={lineNo}
                ref={lineNo === activeLineNumber ? activeRowRef : undefined}
                className={rowClass}
                data-line={lineNo}
              >
                <div className="exec-line-main">
                  <span className="exec-gutter" aria-hidden="true">
                    {isActive ? (
                      <span className="exec-dot active" />
                    ) : status?.state === 'halted' ? (
                      <span className="exec-dot halted" />
                    ) : status?.state === 'error' ? (
                      <span className="exec-dot error" />
                    ) : status?.state === 'done' ? (
                      <span className="exec-dot done" />
                    ) : null}
                    <span className="exec-lineno">{lineNo}</span>
                  </span>
                  <code className="exec-src">
                    {runs
                      ? runs.map((run, rIdx) =>
                          run.className ? (
                            <span key={rIdx} className={run.className}>
                              {run.text}
                            </span>
                          ) : (
                            run.text
                          ),
                        )
                      : plain || ' '}
                  </code>
                  {status && (
                    <span className={`exec-line-meta ${status.state}`}>
                      {isActive
                        ? status.activeTools
                            .map((t) =>
                              t.state === 'waiting_approval'
                                ? `${t.tool} · waiting for approval`
                                : t.summary
                                  ? `${t.tool} "${t.summary}"`
                                  : t.tool,
                            )
                            .join(', ')
                        : status.state === 'done'
                          ? `${status.count > 1 ? `×${status.count} · ` : ''}${formatMs(status.totalMs)}`
                          : status.state === 'halted'
                            ? 'stopped'
                            : status.state}
                    </span>
                  )}
                </div>
                {status?.error && (status.state === 'error' || status.state === 'halted') && (
                  <div className={`exec-line-callout ${status.state}`}>{status.error}</div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {!running && outputLoading && !liveOutput && (
        <div className="run-output preview">Loading output…</div>
      )}
      {!running && outputError && !liveOutput && (
        <div className="run-output preview" role="alert">
          <span>Failed to load output: {outputError}</span>
          {onRetryOutput && (
            <button type="button" className="exec-retry-output" onClick={onRetryOutput}>
              Retry
            </button>
          )}
        </div>
      )}
      {(open ? liveOutput : tail) && (
        <pre className={`run-output ${open ? '' : 'preview'}`}>{open ? liveOutput : tail}</pre>
      )}
    </div>
  );
}
