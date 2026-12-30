import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from 'react';
import { workflow } from './api';
import { DestinationHeader } from './DestinationHeader';
import { pullRequestSummary } from './destinations';
import { formatGap } from './HostChip';
import { refreshLinkedPr, useLinkedPr } from './mentionedPrs';
import { openWebUrl, safeWebUrl } from './openLink';
import { PR_GROUPS, prGroup, prSegments, type PrGroup } from './prGroups';
import { useKeptScroll } from './keptScroll';
import { useKeptChoice, useKeptCount } from './keptState';
import { followPrIndex, type PrIndex } from './prIndex';
import { prMergeTokens } from './prMergeTokens';
import { PrInspector } from './PrInspector';
import { refreshDetailsNow } from './ThreadHeader';
import { PrIcon, pullRequestStatus } from './ThreadPullRequests';
import type { PullRequest } from './types';

/** Rows drawn before "Show more", and how many each press adds. */
export const PR_PAGE = 100;

/** The selected pull request's panel: its width, kept between launches, and its bounds. */
const DETAIL_KEY = 'river-pilot-prs-detail';
const DETAIL_WIDTH = 520;
const DETAIL_MIN = 360;
const DETAIL_MAX = 900;
const clampDetail = (width: number) =>
  Math.round(Math.max(DETAIL_MIN, Math.min(DETAIL_MAX, width)));

/** The chip of a row whose merge state has no words of its own: by its group, or how it ended. */
const chipTone = (group: PrGroup | undefined, state: string) =>
  group === 'ready'
    ? 'passed'
    : group === 'blocked'
      ? 'failed'
      : state === 'MERGED'
        ? 'merged'
        : state === 'CLOSED'
          ? 'closed'
          : 'unknown';

const keyOf = (pr: PullRequest) => `${pr.threadId} ${pr.url}`;

/**
 * The Pull requests destination: every thread's pull requests, the open ones
 * grouped by what happens next, with the selected one's details beside them.
 */
