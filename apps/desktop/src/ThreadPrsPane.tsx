import {
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { workflow } from './api';
import { RepoUrls, useListedRepositories } from './githubRepositories';
import { DaemonCapabilities, OpenBrowserTab, OpenThread, ThreadTitles } from './hooks';
import { isExternalBrowserClick } from './keys';
import { hasPrFetchError } from './prMergeTokens';
import {
  countPrFilters,
  filterPrEntries,
  formatShortAge,
  hydrateThreadPrUrls,
  isSafeHttpUrl,
  MAX_PR_LIMIT,
  pickDefaultSelectedPr,
  PR_LIMIT_STEP,
  prVisualState,
  refreshLinkedPr,
  refreshThreadPrs,
  unavailablePrEntries,
  useLinkedPr,
  useThreadPrs,
  type PrStateFilter,
  type ThreadPrEntry,
} from './mentionedPrs';
import { openLink } from './openLink';
import { ExternalIcon, mergeBlocker, PrInspector, PrStateGlyph } from './PrInspector';
import { followPrIndex, type PrIndex } from './prIndex';
import { pullRequestUrl, usePrPreview } from './prPreviews';
import { refreshDetailsNow } from './ThreadHeader';
import type { Thread, ThreadDetails } from './types';
import './thread-prs.css';

function JumpIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 5.5h7.5a2.5 2.5 0 0 1 0 5H6.5M5.5 3 3 5.5 5.5 8" />
    </svg>
  );
}

function RefreshIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M13 8a5 5 0 1 1-1.3-3.4M13 2.5v2.6h-2.6" />
    </svg>
  );
}

/**
 * A mention's words without their Markdown: a link is its text, a pull request's address its
 * short reference, and code and emphasis lose their marks.
 */
export function plainSnippet(snippet: string): string {
  return snippet
    .replace(/!?\[([^\]]*)\]\([^)]*\)?/g, '$1')
    .replace(/https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)[^\s,;)]*/gi, '$1#$2')
    .replace(/[`*]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function repoSlug(url: string | undefined): string {
  if (!url) return '';
  return url
    .replace(/^https:\/\/github\.com\//i, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

/**
 * The one thing a row says about its PR: what it waits on, or how it ended.
 * The inspector holds the rest.
 */
function rowStatus(entry: ThreadPrEntry, nowMs: number): { tone: string; label: string } {
  const pr = entry.pr;
  if (!pr) {
    return entry.hydrating || entry.needsRefresh
      ? { tone: 'unknown', label: 'Checking…' }
      : { tone: 'unknown', label: 'Mentioned' };
  }
  const since = (at: string | null | undefined) =>
    formatShortAge(at ?? undefined, nowMs).replace(/ ago$/, '');
  if (pr.state === 'MERGED')
    return { tone: 'merged', label: `Merged ${since(pr.mergedAt)}`.trim() };
  if (pr.state === 'CLOSED')
    return { tone: 'closed', label: `Closed ${since(pr.closedAt)}`.trim() };
  if (pr.mergeQueue?.state === 'queued') {
    return {
      tone: 'queued',
      label: pr.mergeQueue.position ? `Queued #${pr.mergeQueue.position}` : 'Queued',
    };
  }
  if (pr.isDraft) return { tone: 'draft', label: 'Draft' };
  const blocker = mergeBlocker(pr);
  if (
    blocker &&
    !hasPrFetchError(pr) &&
    blocker.label !== 'Status unavailable' &&
    blocker.label !== 'Required checks unknown'
  ) {
    return { tone: blocker.kind === 'behind' ? 'pending' : 'failed', label: blocker.label };
  }
  if (pr.checks === 'failed') {
    const count = pr.checkDetails?.filter((c) => c.state === 'failed').length ?? 0;
    return { tone: 'failed', label: count ? `${count} failed` : 'Checks failed' };
  }
  if (pr.reviewDecision === 'CHANGES_REQUESTED') {
    return { tone: 'failed', label: 'Changes requested' };
  }
  if (pr.readyToMerge) return { tone: 'passed', label: 'Ready to merge' };
  if (pr.checks === 'pending') {
    const count = pr.checkDetails?.filter((c) => c.state === 'pending').length ?? 0;
    return { tone: 'pending', label: count ? `${count} running` : 'Checks running' };
  }
  if (pr.reviewDecision === 'REVIEW_REQUIRED') return { tone: 'unknown', label: 'Awaiting review' };
  if (pr.checks === 'passed') return { tone: 'passed', label: 'Checks passed' };
  if (pr.checks === 'cancelled') return { tone: 'unknown', label: 'Checks cancelled' };
  if (pr.checks === 'unknown') return { tone: 'unknown', label: 'Required checks unknown' };
  return { tone: 'unknown', label: 'Open' };
}

