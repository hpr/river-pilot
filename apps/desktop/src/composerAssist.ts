import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { fileArgs } from './hosts';
import type { FileMatch } from './fileSearch';
import { messageOf } from './userMessage';
import { workspacePath } from './workspace';
import { ensureWorkspaceFiles } from './workspaceFiles';
import type { Artifact, Item, PlanTask, Thread } from './types';

/** Where a plan stands: the step in hand, of how many, and the one after it. */
export interface PlanProgress {
  /** The step being worked on; with none in hand, how many are done. */
  step: number;
  total: number;
  current?: PlanTask;
  next?: PlanTask;
}

/** Progress through a plan's tasks. Cancelled tasks are not steps. */
export function planProgress(tasks: readonly PlanTask[]): PlanProgress | undefined {
  const steps = tasks.filter((task) => task.status !== 'cancelled');
  if (!steps.length) return;
  const done = steps.filter((task) => task.status === 'completed').length;
  const current = steps.find((task) => task.status === 'in_progress');
  return {
    step: current ? done + 1 : done,
    total: steps.length,
    current,
    next: steps.find((task) => task.status === 'pending'),
  };
}

/** The plan a thread is working through: its newest that is neither finished nor trashed. */
export function activePlan(artifacts: readonly Artifact[] | undefined): Artifact | undefined {
  return artifacts
    ?.filter((plan) => plan.kind === 'plan' && !plan.trashed && plan.state !== 'completed')
    .reduce<Artifact | undefined>(
      (latest, plan) => (latest && latest.at >= plan.at ? latest : plan),
      undefined,
    );
}

/** The text of the newest message the user typed, among items oldest first. */
export function lastSentText(items: readonly Item[]): string | undefined {
  return items.findLast(
    (item) => item.kind === 'user' && !!item.text.trim() && messageOf(item).type === 'text',
  )?.text;
}

/**
 * A workspace file as a message names it: its path in inline code, which a
 * sent message shows as a link that opens the file.
 */
export function fileToken(path: string): string {
  return `\`${path}\``;
}

const MIRROR_STYLES = [
  'boxSizing',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'borderTopStyle',
  'borderRightStyle',
  'borderBottomStyle',
  'borderLeftStyle',
  'fontFamily',
  'fontSize',
  'fontStyle',
  'fontWeight',
  'fontVariant',
  'letterSpacing',
  'lineHeight',
  'tabSize',
  'textIndent',
  'textTransform',
  'wordBreak',
  'overflowWrap',
  'whiteSpace',
  'direction',
] as const;

interface MirrorPool {
  host: HTMLDivElement;
  mirror: HTMLTextAreaElement;
  applied: string[];
  appliedWidth: string;
}

const mirrorPools = new WeakMap<Document, MirrorPool>();

function getMirrorPool(doc: Document): MirrorPool {
  let pool = mirrorPools.get(doc);
  if (!pool) {
    const host = doc.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.style.position = 'fixed';
    host.style.top = '-9999px';
    host.style.left = '-9999px';
    host.style.width = '1px';
    host.style.height = '1px';
    host.style.overflow = 'hidden';
    host.style.visibility = 'hidden';
    host.style.pointerEvents = 'none';
    host.style.contain = 'strict';
    const mirror = doc.createElement('textarea');
    mirror.setAttribute('aria-hidden', 'true');
    mirror.tabIndex = -1;
    mirror.readOnly = true;
    mirror.style.position = 'absolute';
    mirror.style.top = '0';
    mirror.style.left = '0';
    mirror.style.visibility = 'hidden';
    mirror.style.pointerEvents = 'none';
    mirror.style.overflow = 'hidden';
    mirror.style.resize = 'none';
    mirror.style.contain = 'layout style';
    // Keep the reused mirror inside a closed shadow root on a `contain: strict` host
    // so repeated measurements never mutate `document.body`, never invalidate layout
    // outside the host, and stay invisible to `document.querySelectorAll('textarea')`.
    const root =
      typeof host.attachShadow === 'function' ? host.attachShadow({ mode: 'closed' }) : host;
    root.append(mirror);
    doc.body.append(host);
    pool = { host, mirror, applied: new Array<string>(MIRROR_STYLES.length), appliedWidth: '' };
    mirrorPools.set(doc, pool);
  } else if (!pool.host.isConnected) {
    doc.body.append(pool.host);
  }
  return pool;
}

/**
 * Fits `element`'s height to its text without letting its parent collapse
 * during measurement. When laid out in a browser, measures in a reused
 * off-flow mirror inside a `contain: strict` host so the live box never
 * collapses, `document.body` is never mutated per edit, and fractional
 * WebView zoom rounding is absorbed; falls back to locking the parent's
 * height and preserving `element.scrollTop` when `clientWidth` is unavailable
 * (e.g. jsdom).
 */
