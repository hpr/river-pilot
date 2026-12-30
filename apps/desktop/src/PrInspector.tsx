import { useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { ActionMenu, belowEnd, type MenuAction, type MenuPlace } from './ActionMenu';
import { copyText } from './clipboard';
import { shouldIgnoreLinkClick } from './linkActions';
import {
  formatShortAge,
  isSafeHttpUrl,
  type MentionedPullRequest,
  type PrVisualState,
} from './mentionedPrs';
import { PrDescription } from './PrDescription';
import { hasPrDiffstat, PrDiffstat } from './PrDiffstat';
import { hasPrFetchError } from './prMergeTokens';
import { CopyValue } from './ThreadHeader';
import { showToast } from './Toast';
import './thread-prs.css';

export function PrStateGlyph({ state }: { state: PrVisualState }) {
  return (
    <span className={`thread-prs-ico ${state}`} aria-hidden="true">
      {state === 'merged' ? (
        <svg
          viewBox="0 0 16 16"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="4.5" cy="3.5" r="1.75" />
          <circle cx="4.5" cy="12.5" r="1.75" />
          <circle cx="11.5" cy="11.5" r="1.75" />
          <path d="M4.5 5.25v5.5M4.5 5.5c0 3 2.5 5 5.25 5.8" />
        </svg>
      ) : state === 'closed' ? (
        <svg
          viewBox="0 0 16 16"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="4.5" cy="3.5" r="1.75" />
          <circle cx="4.5" cy="12.5" r="1.75" />
          <circle cx="11.5" cy="12.5" r="1.75" />
          <path d="M4.5 5.25v5.5M11.5 7.5v3.25M9.5 2.5l4 4M13.5 2.5l-4 4" />
        </svg>
      ) : state === 'draft' ? (
        <svg
          viewBox="0 0 16 16"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="4.5" cy="3.5" r="1.75" />
          <circle cx="4.5" cy="12.5" r="1.75" />
          <circle cx="11.5" cy="12.5" r="1.75" />
          <path d="M4.5 5.25v5.5M11.5 3.5v.01M11.5 6.5v.01M11.5 9v.01" />
        </svg>
      ) : (
        <svg
          viewBox="0 0 16 16"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="4.5" cy="3.5" r="1.75" />
          <circle cx="4.5" cy="12.5" r="1.75" />
          <circle cx="11.5" cy="12.5" r="1.75" />
          <path d="M4.5 5.25v5.5M11.5 10.75V6a2 2 0 0 0-2-2H8M9.5 2.5 8 4l1.5 1.5" />
        </svg>
      )}
    </span>
  );
}

export function ExternalIcon() {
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
      <path d="M6.5 3.5H3.75A1.25 1.25 0 0 0 2.5 4.75v7.5A1.25 1.25 0 0 0 3.75 13.5h7.5a1.25 1.25 0 0 0 1.25-1.25V9.5M9.5 2.5h4v4M13.25 2.75 7.5 8.5" />
    </svg>
  );
}

function MoreIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true">
      <circle cx="3" cy="8" r="1.3" />
      <circle cx="8" cy="8" r="1.3" />
      <circle cx="13" cy="8" r="1.3" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 8.5 6.5 11.5 12.5 4.5" />
    </svg>
  );
}

function ClockIcon() {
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
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5v3.2l2 1.3" />
    </svg>
  );
}

function AlertIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5.2v3.3M8 11.2h.01" />
    </svg>
  );
}

function BranchIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="11"
      height="11"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="4.5" cy="3.5" r="1.5" />
      <circle cx="4.5" cy="12.5" r="1.5" />
      <circle cx="11.5" cy="5.5" r="1.5" />
      <path d="M4.5 5v6M11.5 7v1a2.5 2.5 0 0 1-2.5 2.5H4.5" />
    </svg>
  );
}