function sameUrl(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** A linked PR the thread's list does not hold. */
function unlistedEntry(url: string): ThreadPrEntry {
  const [owner, repo, , number] = new URL(pullRequestUrl(url) ?? url).pathname.slice(1).split('/');
  return {
    url,
    owner,
    repo,
    number: Number(number),
    owned: false,
    mentionCount: 0,
    mentions: [],
    needsRefresh: false,
  };
}

/**
 * Thread PRs side panel: displays all PRs owned by (`attach_pr`) and recently mentioned in
 * the active thread, with inline inspection, multi-mention jump, viewport-scoped lazy
 * hydration, and safe GitHub click-through.
 */
export function ThreadPrsPane({
  thread,
  details,
  active,
  request,
  openDocument,
  onJumpToMention,
  fail,
}: {
  thread: Thread;
  details?: ThreadDetails;
  active: boolean;
  /** The PR a link in the chat asked for; each click has its own `id`. */
  request?: { url: string; id: number };
  openDocument?(path: string): void;
  onJumpToMention?(threadId: string, itemId: string): void;
  fail(error: unknown): void;
}) {
  const capabilities = useContext(DaemonCapabilities);
  const openBrowserTab = useContext(OpenBrowserTab);
  const openThread = useContext(OpenThread);
  const threadTitles = useContext(ThreadTitles);
  const repoUrls = useContext(RepoUrls);
  const canHydrate = capabilities.includes('pr_preview');
  const canListRepos = capabilities.includes('github_repositories');
  const [nowMs, setNowMs] = useState(Date.now);
  const [filter, setFilter] = useState<PrStateFilter>('all');
  const [selectedUrl, setSelectedUrl] = useState<string>();
  const [focusedUrl, setFocusedUrl] = useState<string>();
  const [mentionsExpandedByUrl, setMentionsExpandedByUrl] = useState<Record<string, boolean>>({});
  const [prIndex, setPrIndex] = useState<PrIndex>();
  const [detachingUrl, setDetachingUrl] = useState<string>();
  const [showUnavailable, setShowUnavailable] = useState(false);
  // A link's PR is the one shown, whatever was filtered or selected, until another is picked.
  const [shownRequest, setShownRequest] = useState<number>();
  if (request && request.id !== shownRequest) {
    setShownRequest(request.id);
    setFilter('all');
    setSelectedUrl(request.url);
    setFocusedUrl(request.url);
  }
  const paneRef = useRef<HTMLDivElement>(null);
  /** The list and its filter, which scroll apart from the selected PR below them. */
  const browseRef = useRef<HTMLDivElement>(null);
  const inspectorRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNowMs(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [active]);

  useEffect(() => {
    if (!active || thread.provisional) return;
    return followPrIndex(
      (index) => setPrIndex(index),
      () => {},
      false,
    );
  }, [active, thread.provisional]);

  // Exclude `lastCheckedAt` so routine background owned-PR polls never churn transcript scans.
  const ownedSig = (details?.prs ?? []).map((p) => `${p.url}:${p.state}:${p.checks}`).join('|');
  const ownedRepoUrls = useMemo(() => {
    const urls = details?.referencePrs ?? (details?.prs ?? []).map((p) => p.url);
    return urls.map((url) => url.replace(/\/pull\/\d+.*$/, ''));
  }, [details?.referencePrs, details?.prs]);
  const knownRepoUrl = repoUrls[thread.id];
  const listedRepos = useListedRepositories(
    [knownRepoUrl, ...ownedRepoUrls],
    canListRepos && active && !thread.provisional,
  );
  const signal = `${thread.status} ${thread.rev} ${ownedSig}`;
  const state = useThreadPrs(thread.id, active && !thread.provisional, signal, listedRepos);
  const data = state.data;

  const counts = useMemo(() => countPrFilters(data), [data]);
  const owned = useMemo(() => filterPrEntries(data?.owned ?? [], filter), [data, filter]);
  const mentioned = useMemo(() => filterPrEntries(data?.mentioned ?? [], filter), [data, filter]);
  const allVisible = useMemo(() => [...owned, ...mentioned], [owned, mentioned]);
  const unavailable = useMemo(() => unavailablePrEntries(data), [data]);
  const hydratingCount = useMemo(
    () =>
      [...(data?.owned ?? []), ...(data?.mentioned ?? [])].filter(
        (entry) => !entry.pr && !entry.unavailable && (entry.hydrating || entry.needsRefresh),
      ).length,
    [data],
  );

  // The list may not hold a link's PR yet, or at all: it is still loading, the PR's row has not
  // been read, or it is older than the mentions listed. It is read by itself then, through
  // the thread's host, shows from the link's own preview until that answers, and never as another PR.
  const requestedUrl = request && selectedUrl === request.url ? request.url : undefined;
  const listed = requestedUrl
    ? [...(data?.owned ?? []), ...(data?.mentioned ?? [])].find((entry) =>
        sameUrl(entry.url, requestedUrl),
      )
    : undefined;
  const unlistedUrl = listed?.pr ? undefined : requestedUrl;
  const read = useLinkedPr(thread.id, unlistedUrl);
  const preview = usePrPreview(unlistedUrl);
  const linkedPr = read.pr ?? preview.pr;
  const linkedNote = read.pr ? read.note : preview.note;
  useEffect(() => {
    if (active && canHydrate && unlistedUrl) refreshLinkedPr(thread.id, unlistedUrl);
  }, [active, canHydrate, thread.id, unlistedUrl, nowMs]);
  const linked = useMemo(
    () =>
      unlistedUrl
        ? {
            ...(listed ?? unlistedEntry(unlistedUrl)),
            owned: !!listed?.owned || !!details?.prs.some((pr) => sameUrl(pr.url, unlistedUrl)),
            pr: linkedPr,
            cachedAt: linkedPr?.lastCheckedAt ?? undefined,
            note: linkedNote,
          }
        : undefined,
    [unlistedUrl, listed, details?.prs, linkedPr, linkedNote],
  );
  // The card may be scrolled down its description from the last PR it showed.
  useEffect(() => {
    if (request) inspectorRef.current?.scrollTo?.({ top: 0 });
  }, [request]);

  const selected = useMemo(
    () => linked ?? pickDefaultSelectedPr(allVisible, selectedUrl),
    [linked, allVisible, selectedUrl],
  );
  // Active keyboard row in the listbox: tracks focused row across both verified and pending
  // entries so Arrow/Enter/j always act on the focused row and the listbox stays reachable
  // even while every row is still hydrating.
  const activeRow = useMemo(() => {
    if (!allVisible.length) return undefined;
    const candidate = focusedUrl ?? selected?.url;
    if (candidate) {
      const lower = candidate.toLowerCase();
      const match = allVisible.find((item) => item.url.toLowerCase() === lower);
      if (match) return match;
    }
    return allVisible[0];
  }, [allVisible, focusedUrl, selected?.url]);

  // Viewport-bounded lazy hydration: hydrate rows intersecting the scroll pane under `all`,
  // and keep pending mentions hydrating even when a state filter hides un-hydrated rows.
  const pendingHydrationKey = useMemo(
    () =>
      (data?.mentioned ?? [])
        .filter((e) => !e.unavailable && (!e.pr || e.needsRefresh))
        .map((e) => e.url)
        .join('\n'),
    [data?.mentioned],
  );

  useEffect(() => {
    if (!active || !canHydrate || !pendingHydrationKey) return;
    const pendingUrls = pendingHydrationKey.split('\n');
    if (typeof IntersectionObserver === 'undefined' || filter !== 'all') {
      void hydrateThreadPrUrls(thread.id, pendingUrls, false);
      return;
    }
    const pendingSet = new Set(pendingUrls.map((u) => u.toLowerCase()));
    const observer = new IntersectionObserver(
      (entries) => {
        const visibleUrls: string[] = [];
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const url = entry.target.getAttribute('data-pr-url');
          if (url && pendingSet.has(url.toLowerCase())) {
            visibleUrls.push(url);
            observer.unobserve(entry.target);
          }
        }
        if (visibleUrls.length) {
          void hydrateThreadPrUrls(thread.id, visibleUrls, false);
        }
      },
      { root: browseRef.current, rootMargin: '80px 0px' },
    );
    const nodes =
      listRef.current?.querySelectorAll<HTMLElement>('.thread-prs-row-wrap[data-pr-url]') ?? [];
    for (const node of nodes) {
      const url = node.getAttribute('data-pr-url');
      if (url && pendingSet.has(url.toLowerCase())) observer.observe(node);
    }
    return () => observer.disconnect();
  }, [active, canHydrate, thread.id, pendingHydrationKey, filter, allVisible.length]);

  const workspaceSlug = repoSlug(data?.repoUrl);

  const openExternal = (url: string, event?: MouseEvent | KeyboardEvent) => {
    if (!isSafeHttpUrl(url)) return;
    const externalBrowser =
      event && 'metaKey' in event ? isExternalBrowserClick(event.nativeEvent) : false;
    void openLink(url, {
      openBrowserTab,
      externalBrowser,
    }).catch(fail);
  };
  /** The controls that say they leave for GitHub open the user's own browser, where they are signed in. */
  const openOnGitHub = (url: string) => {
    if (!isSafeHttpUrl(url)) return;
    void openLink(url, { openBrowserTab, externalBrowser: true }).catch(fail);
  };

  const handleRefresh = () => {
    if (canHydrate && unlistedUrl) refreshLinkedPr(thread.id, unlistedUrl, true);
    if ((data?.totalOwned ?? data?.owned.length ?? 0) > 0) {
      void workflow(thread.id, 'refresh_prs', {})
        .then(() => refreshDetailsNow(thread.id))
        .catch(fail);
    }
    refreshThreadPrs(thread.id, {
      limit: state.limit,
      forceHydrate: canHydrate,
      hydrate: canHydrate,
      listed: listedRepos,
    });
  };

  const handleDetach = async (entry: ThreadPrEntry) => {
    if (!entry.owned || detachingUrl) return;
    setDetachingUrl(entry.url);
    try {
      await workflow(thread.id, 'detach_pr', { url: entry.url });
      refreshDetailsNow(thread.id);
      refreshThreadPrs(thread.id, { limit: state.limit, hydrate: false, listed: listedRepos });
    } catch (error) {
      fail(error);
    } finally {
      setDetachingUrl(undefined);
    }
  };

  const handleListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    // Never hijack Enter/j when focus is on a sibling action button.
    if ((event.target as Element | null)?.closest('button')) return;
    const focusedOptionUrl = (event.target as Element | null)
      ?.closest<HTMLElement>('[role="option"][data-pr-url]')
      ?.getAttribute('data-pr-url');
    const anchorUrl = focusedOptionUrl ?? activeRow?.url;
    const idx = anchorUrl
      ? allVisible.findIndex((item) => item.url.toLowerCase() === anchorUrl.toLowerCase())
      : -1;
    if (idx < 0) return;

    if (event.key === 'Enter') {
      event.preventDefault();
      openExternal(allVisible[idx].url, event);
      return;
    }
    if ((event.key === 'j' || event.key === 'J') && onJumpToMention) {
      const target = allVisible[idx].mentions[0];
      if (target) {
        event.preventDefault();
        onJumpToMention(thread.id, target.itemId);
      }
      return;
    }
    const nextIdx = {
      ArrowDown: idx + 1,
      ArrowUp: idx - 1,
      Home: 0,
      End: allVisible.length - 1,
    }[event.key];
    if (nextIdx === undefined) return;
    event.preventDefault();
    const clamped = Math.max(0, Math.min(allVisible.length - 1, nextIdx));
    const next = allVisible[clamped];
    setFocusedUrl(next.url);
    if (next.pr) setSelectedUrl(next.url);
    const el = listRef.current?.querySelector<HTMLElement>(
      `[role="option"][data-pr-url="${CSS.escape(next.url)}"]`,
    );
    el?.focus();
  };

  if (state.loading && !data && !linked) {
    return (
      <div className="thread-prs-pane">
        <p className="muted" role="status">
          Loading pull requests…
        </p>
      </div>
    );
  }

  if (state.failed && !data && !linked) {
    return (
      <div className="thread-prs-pane">
        <p className="muted" role="status">
          Pull requests for this thread could not be loaded.
        </p>
        <button type="button" className="thread-prs-more" onClick={handleRefresh}>
          Retry
        </button>
      </div>
    );
  }

  const totalCount = (data?.owned.length ?? 0) + (data?.mentioned.length ?? 0);
  const hasMoreAny = Boolean(data?.hasMore || data?.hasMoreOwned);
  if (totalCount === 0 && !hasMoreAny && !linked) {
    return (
      <div className="thread-prs-pane">
        <div className="thread-prs-toolbar">
          <span className="thread-prs-toolbar-status" role="status">
            No pull requests owned or mentioned in this thread yet.
          </span>
          <button
            type="button"
            className="thread-prs-refresh"
            aria-label="Refresh pull request statuses"
            title="Refresh pull request statuses"
            disabled={state.refreshing}
            onClick={handleRefresh}
          >
            <RefreshIcon />
          </button>
        </div>
      </div>
    );
  }

  const totalOwned = data?.totalOwned ?? data?.owned.length ?? 0;
  const hasMoreOwned = Boolean(data?.hasMoreOwned && totalOwned > (data?.owned.length ?? 0));
  const selectedRepoSlug = selected ? `${selected.owner}/${selected.repo}`.toLowerCase() : '';
  const selectedCrossRepo = Boolean(selectedRepoSlug && selectedRepoSlug !== workspaceSlug);
  const selectedPr = selected?.pr;
  const otherOwner = (() => {
    if (!selected || selected.owned || !prIndex) return undefined;
    const match = prIndex.prs.find(
      (pr) => sameUrl(pr.url, selected.url) && pr.threadId && pr.threadId !== thread.id,
    );
    if (!match) return undefined;
    const title =
      threadTitles[match.threadId] || prIndex.threads.find((t) => t.id === match.threadId)?.title;
    return title ? { id: match.threadId, title } : undefined;
  })();
  const selectedMentionsExpanded = selected ? Boolean(mentionsExpandedByUrl[selected.url]) : false;
  const latestSelectedMention = selected?.mentions[0];
  const olderSelectedMentions = selected ? selected.mentions.slice(1) : [];

  const renderRow = (entry: ThreadPrEntry) => {
    const visual = prVisualState(entry);
    const status = rowStatus(entry, nowMs);
    const entrySlug = `${entry.owner}/${entry.repo}`.toLowerCase();
    const crossRepo = Boolean(entrySlug && entrySlug !== workspaceSlug);
    const isSelected = selected?.url.toLowerCase() === entry.url.toLowerCase();
    const isTabStop = activeRow?.url.toLowerCase() === entry.url.toLowerCase();
    const latestMention = entry.mentions[0];
    const titleText = entry.pr?.title ?? 'Checking status…';

    return (
      <div
        key={entry.url}
        data-pr-url={entry.url}
        className={`thread-prs-row-wrap${isSelected ? ' selected' : ''}${entry.pr ? '' : ' pending'}`}
      >
        <div
          role="option"
          aria-selected={isSelected}
          tabIndex={isTabStop ? 0 : -1}
          data-pr-url={entry.url}
          className="thread-prs-row"
          onClick={(event) => {
            if (isExternalBrowserClick(event.nativeEvent)) {
              openExternal(entry.url, event);
              return;
            }
            setFocusedUrl(entry.url);
            if (entry.pr) setSelectedUrl(entry.url);
          }}
          onFocus={() => {
            setFocusedUrl(entry.url);
            if (entry.pr) setSelectedUrl(entry.url);
          }}
        >
          <PrStateGlyph state={visual} />
          <div className="thread-prs-row-main">
            <div className="thread-prs-row-top">
              <span className="thread-prs-num">#{entry.number}</span>
              <span
                className={`thread-prs-title${entry.pr?.title ? '' : ' muted'}`}
                title={entry.pr?.title}
              >
                {titleText}
              </span>
            </div>
            {crossRepo && (
              <span className="thread-prs-repo" title={`${entry.owner}/${entry.repo}`}>
                {entry.owner}/{entry.repo}
              </span>
            )}
            <span className={`thread-prs-row-status ${status.tone}`}>{status.label}</span>
          </div>
        </div>
        <div className="thread-prs-row-acts">
          {latestMention && onJumpToMention && (
            <button
              type="button"
              className="thread-prs-mini"
              aria-label={`Jump to mention of PR #${entry.number}`}
              title="Jump to mention in transcript"
              onClick={() => onJumpToMention(thread.id, latestMention.itemId)}
            >
              <JumpIcon />
            </button>
          )}
          {isSafeHttpUrl(entry.url) && (
            <button
              type="button"
              className="thread-prs-mini"
              aria-label={`Open PR #${entry.number} on GitHub`}
              title="Open on GitHub in your browser"
              onClick={() => openOnGitHub(entry.url)}
            >
              <ExternalIcon />
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div ref={paneRef} className="thread-prs-pane" aria-label="Thread pull requests">
      {selected && (selectedPr || linked) ? (
        <section
          ref={inspectorRef}
          className="thread-prs-inspector"
          aria-label="Selected pull request"
        >
          <PrInspector
            url={selected.url}
            label={
              selectedCrossRepo
                ? `${selected.owner}/${selected.repo}#${selected.number}`
                : `#${selected.number}`
            }
            state={prVisualState(selected)}
            pr={selectedPr}
            unavailable={Boolean(read.unavailable || !canHydrate)}
            nowMs={nowMs}
            checkedAt={selected.cachedAt}
            meta={
              otherOwner &&
              (openThread ? (
                <button
                  type="button"
                  className="thread-prs-other-thread"
                  title={`Owned by thread: ${otherOwner.title}`}
                  onClick={() => openThread(otherOwner.id)}
                >
                  From {otherOwner.title}
                </button>
              ) : (
                <span
                  className="thread-prs-other-thread"
                  title={`Owned by thread: ${otherOwner.title}`}
                >
                  From {otherOwner.title}
                </span>
              ))
            }
            open={openExternal}
            openOnGitHub={openOnGitHub}
            fail={fail}
            actions={
              selected.owned
                ? [
                    {
                      label: detachingUrl === selected.url ? 'Detaching…' : 'Detach',
                      separator: true,
                      unavailable:
                        detachingUrl === selected.url ? 'Detaching this pull request' : undefined,
                      run: () => void handleDetach(selected),
                    },
                  ]
                : []
            }
            cwd={selectedCrossRepo ? undefined : thread.cwd}
            threadId={thread.id}
            openDocument={openDocument}
          />

          {selected.note && <p className="thread-prs-note">{selected.note}</p>}

          {latestSelectedMention && (
            <div className="prs-mentions-card" aria-label="Mentions in thread">
              <div className="prs-mentions-top">
                <button
                  type="button"
                  className="prs-mentions-jump"
                  disabled={!onJumpToMention}
                  title={
                    latestSelectedMention.snippet
                      ? `Jump to latest mention: ${latestSelectedMention.snippet}`
                      : 'Jump to latest mention in transcript'
                  }
                  onClick={() => onJumpToMention?.(thread.id, latestSelectedMention.itemId)}
                >
                  <span className="prs-mentions-blurb">
                    <JumpIcon />
                    <span className="prs-mentions-blurb-text">
                      {latestSelectedMention.snippet
                        ? `“${plainSnippet(latestSelectedMention.snippet)}”`
                        : 'Jump to mention'}
                    </span>
                  </span>
                  {latestSelectedMention.at && (
                    <span className="prs-mentions-meta">
                      {formatShortAge(latestSelectedMention.at, nowMs)}
                    </span>
                  )}
                </button>
                {olderSelectedMentions.length > 0 && (
                  <button
                    type="button"
                    className="prs-mentions-more"
                    aria-expanded={selectedMentionsExpanded}
                    title={
                      selectedMentionsExpanded
                        ? 'Hide older mentions'
                        : `Show ${olderSelectedMentions.length} older ${olderSelectedMentions.length === 1 ? 'mention' : 'mentions'}`
                    }
                    onClick={() =>
                      setMentionsExpandedByUrl((prev) => ({
                        ...prev,
                        [selected.url]: !prev[selected.url],
                      }))
                    }
                  >
                    <span>
                      {selectedMentionsExpanded ? 'Hide' : `+${olderSelectedMentions.length} more`}
                    </span>
                    <span className="prs-chevron" aria-hidden="true">
                      {selectedMentionsExpanded ? '▾' : '▸'}
                    </span>
                  </button>
                )}
              </div>
              {olderSelectedMentions.length > 0 && selectedMentionsExpanded && (
                <ul className="prs-mentions-list">
                  {olderSelectedMentions.map((mention) => (
                    <li key={mention.itemId} className="prs-mentions-item">
                      <button
                        type="button"
                        className="prs-mentions-item-btn"
                        disabled={!onJumpToMention}
                        title="Jump to this message in chat"
                        onClick={() => onJumpToMention?.(thread.id, mention.itemId)}
                      >
                        <span className="prs-mentions-item-left">
                          <JumpIcon />
                          <span>
                            {mention.snippet
                              ? `“${plainSnippet(mention.snippet)}”`
                              : 'Mentioned in thread'}
                          </span>
                        </span>
                        {mention.at && (
                          <span className="prs-mentions-item-age">
                            {formatShortAge(mention.at, nowMs)}
                          </span>
                        )}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>
      ) : (
        <div className="thread-prs-inspector" aria-hidden="true" />
      )}

      <div ref={browseRef} className="thread-prs-browse">
        <div className="thread-prs-toolbar">
          {counts.all > 0 ? (
            <div
              className="thread-prs-segs"
              role="group"
              aria-label="Filter pull requests by state"
            >
              {(
                [
                  ['all', 'All'],
                  ['open', 'Open'],
                  ['merged', 'Merged'],
                  ['closed', 'Closed'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  className={`thread-prs-seg${filter === id ? ' active' : ''}${counts[id] === 0 ? ' empty' : ''}`}
                  aria-pressed={filter === id}
                  onClick={() => setFilter(id)}
                >
                  {label} <span className="thread-prs-seg-count">{counts[id]}</span>
                </button>
              ))}
            </div>
          ) : (
            <span className="thread-prs-toolbar-status" role="status">
              {hydratingCount > 0
                ? `Checking ${hydratingCount} pull ${hydratingCount === 1 ? 'request' : 'requests'}…`
                : data?.isPersistent && hasMoreAny
                  ? 'No open or recent pull requests'
                  : 'Pull requests'}
            </span>
          )}
          <div className="thread-prs-toolbar-right">
            {counts.all > 0 && hydratingCount > 0 && (
              <span className="thread-prs-checking" aria-live="polite">
                Checking {hydratingCount}…
              </span>
            )}
            <button
              type="button"
              className="thread-prs-refresh"
              aria-label="Refresh pull request statuses"
              title="Refresh pull request statuses"
              disabled={state.refreshing}
              onClick={handleRefresh}
            >
              <RefreshIcon />
            </button>
          </div>
        </div>

        {allVisible.length > 0 ? (
          <div
            ref={listRef}
            className="thread-prs-list"
            role="listbox"
            aria-label="Pull requests in this thread"
            onKeyDown={handleListKeyDown}
          >
            {owned.length > 0 && (
              <div className="thread-prs-group" role="group" aria-label="Owned by this thread">
                {/* The filter above already counts one whole group; a heading tells two apart. */}
                {(mentioned.length > 0 || (hasMoreOwned && filter === 'all')) && (
                  <h3 className="thread-prs-group-head">
                    <span>Owned by this thread</span>
                    <span className="thread-prs-group-count">
                      {hasMoreOwned && filter === 'all'
                        ? `${owned.length} recent of ${totalOwned}`
                        : owned.length}
                    </span>
                  </h3>
                )}
                {owned.map(renderRow)}
              </div>
            )}

            {mentioned.length > 0 && (
              <div className="thread-prs-group" role="group" aria-label="Mentioned recently">
                {(owned.length > 0 || (data?.hasMore && filter === 'all')) && (
                  <h3 className="thread-prs-group-head">
                    <span>Mentioned recently</span>
                    <span className="thread-prs-group-count">
                      {data?.hasMore && filter === 'all'
                        ? `${mentioned.length} of ${data.totalMentioned}`
                        : mentioned.length}
                    </span>
                  </h3>
                )}
                {mentioned.map(renderRow)}
              </div>
            )}
          </div>
        ) : !data ? (
          <p className="muted" role="status">
            {state.failed
              ? 'Pull requests for this thread could not be loaded.'
              : 'Loading pull requests…'}
          </p>
        ) : unavailable.length === 0 && !linked ? (
          <p className="muted" role="status">
            {filter === 'all'
              ? hasMoreAny
                ? data?.isPersistent
                  ? 'No open or recent pull requests.'
                  : 'Older mentions are available below.'
                : 'No pull requests in this thread.'
              : `No ${filter} pull requests in this thread.`}
          </p>
        ) : null}

        {data?.hasMore && state.limit < MAX_PR_LIMIT && (
          <button
            type="button"
            className="thread-prs-more"
            onClick={() =>
              refreshThreadPrs(thread.id, {
                limit: Math.min(MAX_PR_LIMIT, state.limit + PR_LIMIT_STEP),
                hydrate: false,
                listed: listedRepos,
              })
            }
          >
            Show {Math.min(PR_LIMIT_STEP, Math.max(1, data.totalMentioned - data.mentioned.length))}{' '}
            older…
          </button>
        )}

        {hasMoreOwned && (
          <button
            type="button"
            className="thread-prs-more"
            onClick={() =>
              refreshThreadPrs(thread.id, {
                showAllOwned: true,
                hydrate: false,
                listed: listedRepos,
              })
            }
          >
            Show all {totalOwned} owned PRs…
          </button>
        )}

        {unavailable.length > 0 && (
          <div className="thread-prs-unavailable">
            <div className="thread-prs-unavailable-bar">
              <button
                type="button"
                className="thread-prs-unavailable-toggle"
                aria-expanded={showUnavailable}
                onClick={() => setShowUnavailable((open) => !open)}
              >
                <span aria-hidden="true">{showUnavailable ? '▾' : '▸'}</span>
                <span>{unavailable.length} unavailable right now</span>
              </button>
              {canHydrate && (
                <button
                  type="button"
                  className="thread-prs-unavailable-retry"
                  onClick={() =>
                    void hydrateThreadPrUrls(
                      thread.id,
                      unavailable.map((e) => e.url),
                      true,
                    )
                  }
                >
                  Retry
                </button>
              )}
            </div>
            {showUnavailable && (
              <ul className="thread-prs-unavailable-list">
                {unavailable.map((entry) => {
                  const entrySlug = `${entry.owner}/${entry.repo}`.toLowerCase();
                  const crossRepo = Boolean(entrySlug && entrySlug !== workspaceSlug);
                  const latestMention = entry.mentions[0];
                  const mentionedAgo = formatShortAge(entry.lastMentionedAt, nowMs);
                  return (
                    <li key={entry.url} className="thread-prs-unavailable-row">
                      <span className="thread-prs-unavailable-ref">
                        {crossRepo
                          ? `${entry.owner}/${entry.repo}#${entry.number}`
                          : `#${entry.number}`}
                      </span>
                      {mentionedAgo && (
                        <span className="thread-prs-unavailable-age">{mentionedAgo}</span>
                      )}
                      <span className="thread-prs-unavailable-acts">
                        {latestMention && onJumpToMention && (
                          <button
                            type="button"
                            className="thread-prs-mini"
                            aria-label={`Jump to mention of PR #${entry.number}`}
                            title="Jump to mention in transcript"
                            onClick={() => onJumpToMention(thread.id, latestMention.itemId)}
                          >
                            <JumpIcon />
                          </button>
                        )}
                        {isSafeHttpUrl(entry.url) && (
                          <button
                            type="button"
                            className="thread-prs-mini"
                            aria-label={`Open PR #${entry.number} on GitHub`}
                            title="Open on GitHub in your browser"
                            onClick={() => openOnGitHub(entry.url)}
                          >
                            <ExternalIcon />
                          </button>
                        )}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