export function fitTextHeight(
  element: HTMLTextAreaElement,
  extra = 0,
  measureHeight: 'auto' | '0' = 'auto',
): void {
  const doc = element.ownerDocument;
  if (!doc.body || element.clientWidth <= 0) {
    const parent = element.parentElement;
    const held = parent?.style.minHeight;
    const scrollTop = element.scrollTop;
    const lock = parent ? parent.getBoundingClientRect().height : 0;
    if (parent && lock > 0) parent.style.minHeight = `${lock}px`;
    element.style.height = measureHeight;
    element.style.height = `${element.scrollHeight + extra}px`;
    if (element.scrollTop !== scrollTop) element.scrollTop = scrollTop;
    if (parent && lock > 0) parent.style.minHeight = held ?? '';
    return;
  }
  const style = getComputedStyle(element);
  const pool = getMirrorPool(doc);
  const { mirror, applied } = pool;
  if (mirror.rows !== element.rows) mirror.rows = element.rows;
  if (mirror.value !== element.value) mirror.value = element.value;
  if (mirror.placeholder !== element.placeholder) mirror.placeholder = element.placeholder;
  for (let i = 0; i < MIRROR_STYLES.length; i++) {
    const property = MIRROR_STYLES[i];
    const value = style[property];
    if (applied[i] !== value) {
      applied[i] = value;
      mirror.style[property] = value;
    }
  }
  const bordersX =
    (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.borderRightWidth) || 0);
  const bordersY =
    style.boxSizing === 'border-box'
      ? (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0)
      : 0;
  const paddingsX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
  const paddingsY =
    style.boxSizing === 'border-box'
      ? 0
      : (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
  // The box is measured as it is laid out. A transform on it changes how wide it is drawn, not
  // where its text wraps, so a box drawn narrower or wider than its layout is taken at its
  // layout width; otherwise the rectangle's own width keeps the fraction a zoomed window gives.
  const drawnWidth = element.getBoundingClientRect().width;
  const rectWidth =
    element.offsetWidth > 0 && Math.abs(drawnWidth - element.offsetWidth) > 1
      ? element.offsetWidth
      : drawnWidth;
  const scrollbarGutter = Math.max(
    0,
    element.offsetWidth - element.clientWidth - Math.round(bordersX),
  );
  const innerWidth =
    rectWidth > 0 ? Math.max(0, rectWidth - bordersX - scrollbarGutter) : element.clientWidth;
  const mirrorWidth =
    style.boxSizing === 'border-box'
      ? `${innerWidth + bordersX}px`
      : `${Math.max(0, innerWidth - paddingsX)}px`;
  if (pool.appliedWidth !== mirrorWidth) {
    pool.appliedWidth = mirrorWidth;
    mirror.style.width = mirrorWidth;
  }
  mirror.style.height = measureHeight;
  mirror.style.minHeight = measureHeight === '0' ? '0' : style.minHeight;
  mirror.style.maxHeight = 'none';
  let target = Math.max(0, mirror.scrollHeight + (extra || bordersY) - paddingsY);
  // At fractional WebView zoom, CSS-pixel rounding of scrollHeight can leave a
  // 1px overflow when applied back as height; absorb that on the off-flow mirror.
  for (let step = 0; step < 3; step++) {
    mirror.style.height = `${target}px`;
    const rounding = mirror.scrollHeight - mirror.clientHeight;
    if (rounding <= 0 || rounding > 2) break;
    target += rounding;
  }
  const next = `${target}px`;
  if (element.style.height !== next) element.style.height = next;
}

function observeTextBox(
  element: HTMLTextAreaElement,
  refit: (element: HTMLTextAreaElement) => void,
  isAtMax: () => boolean,
): () => void {
  let width = element.clientWidth;
  let windowHeight = window.innerHeight;
  let frame = 0;
  const schedule = () => {
    // Resizing the observed box inside its own callback triggers a ResizeObserver loop error.
    window.cancelAnimationFrame(frame);
    frame = window.requestAnimationFrame(() => refit(element));
  };
  const observer = new ResizeObserver(() => {
    if (element.clientWidth === width) return;
    width = element.clientWidth;
    schedule();
  });
  const onWindowResize = () => {
    if (window.innerHeight === windowHeight) return;
    windowHeight = window.innerHeight;
    // CSS `max-height` uses viewport units (e.g. `min(40vh, 320px)`), so a taller
    // window can raise the cap above a frozen `atMax` height without changing width.
    if (isAtMax()) schedule();
  };
  observer.observe(element);
  window.addEventListener('resize', onWindowResize);
  return () => {
    window.cancelAnimationFrame(frame);
    observer.disconnect();
    window.removeEventListener('resize', onWindowResize);
  };
}

/**
 * Keeps `ref`'s textarea sized to `text` and `fontSize`, refitting on width
 * changes (and vertical window resizes while capped at `max-height`) without
 * recreating its `ResizeObserver` on every keystroke and skipping measurement
 * when the box's height cannot have changed.
 */