function inspectorStatusPill(
  pr: MentionedPullRequest | undefined,
  unavailable: boolean,
  nowMs: number,
): { tone: string; label: string } {
  if (!pr) {
    return unavailable
      ? { tone: 'unknown', label: 'Unavailable' }
      : { tone: 'unknown', label: 'Checking…' };
  }
  if (pr.state === 'MERGED') {
    const ago = formatShortAge(pr.mergedAt ?? undefined, nowMs);
    return { tone: 'merged', label: ago ? `Merged ${ago}` : 'Merged' };
  }
  if (pr.state === 'CLOSED') {
    const ago = formatShortAge(pr.closedAt ?? undefined, nowMs);
    return { tone: 'closed', label: ago ? `Closed ${ago}` : 'Closed' };
  }
  if (pr.mergeQueue?.state === 'queued') {
    return {
      tone: 'queued',
      label: pr.mergeQueue.position
        ? `In merge queue · #${pr.mergeQueue.position}`
        : 'In merge queue',
    };
  }
  if (pr.isDraft) return { tone: 'draft', label: 'Draft' };
  // What stands in the way comes before what passed.
  const blocker = mergeBlocker(pr);
  const isHardBlocker =
    blocker &&
    !hasPrFetchError(pr) &&
    blocker.label !== 'Status unavailable' &&
    blocker.label !== 'Required checks unknown';
  if (isHardBlocker && blocker.kind === 'conflict') {
    return {
      tone: 'failed',
      label: blocker.label === 'Conflicts' ? 'Blocked by conflicts' : blocker.label,
    };
  }
  if (isHardBlocker && blocker.kind === 'behind') {
    return { tone: 'pending', label: 'Behind base' };
  }
  if (pr.readyToMerge) return { tone: 'passed', label: 'Ready to merge' };
  if (pr.checks === 'failed') {
    const count = pr.checkDetails?.filter((c) => c.state === 'failed').length ?? 0;
    return {
      tone: 'failed',
      label:
        count === 1 ? '1 check failed' : count > 1 ? `${count} checks failed` : 'Checks failed',
    };
  }
  if (pr.checks === 'pending') {
    const count = pr.checkDetails?.filter((c) => c.state === 'pending').length ?? 0;
    return {
      tone: 'pending',
      label:
        count === 1 ? '1 check running' : count > 1 ? `${count} checks running` : 'Checks running',
    };
  }
  if (pr.checks === 'passed') return { tone: 'passed', label: 'Checks passed' };
  if (pr.checks === 'cancelled') return { tone: 'unknown', label: 'Checks cancelled' };
  if (pr.checks === 'unknown') return { tone: 'unknown', label: 'Required checks unknown' };
  return { tone: 'unknown', label: 'Open' };
}

function reviewSummary(pr: MentionedPullRequest): {
  tone: 'passed' | 'pending' | 'failed' | 'muted';
  kind: 'check' | 'clock' | 'alert';
  text: string;
} {
  const unresolved = pr.unresolvedReviews ?? 0;
  const unresolvedSuffix = unresolved > 0 ? ` · ${unresolved} unresolved` : '';
  if (pr.reviewDecision === 'CHANGES_REQUESTED') {
    return { tone: 'failed', kind: 'alert', text: `Changes requested${unresolvedSuffix}` };
  }
  if (unresolved > 0) {
    if (pr.reviewDecision === 'APPROVED') {
      return { tone: 'pending', kind: 'alert', text: `Approved${unresolvedSuffix}` };
    }
    if (pr.reviewDecision === 'REVIEW_REQUIRED') {
      return { tone: 'pending', kind: 'alert', text: `Review required${unresolvedSuffix}` };
    }
    return {
      tone: 'pending',
      kind: 'alert',
      text: `${unresolved} unresolved ${unresolved === 1 ? 'review' : 'reviews'}`,
    };
  }
  if (pr.reviewDecision === 'APPROVED') {
    return { tone: 'passed', kind: 'check', text: 'Approved' };
  }
  if (pr.reviewDecision === 'REVIEW_REQUIRED') {
    return { tone: 'pending', kind: 'clock', text: 'Review required' };
  }
  return {
    tone: 'muted',
    kind: 'clock',
    text: pr.isDraft ? 'Draft · no review yet' : 'No review required',
  };
}