export function PullRequestsPage({
  openThread,
  fail,
}: {
  openThread(id: string): void;
  fail(error: unknown): void;
}) {
  const [now, setNow] = useState(() => Date.now());
  const [index, setIndex] = useState<PrIndex>();
  const [unavailable, setUnavailable] = useState(false);
  const [segment, setSegment] = useKeptChoice('river-pilot-prs-segment');
  const [chosen, setChosen] = useKeptChoice('river-pilot-prs-chosen');
  const [limit, setLimit] = useKeptCount('river-pilot-prs-limit', PR_PAGE);
  const [busy, setBusy] = useState<string>();
  const list = useRef<HTMLDivElement>(null);
  const columns = useRef<HTMLDivElement>(null);
  const [detailWidth, setDetailWidth] = useState(() =>
    clampDetail(Number(localStorage.getItem(DETAIL_KEY)) || DETAIL_WIDTH),
  );
  const resizeDetail = (width: number) => {
    const next = clampDetail(width);
    setDetailWidth(next);
    localStorage.setItem(DETAIL_KEY, String(next));
  };
  useEffect(
    () =>
      followPrIndex(
        (value) => {
          setIndex(value);
          setUnavailable(false);
        },
        (error) => {
          setUnavailable(true);
          fail(error);
        },
        true,
      ),
    [fail],
  );
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const segments = useMemo(() => prSegments(index?.prs ?? []), [index]);
  const shownSegment = segments.some(({ state }) => state === segment) ? segment : 'OPEN';
  const listRef = useKeptScroll(list, `river-pilot-prs-scroll-${shownSegment}`, 'sessionStorage');
  // In a narrow window the list and the details scroll as one.
  const columnsRef = useKeptScroll(
    columns,
    `river-pilot-prs-columns-scroll-${shownSegment}`,
    'sessionStorage',
  );
  /** The segment's pull requests in the order they are listed, with the group each open one is in. */
  const rows = useMemo(() => {
    const prs = (index?.prs ?? []).filter((pr) => pr.state === shownSegment);
    if (shownSegment !== 'OPEN') return prs.map((pr) => ({ pr, group: undefined }));
    const grouped = prs.map((pr) => ({ pr, group: prGroup(pr) }));
    return PR_GROUPS.flatMap(({ id }) => grouped.filter((row) => row.group === id));
  }, [index, shownSegment]);
  const titles = useMemo(
    () => new Map((index?.threads ?? []).map((thread) => [thread.id, thread.title])),
    [index],
  );
  const shown = rows.slice(0, limit);
  const selected = shown.find(({ pr }) => keyOf(pr) === chosen)?.pr ?? shown[0]?.pr;
  const threadTitle = (pr: PullRequest) => titles.get(pr.threadId) ?? 'Unknown thread';

  async function run(operation: string, work: () => Promise<unknown>) {
    setBusy(operation);
    try {
      await work();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(undefined);
    }
  }
  const refresh = () =>
    run('refresh', async () => {
      for (const owner of new Set((index?.prs ?? []).map((pr) => pr.threadId)))
        await workflow(owner, 'refresh_prs', {});
    });
  const detach = (pr: PullRequest) =>
    run('detach', async () => {
      await workflow(pr.threadId, 'detach_pr', { url: pr.url });
      refreshDetailsNow(pr.threadId);
    });

  const open = (url: string) => void openWebUrl(url).catch(fail);

  function key(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const at = shown.findIndex(({ pr }) => pr === selected);
    if (at < 0) return;
    if (event.key === 'Enter') {
      if (event.target instanceof Element && event.target.closest('a, button')) return;
      event.preventDefault();
      openThread(shown[at].pr.threadId);
      return;
    }
    const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: shown.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const target = shown[Math.max(0, Math.min(shown.length - 1, next))].pr;
    setChosen(keyOf(target));
    [...(list.current?.querySelectorAll<HTMLElement>('[data-pr]') ?? [])]
      .find((row) => row.dataset.pr === keyOf(target))
      ?.focus();
  }

  const row = ({ pr, group }: (typeof shown)[number]) => {
    const status = pullRequestStatus(pr, now);
    const tokens = pr.state === 'OPEN' ? prMergeTokens(pr) : [];
    const checked = Date.parse(pr.lastCheckedAt);
    const prUrl = safeWebUrl(pr.url);
    const title = threadTitle(pr);
    return (
      <div
        key={keyOf(pr)}
        className="prs-row"
        role="option"
        data-pr={keyOf(pr)}
        data-group={group}
        aria-selected={pr === selected}
        tabIndex={pr === selected ? 0 : -1}
        onClick={() => setChosen(keyOf(pr))}
        onFocus={(event) => {
          if (event.target === event.currentTarget) setChosen(keyOf(pr));
        }}
        onDoubleClick={() => openThread(pr.threadId)}
      >
        <PrIcon tone={status.tone} stale={status.stale} />
        {prUrl ? (
          <a
            className="prs-number prs-number-link"
            href={prUrl}
            rel="noopener noreferrer"
            tabIndex={pr === selected ? 0 : -1}
            title={`Open PR #${pr.number} on GitHub (${prUrl})`}
            aria-label={`Open PR #${pr.number} on GitHub`}
            onMouseDown={(event) => {
              if (pr !== selected) event.preventDefault();
            }}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              if (event.detail > 1) return;
              open(prUrl);
            }}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            #{pr.number}
          </a>
        ) : (
          <span className="prs-number">#{pr.number}</span>
        )}
        <span className="prs-title" title={pr.title}>
          {pr.title}
        </span>
        {Number.isFinite(checked) && (
          <span className="prs-checked">checked {formatGap(now - checked)} ago</span>
        )}
        <span className="prs-thread" title={title}>
          {title}
        </span>
        <span className="prs-state">
          {(tokens.length
            ? tokens
            : [{ label: status.label, tone: chipTone(group, pr.state) }]
          ).map((token) => (
            <span key={token.label} className={`thread-prs-row-status ${token.tone}`}>
              {token.label}
            </span>
          ))}
        </span>
      </div>
    );
  };
  const groups: { id: PrGroup | undefined; name: string }[] =
    shownSegment === 'OPEN' ? PR_GROUPS : [{ id: undefined, name: '' }];

  return (
    <div className="prs-page">
      <div className="prs-head">
        <DestinationHeader name="Pull requests" counts={index && pullRequestSummary(index.prs)} />
        {segments.length > 1 && (
          <div className="segmented" role="group" aria-label="State">
            {segments.map(({ state, name }) => (
              <button
                key={state}
                type="button"
                className={state === shownSegment ? 'active' : undefined}
                aria-pressed={state === shownSegment}
                onClick={() => {
                  setSegment(state);
                  setLimit(PR_PAGE);
                }}
              >
                {name}
              </button>
            ))}
          </div>
        )}
        <button
          type="button"
          disabled={!!busy || !index}
          onClick={() => {
            void refresh();
          }}
        >
          {busy === 'refresh' ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>
      <div
        ref={columnsRef}
        className="prs-columns"
        style={{ '--prs-detail': `${detailWidth}px` } as CSSProperties}
      >
        <div
          ref={listRef}
          className="prs-list"
          role="listbox"
          aria-label="Pull requests"
          onKeyDown={key}
        >
          {!index && (
            <p className="muted" role="status">
              {unavailable ? 'Pull requests are unavailable.' : 'Loading pull requests…'}
            </p>
          )}
          {index && !rows.length && (
            <p className="muted">
              {index.prs.length ? 'No open pull requests.' : 'No pull requests attached yet.'}
            </p>
          )}
          {groups.map(({ id, name }) => {
            const members = shown.filter((each) => each.group === id);
            if (!members.length) return null;
            return (
              <div key={name} className="prs-group" role="group" aria-label={name || undefined}>
                {name && (
                  <h2>
                    {name}
                    <span>{rows.filter((each) => each.group === id).length}</span>
                  </h2>
                )}
                {members.map(row)}
              </div>
            );
          })}
          {rows.length > shown.length && (
            <button type="button" className="prs-more" onClick={() => setLimit(limit + PR_PAGE)}>
              Show {Math.min(PR_PAGE, rows.length - shown.length)} more
            </button>
          )}
        </div>
        {selected && (
          <div
            className="prs-resizer"
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label="Resize pull request details"
            aria-valuemin={DETAIL_MIN}
            aria-valuemax={DETAIL_MAX}
            aria-valuenow={detailWidth}
            title="Drag to resize (double-click to reset)"
            onPointerDown={(event) => {
              event.preventDefault();
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
              if (!event.currentTarget.hasPointerCapture(event.pointerId) || !columns.current)
                return;
              resizeDetail(columns.current.getBoundingClientRect().right - event.clientX);
            }}
            onDoubleClick={() => resizeDetail(DETAIL_WIDTH)}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
              event.preventDefault();
              event.stopPropagation();
              resizeDetail(detailWidth + (event.key === 'ArrowLeft' ? 16 : -16));
            }}
          />
        )}
        {selected && (
          <PullRequestDetail
            pr={selected}
            now={now}
            thread={threadTitle(selected)}
            via={
              selected.via && selected.via !== selected.threadId
                ? {
                    id: selected.via,
                    title: titles.get(selected.via) ?? selected.via,
                    known: titles.has(selected.via),
                  }
                : undefined
            }
            detaching={busy === 'detach'}
            busy={!!busy}
            openThread={openThread}
            detach={detach}
            fail={fail}
          />
        )}
      </div>
    </div>
  );
}