export function useGrowWithText(
  ref: RefObject<HTMLTextAreaElement | null>,
  text: string,
  fontSize?: number,
): void {
  const previous = useRef<{ text: string; fontSize?: number } | undefined>(undefined);
  const baseHeight = useRef(0);
  const fitState = useRef({ atMin: false, atMax: false, maxHeight: Number.POSITIVE_INFINITY });
  const recordFitState = (element: HTMLTextAreaElement, currentText: string) => {
    if (element.clientHeight <= 0) {
      fitState.current = { atMin: false, atMax: false, maxHeight: Number.POSITIVE_INFINITY };
      return;
    }
    const fitted = parseFloat(element.style.height) || 0;
    const style = getComputedStyle(element);
    const maxH = parseFloat(style.maxHeight);
    const minH = parseFloat(style.minHeight) || 0;
    if (!currentText && fitted > 0) baseHeight.current = fitted;
    fitState.current = {
      atMin: fitted > 0 && fitted <= Math.max(minH, baseHeight.current),
      atMax: Number.isFinite(maxH) && fitted >= maxH,
      maxHeight: Number.isFinite(maxH) ? maxH : Number.POSITIVE_INFINITY,
    };
  };
  useLayoutEffect(() => {
    if (!ref.current) return;
    return observeTextBox(
      ref.current,
      (element) => {
        baseHeight.current = 0;
        fitState.current = { atMin: false, atMax: false, maxHeight: Number.POSITIVE_INFINITY };
        fitTextHeight(element);
        recordFitState(element, element.value);
      },
      () => fitState.current.atMax,
    );
  }, [ref]);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const prev = previous.current;
    previous.current = { text, fontSize };
    if (prev && prev.fontSize !== fontSize) {
      baseHeight.current = 0;
      fitState.current = { atMin: false, atMax: false, maxHeight: Number.POSITIVE_INFINITY };
    }
    // Skip measurement when the edit cannot change the box's height:
    // appending on a line that still fits, editing while already at single-line
    // min-height and still fitting, or editing while overflowing an unchanged max-height.
    if (prev && prev.fontSize === fontSize && element.clientHeight > 0) {
      const fits = element.scrollHeight <= element.clientHeight;
      const appended =
        prev.text.length > 0 && text.length >= prev.text.length && text.startsWith(prev.text);
      if (fits && element.style.height && (appended || fitState.current.atMin)) return;
      if (!fits && fitState.current.atMax) {
        const currentMaxH = parseFloat(getComputedStyle(element).maxHeight);
        if (Number.isFinite(currentMaxH) && currentMaxH === fitState.current.maxHeight) return;
      }
    }
    fitTextHeight(element);
    recordFitState(element, text);
  }, [ref, text, fontSize]);
}

const noFiles: FileMatch[] = [];

/**
 * Workspace files matching `query`, best first; `undefined` asks for nothing.
 * The file list loads on the first query and the search runs off the main
 * thread, so typing never waits for either. A list that cannot be read is
 * reported and completes no files.
 */
export function useFileMatches(
  thread: Pick<Thread, 'cwd' | 'remote' | 'host'>,
  query: string | undefined,
  fail: (error: unknown) => void,
  limit = 5,
): FileMatch[] {
  const cwd = workspacePath(thread);
  const host = fileArgs(cwd, thread).host;
  const wanted = query !== undefined;
  const [listed, setListed] = useState<{ key: string; paths: string[] }>();
  const [matches, setMatches] = useState<{ query: string; results: FileMatch[] }>();
  const worker = useRef<Worker>(null);
  const key = JSON.stringify([cwd, host]);
  const paths = listed?.key === key ? listed.paths : undefined;
  const loaded = paths !== undefined;
  useEffect(() => {
    if (!wanted || loaded) return;
    let current = true;
    void ensureWorkspaceFiles(cwd, host ?? null, true).then(({ paths, error }) => {
      if (!current) return;
      setListed(paths || !error ? { key, paths: paths ?? [] } : undefined);
      if (error) fail(error);
    });
    return () => {
      current = false;
    };
  }, [wanted, loaded, cwd, host, key, fail]);
  useEffect(() => {
    if (!paths?.length) return;
    const search = new Worker(new URL('./fileSearch.worker.ts', import.meta.url), {
      type: 'module',
    });
    worker.current = search;
    search.onmessage = ({ data }: MessageEvent<{ query: string; results: FileMatch[] }>) =>
      setMatches(data);
    search.onerror = (event) => fail(new Error(`File search failed: ${event.message}`));
    search.postMessage({ paths });
    return () => {
      search.terminate();
      worker.current = null;
    };
  }, [paths, fail]);
  useEffect(() => {
    if (query) worker.current?.postMessage({ query });
  }, [paths, query]);
  return query && matches?.query === query ? matches.results.slice(0, limit) : noFiles;
}