export function mergeBlocker(
  pr: MentionedPullRequest,
): { kind: 'conflict' | 'behind'; label: string; title?: string } | null {
  if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') {
    return { kind: 'conflict', label: 'Conflicts' };
  }
  if (pr.mergeStateStatus === 'BEHIND') {
    return { kind: 'behind', label: 'Behind base' };
  }
  if (pr.mergeQueue?.state === 'ejected') {
    return {
      kind: 'conflict',
      label: 'Removed from queue',
      title: pr.mergeQueue.reason ? pr.mergeQueue.reason.replaceAll('_', ' ') : undefined,
    };
  }
  if (hasPrFetchError(pr)) {
    return { kind: 'conflict', label: 'Status unavailable', title: pr.error! };
  }
  if (pr.requiredChecksError) {
    return {
      kind: 'conflict',
      label: 'Required checks unknown',
      title: pr.requiredChecksError,
    };
  }
  return null;
}

function checkStats(pr: MentionedPullRequest) {
  const list = pr.checkDetails ?? [];
  const failed = list.filter((c) => c.state === 'failed');
  const pending = list.filter((c) => c.state === 'pending');
  const passed = list.filter((c) => c.state === 'passed');
  const cancelled = list.filter((c) => c.state === 'cancelled');
  const skipped = list.filter((c) => c.state === 'skipped');
  const active = [...failed, ...pending];
  const rest = list.filter((c) => c.state !== 'failed' && c.state !== 'pending');
  const ordered = [...active, ...rest];
  const restCount = rest.length;
  let summaryText: string;
  let tone: 'passed' | 'pending' | 'failed' | 'muted';
  const requiredUnknown = Boolean(pr.requiredChecksError || pr.checks === 'unknown');
  if (list.length > 0) {
    if (
      passed.length > 0 &&
      failed.length === 0 &&
      pending.length === 0 &&
      cancelled.length === 0 &&
      skipped.length === 0
    ) {
      if (requiredUnknown) {
        summaryText = `${passed.length === 1 ? '1 check passed' : `${passed.length} checks passed`} · Required checks unknown`;
        tone = 'muted';
      } else {
        summaryText = passed.length === 1 ? '1 check passed' : `All ${passed.length} checks passed`;
        tone = 'passed';
      }
    } else if (
      pr.checks === 'passed' &&
      !requiredUnknown &&
      active.length &&
      active.every((c) => c.required === false)
    ) {
      // GitHub counts the required checks passed; what failed or still runs gates nothing.
      const advisory: string[] = [];
      if (failed.length) advisory.push(`${failed.length} advisory failed`);
      if (pending.length) advisory.push(`${pending.length} advisory running`);
      summaryText = ['Required checks passed', ...advisory].join(' · ');
      tone = 'passed';
    } else {
      const parts: string[] = [];
      if (failed.length) parts.push(`${failed.length} failed`);
      if (pending.length) parts.push(`${pending.length} running`);
      if (cancelled.length) parts.push(`${cancelled.length} cancelled`);
      if (passed.length) parts.push(`${passed.length} passed`);
      if (skipped.length) parts.push(`${skipped.length} skipped`);
      if (requiredUnknown) parts.push('Required checks unknown');
      summaryText = parts.join(' · ') || 'No checks reported';
      tone = failed.length
        ? 'failed'
        : pending.length
          ? 'pending'
          : cancelled.length || requiredUnknown
            ? 'muted'
            : passed.length
              ? 'passed'
              : 'muted';
    }
  } else if (pr.checks === 'passed' && !requiredUnknown) {
    summaryText = 'All required checks passed';
    tone = 'passed';
  } else if (pr.checks === 'failed') {
    summaryText = 'Checks failed';
    tone = 'failed';
  } else if (pr.checks === 'pending') {
    summaryText = 'Checks running';
    tone = 'pending';
  } else if (pr.checks === 'cancelled') {
    summaryText = 'Checks cancelled';
    tone = 'muted';
  } else if (requiredUnknown) {
    summaryText = 'Required checks unknown';
    tone = 'muted';
  } else {
    summaryText = 'No checks reported';
    tone = 'muted';
  }
  return {
    list,
    ordered,
    failed,
    pending,
    passed,
    cancelled,
    skipped,
    active,
    restCount,
    summaryText,
    tone,
  };
}

/**
 * One pull request in full: its state, title, branch, actions, review and
 * checks, and description. A thread's PR tab and the Pull requests page both
 * draw it, so a PR reads the same wherever it is opened.
 */