function PullRequestDetail({
  pr,
  now,
  thread,
  via,
  busy,
  detaching,
  openThread,
  detach,
  fail,
}: {
  pr: PullRequest;
  now: number;
  thread: string;
  via?: { id: string; title: string; known: boolean };
  busy: boolean;
  detaching: boolean;
  openThread(id: string): void;
  detach(pr: PullRequest): Promise<void>;
  fail(error: unknown): void;
}) {
  // The index omits descriptions. Keep its live status and read only the missing body.
  const previewUrl = pr.body == null ? pr.url : undefined;
  const preview = useLinkedPr(pr.threadId, previewUrl);
  useEffect(() => {
    if (previewUrl) refreshLinkedPr(pr.threadId, previewUrl);
  }, [pr.threadId, previewUrl, pr.lastCheckedAt]);
  const stale = pullRequestStatus(pr, now).stale;
  /** The page opens every link in the user's own browser. */
  const open = (url: string) => {
    const safe = safeWebUrl(url);
    if (safe) void openWebUrl(safe).catch(fail);
  };
  /** The thread that owns the PR: its name above, or Open thread below. */
  const openOwner = () => {
    openThread(pr.threadId);
  };
  return (
    <aside className="prs-detail" aria-label="Pull request" data-pr={keyOf(pr)}>
      <PrInspector
        url={pr.url}
        label={`#${pr.number}`}
        state={
          pr.state === 'MERGED'
            ? 'merged'
            : pr.state === 'CLOSED'
              ? 'closed'
              : pr.isDraft
                ? 'draft'
                : 'open'
        }
        pr={preview.pr?.body ? { ...pr, body: preview.pr.body } : pr}
        unavailable={false}
        nowMs={now}
        checkedAt={pr.lastCheckedAt}
        meta={
          <>
            <button
              type="button"
              className="thread-prs-other-thread"
              title={`Owned by thread: ${thread}`}
              onClick={openOwner}
            >
              From {thread}
            </button>
            {via &&
              (via.known ? (
                <>
                  <span> · via </span>
                  <button
                    type="button"
                    className="thread-prs-other-thread"
                    title={via.title}
                    onClick={() => openThread(via.id)}
                  >
                    {via.title}
                  </button>
                </>
              ) : (
                <span> · via {via.title}</span>
              ))}
            {stale && <span> · stale</span>}
          </>
        }
        actions={[
          { label: 'Open thread', run: openOwner },
          {
            label: detaching ? 'Detaching…' : 'Detach',
            separator: true,
            unavailable: busy ? 'Another action is running' : undefined,
            run: () => void detach(pr),
          },
        ]}
        open={open}
        openOnGitHub={open}
        fail={fail}
        threadId={pr.threadId}
      />
    </aside>
  );
}