export function PrInspector({
  url,
  label,
  state,
  pr,
  unavailable,
  nowMs,
  checkedAt,
  meta,
  actions,
  open,
  openOnGitHub,
  fail,
  cwd,
  threadId,
  openDocument,
}: {
  url: string;
  /** The number as the title shows it: `#12`, or `owner/repo#12` from another repository. */
  label: string;
  state: PrVisualState;
  /** Absent until the PR's status has been read. */
  pr?: MentionedPullRequest;
  /** The status cannot be read now, as opposed to still being read. */
  unavailable: boolean;
  nowMs: number;
  checkedAt?: string;
  /** Whose PR it is, beside when it was checked. */
  meta?: ReactNode;
  /** What the … menu offers after Copy link. */
  actions: MenuAction[];
  /** Opens the title's link where the caller opens links. */
  open(url: string, event?: MouseEvent | KeyboardEvent): void;
  /** Opens the PR, or one of its checks, in the user's own browser. */
  openOnGitHub(url: string): void;
  fail(error: unknown): void;
  cwd?: string;
  threadId?: string;
  openDocument?(path: string): void;
}) {
  const more = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<MenuPlace>();
  const [expandedByUrl, setExpandedByUrl] = useState<Record<string, boolean>>({});
  const checksExpanded = Boolean(expandedByUrl[url]);
  const showChecks = Boolean(pr && (pr.state === 'OPEN' || (pr.checkDetails ?? []).length > 0));
  const statusPill = inspectorStatusPill(pr, unavailable, nowMs);
  const review = pr ? reviewSummary(pr) : undefined;
  const blocker = pr ? mergeBlocker(pr) : null;
  const stats = pr ? checkStats(pr) : undefined;
  return (
    <>
      <div className="thread-prs-insp-head">
        <PrStateGlyph state={state} />
        <h2 className="thread-prs-insp-title">
          {isSafeHttpUrl(url) ? (
            <a
              className="prs-header-link"
              href={url}
              draggable={false}
              rel="noopener noreferrer"
              onClick={(event) => {
                event.preventDefault();
                if (shouldIgnoreLinkClick(event.nativeEvent)) return;
                open(url, event);
              }}
            >
              <span className="thread-prs-insp-num">{label}</span>
              {pr?.title || 'Pull request'}
            </a>
          ) : (
            <>
              <span className="thread-prs-insp-num">{label}</span>
              {pr?.title || 'Pull request'}
            </>
          )}
        </h2>
        <div className="thread-prs-actions">
          {isSafeHttpUrl(url) && (
            <button
              type="button"
              className="thread-prs-btn primary"
              title="Open on GitHub in your browser"
              onClick={() => openOnGitHub(url)}
            >
              GitHub <ExternalIcon />
            </button>
          )}
          <button
            ref={more}
            type="button"
            className="thread-prs-more-actions"
            aria-label="More actions"
            aria-haspopup="menu"
            aria-expanded={menu !== undefined}
            title="More actions"
            onClick={({ currentTarget }) => setMenu(menu ? undefined : belowEnd(currentTarget))}
          >
            <MoreIcon />
          </button>
          {menu && (
            <ActionMenu
              at={menu}
              label="Pull request actions"
              actions={[
                {
                  label: 'Copy link',
                  run: () =>
                    void copyText(url)
                      .then(() => showToast('Copied PR URL', more.current))
                      .catch(fail),
                },
                ...actions,
              ]}
              close={() => setMenu(undefined)}
              toggle={more}
            />
          )}
        </div>
      </div>

      <div className="thread-prs-status-line">
        <span
          className={`thread-prs-status-pill ${statusPill.tone}`}
          title={checkedAt ? `Checked ${formatShortAge(checkedAt, nowMs)}` : undefined}
        >
          {statusPill.label}
        </span>
        {meta && <span className="thread-prs-eyebrow-meta">{meta}</span>}
      </div>

      {(pr?.headRefName || hasPrDiffstat(pr)) && (
        <div className="thread-prs-branch-line">
          {pr?.headRefName && (
            <span className="thread-prs-branch-ref">
              <BranchIcon />
              <CopyValue label="PR branch" value={pr.headRefName} fail={fail} />
              {pr.baseRefName && <span>→ {pr.baseRefName}</span>}
            </span>
          )}
          {pr && (
            <PrDiffstat
              additions={pr.additions}
              deletions={pr.deletions}
              changedFiles={pr.changedFiles}
              showFiles
              className="thread-prs-insp-diffstat"
            />
          )}
        </div>
      )}

      {!pr && (
        <p className="thread-prs-note" role="status">
          {unavailable ? 'Its status is unavailable right now.' : 'Checking status…'}
        </p>
      )}

      {pr && (pr.state === 'OPEN' || showChecks) && stats && (
        <div className="prs-gate-card" aria-label="Review and checks">
          {pr.state === 'OPEN' && review && (
            <div className="prs-gate-row">
              <span className={`prs-gate-left prs-tone-${review.tone}`}>
                {review.kind === 'check' ? (
                  <CheckIcon />
                ) : review.kind === 'alert' ? (
                  <AlertIcon />
                ) : (
                  <ClockIcon />
                )}
                <span>{review.text}</span>
              </span>
              {blocker && (
                <span className="prs-gate-right">
                  <span className={`prs-blocker-tag ${blocker.kind}`} title={blocker.title}>
                    {blocker.label}
                  </span>
                </span>
              )}
            </div>
          )}

          {showChecks &&
            (() => {
              const hasNamedChecks = stats.list.length > 0;
              const allGreen = hasNamedChecks && stats.active.length === 0;
              const canToggle = hasNamedChecks && (allGreen || stats.restCount > 0);
              const visibleChecks = checksExpanded
                ? stats.ordered.slice(0, 8)
                : allGreen
                  ? []
                  : stats.active.slice(0, 8);
              const toggleLabel = !canToggle
                ? ''
                : checksExpanded
                  ? 'Hide'
                  : allGreen
                    ? 'Details'
                    : stats.passed.length === stats.restCount
                      ? `+${stats.passed.length} passed`
                      : `+${stats.restCount} more`;

              return (
                <div className="prs-gate-checks-section">
                  {canToggle ? (
                    <button
                      type="button"
                      className="prs-gate-row-btn"
                      aria-expanded={checksExpanded}
                      onClick={() => setExpandedByUrl((prev) => ({ ...prev, [url]: !prev[url] }))}
                    >
                      <span className="prs-gate-left">
                        <span className={`prs-check-dot ${stats.tone}`} aria-hidden="true" />
                        <span className={`prs-tone-${stats.tone}`}>{stats.summaryText}</span>
                      </span>
                      <span className="prs-gate-right">
                        <span>{toggleLabel}</span>
                        <span className="prs-chevron" aria-hidden="true">
                          {checksExpanded ? '▾' : '▸'}
                        </span>
                      </span>
                    </button>
                  ) : (
                    <div className="prs-gate-row">
                      <span className="prs-gate-left">
                        <span className={`prs-check-dot ${stats.tone}`} aria-hidden="true" />
                        <span className={`prs-tone-${stats.tone}`}>{stats.summaryText}</span>
                      </span>
                    </div>
                  )}

                  {visibleChecks.length > 0 && (
                    <ul className="prs-checks-sublist" aria-label="Checks">
                      {visibleChecks.map((check, i) => (
                        <li key={`${check.name}:${i}`} className="prs-check-item">
                          <span className="prs-check-item-name">
                            <span className={`prs-check-dot ${check.state}`} aria-hidden="true" />
                            {isSafeHttpUrl(check.link) ? (
                              <a
                                href={check.link}
                                className="prs-check-link"
                                rel="noopener noreferrer"
                                onClick={(event) => {
                                  event.preventDefault();
                                  openOnGitHub(check.link);
                                }}
                              >
                                {check.name}
                              </a>
                            ) : (
                              <span>{check.name}</span>
                            )}
                          </span>
                          <span className={`prs-check-state ${check.state}`}>
                            {check.state === 'pending' ? 'running' : check.state}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              );
            })()}
        </div>
      )}

      {pr && (
        <PrDescription
          key={url}
          body={pr.body}
          cwd={cwd}
          threadId={threadId}
          openDocument={openDocument}
        />
      )}
    </>
  );
}
