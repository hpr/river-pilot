import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { launchCommitted, useLaunchCommitted } from './compose';
import { DailyGutter } from './DailyGutter';
import {
  Actions,
  ChatMarkdown,
  DaemonCapabilities,
  externalFiles,
  Files,
  FileThread,
  OwnerSilent,
  RunningCalls,
  ShowTranscriptItem,
  ThreadTitles,
  ToolFiles,
  useDelayedFlag,
} from './hooks';
import {
  ThreadRepositories,
  UNKNOWN_PRS,
  knownPrs,
  useListedRepositories,
  type ReferenceRepositories,
} from './githubRepositories';
import { attachedPrs } from './threadReferences';
import { RunningWork } from './RunningWork';
import { ThreadStarters } from './ThreadStarters';
import { HostedWaits, ThreadWaits } from './ThreadWaits';
import { type SlotStatus, SilentLine, StatusLine, StatusSlot, slotStatus } from './StatusSlot';
import { closeWithMotion, useOpenMotion } from './heightMotion';
import { Markdown } from './Markdown';
import { LiveTasks } from './threadSpinner';
import { withoutCitationMarkers } from './citationMarkers';
import { declaredNeedId, latestHumanItem } from './needNavigation';
import { MessageMeta } from './MessageMeta';
import { AfterTurnRow } from './AfterTurnRow';
import { ChatTextDirection, ChatTypography, chatDir } from './chatTypography';
import { ContentContextMenu, type ContentContextMenuHandle } from './ContentContextMenu';
import { PeerExchange, PeerMessage, PeerSender } from './PeerMessage';
import { copyRichSelection } from './richCopy';
import { QuoteSelection } from './QuoteSelection';
import { usePlanReference } from './planStore';
import { briefIdFromPagePath } from './pageBridge';
import { rememberable } from './Memory';
import { RememberDialog } from './RememberDialog';
import {
  createPeerGrouper,
  externalSenderName,
  groupPeers,
  latestPeerReplyId,
  peerExchange,
  type PeerRow,
} from './peerRows';
import { openInReader, readerTitle } from './readerStore';
import { formatGap, useOwnerSupports, useSelfHost } from './HostChip';
import { fileHost, hostOf, hostOffline, useHostDirectory, useOwnerSilence } from './hosts';
import type { FileDropTarget } from './fileDrop';
import type { ThreadDropRecipient } from './sidebarFileDrop';
import {
  acknowledge,
  acknowledgeListed,
  followTranscripts,
  pendingSends,
  retrySubmission,
  sentTime,
  dismissSubmission,
  settleHeld,
  dismissAnswer,
  heldAnswer,
  settleAnswer,
  useAnswerState,
  useHeldAnswers,
  useRefusedAnswers,
  useSubmitting,
  useOutbox,
  type PendingSend,
} from './outbox';
import { hasTaskList } from './taskLists';
import { DeliveryMark, readMessages, type Receipt, sendReceipt } from './DeliveryMark';
import { copyText } from './clipboard';
import { APPROVE_FOR_THREAD, ApprovalPanel, ThreadGrants } from './Approval';
import { QuestionCard } from './QuestionCard';
import { DecisionDock } from './DecisionDock';
import { WarpDirectory, openDecisions } from './dockDecisions';
import { ChatFind } from './ChatFind';
import { FIND_REVEAL } from './findInChat';
import { ChatScrollbar } from './ChatScrollbar';
import { RetryStatus } from './RetryStatus';
import { canRetry, RESUME_OUTAGE, RetryTurn } from './RetryTurn';
import { CreatedPlan } from './CreatedPlan';
import { CREATED_DOCUMENTS } from './transcriptView';
import { ThreadHeader } from './ThreadHeader';
import { ThreadNotice } from './ThreadNotice';
import { ThreadAlertBanner } from './ThreadAlertBanner';
import {
  lastVisibleTranscriptItemId,
  openThreadAlerts,
  shouldShowAlertBanner,
} from './threadAlerts';
import { InlineRecovery, type RecoverySource } from './ProviderWallet';
import { act, type ThreadPatch } from './api';
import { ProviderSetup, setupError } from './SetupPrompt';
import { createWorkGrouper, groupWork, threadTotals, workDone, WorkContent } from './WorkBlock';
import { TurnImages } from './TurnImages';
import { useDevServerOpener } from './devServer';
import { localTimestamp } from './Timestamp';
import {
  createUpdateCollapser,
  CutText,
  fromTurns,
  needsCopy,
  populateCollapsedSpans,
  settleCalls,
  turnConclusions,
  turnItems,
  type CollapsedSpan,
  type TranscriptEntry,
  type TurnEntry,
} from './transcriptView';
import { formatDuration, toolHeading, useNow } from './Trace';
import { ActionLine, type LinePart } from './ActionLine';
import { ActivityTiming } from './ActivityTiming';
import { useOwnerStats } from './ContextUsage';
import { DecisionBriefs, Recommendation, recommendedOptions } from './hooks';
import { DecisionBrief } from './DecisionBrief';
import { useReportOverComposer } from './reportPlacement';
import { PlanStrip } from './PlanStrip';
import { transcriptMotion } from './transcriptMotion';
import {
  captureTranscriptAnchor,
  readTranscriptAnchor,
  revealTranscriptItem,
  showTranscriptItem,
  showTranscriptItemIn,
  transcriptAnchorPosition,
  transcriptItemElement,
} from './transcriptAnchor';
import { answerLinks, type AnswerLink } from './answers';
import { useTranscript } from './useTranscript';
import { TRANSCRIPT_ROWS, useTurns, useTurnsPinned } from './useTurns';
import { useRows } from './rows';
import {
  followTurnsTrim,
  isCopyingFork,
  mergeItems,
  overRows,
  type TranscriptCache,
} from './transcripts';
import { MessageAttachments } from './MessageAttachments';
import { PlanTasks } from './PlanTasks';
import {
  answeredQuestions,
  answerNote,
  interruptedSince,
  messageOf,
  noteLine,
  planBuildMessage,
  questionCopyText,
  questionReplies,
  pageReplySource,
  userMessageText,
} from './userMessage';
import { flushDrafts, rememberScroll, useComposerDraft } from './composerDrafts';
import { ThreadComposer, type ThreadComposerHandle } from './ThreadComposer';
import {
  OPEN_MACHINE_FILE,
  OPEN_WORKSPACE_DOCUMENT,
  workspacePath,
  type WorkspaceDocumentRequest,
} from './workspace';
import type {
  Config,
  HostedRequestWait,
  Item,
  NeedsHuman,
  QueuedMessage,
  OutstandingRequest,
  Thread,
  ThreadDetails,
} from './types';

/** Maximum items loaded automatically when restoring a passive saved scroll anchor. */
const MAX_AUTO_LOAD_ITEMS = 500;

const noItems: Item[] = [];

export { flushDrafts } from './composerDrafts';
export { slashMentions } from './ThreadComposer';

type ThreadProps = {
  thread: Thread;
  save(patch: ThreadPatch): Promise<Thread>;
  fail(error: unknown): void;
  fork?(threadId: string, item: string): Promise<void>;
};

const none: ReadonlySet<string> = new Set();
const waitsForTurn = (message: PendingSend) =>
  message.delivery === 'queue' && message.state !== 'failed';

/**
 * `value`, or the copy already returned while its contents are the same, so
 * the memoized transcript skips renders that change nothing.
 */
function useSame<T>(value: T): T {
  const [kept, keep] = useState(value);
  if (kept === value || JSON.stringify(kept) === JSON.stringify(value)) return kept;
  keep(value);
  return value;
}

type ThreadChatProps = ThreadProps & {
  /** A transcript item to open at and highlight, from a search match or Needs you. */
  reveal?: string;
  revealNeed?: string;
  revealLatest?: boolean;
  /** Where to open the chat instead of where it was last read; null at its latest. */
  openAt?: Thread['scrollAnchor'];
  repoUrl?: string;
  outstandingRequests?: OutstandingRequest[];
  hostedRequests?: HostedRequestWait[];
  /** Threads waiting on the user's answer, for the Waiting-on strip. */
  blockedThreads?: ReadonlySet<string>;
  /** Includes Needs You cards which do not put the thread in Waiting. */
  hasOpenNeed?: boolean;
  /** Registers this thread's handlers for files dropped on the conversation; returns their removal. */
  fileDrop?: (target: FileDropTarget) => () => void;
  /** Registers this thread's composer for files dropped onto its sidebar row; returns its removal. */
  threadDrop?: (threadId: string, recipient: ThreadDropRecipient) => () => void;
  details?: ThreadDetails;
  detailsError: string;
  transcripts: TranscriptCache;
  controlItems: Item[];
  queued: QueuedMessage[];
  config: Config;
  /** Opens the model menu, on `select` if given. */
  openPalette(select?: string, anchor?: DOMRect): void;
  /** A kill of this thread is on its way and the host has not reported the thread stopped. */
  stopping?: boolean;
  /**
   * Whether this chat holds the selection. Only that chat takes keyboard
   * focus on its own; the other pane of a split view leaves it where it is.
   */
  focused?: boolean;
  autoFocus?: boolean;
  /** Drops a thread whose host refused to create it; its unsent text stays on the Status board. */
  discard?(threadId: string): void;
  /** Discards a failed provisional thread and opens New Thread to pick a folder on its host. */
  chooseFolder?(thread: Thread): void;
  /** True only in dev builds; gates optional inline Tab debug pill. */
  devDebug?: boolean;
  openNextMessageDebug?(): void;
};

// Keep a thin memo shell around the inner function component so internal
// hooks/subscriptions stay on a regular FunctionComponent fiber in React 19.
export const ThreadChat = memo(function ThreadChat(props: ThreadChatProps) {
  return <ThreadChatInner {...props} />;
});

function ThreadChatInner({
  thread,
  details,
  detailsError,
  transcripts,
  controlItems,
  queued,
  save,
  fail,
  fork,
  config,
  openPalette,
  outstandingRequests = [],
  hostedRequests = [],
  blockedThreads = none,
  hasOpenNeed = false,
  fileDrop,
  threadDrop,
  reveal: requestedReveal,
  revealNeed,
  revealLatest = false,
  openAt,
  repoUrl,
  stopping = false,
  focused = true,
  autoFocus = true,
  discard,
  chooseFolder,
  devDebug = false,
  openNextMessageDebug,
}: ThreadChatProps) {
  // A thread its host has not confirmed is asked nothing of its host: its
  // transcript is loaded and empty from the start (`transcripts.created`).
  const provisional = !!thread.provisional;
  // A thread this window's daemon owns, when it reads rows whole, is shown
  // from its `turns` rows: the newest are read by bytes until they fill the
  // pane, and a span of work reads its items when it opens.
  const selfHost = useSelfHost();
  const copyingFork = isCopyingFork(thread);
  const rowsMode =
    useContext(DaemonCapabilities).includes(TRANSCRIPT_ROWS) &&
    !provisional &&
    !copyingFork &&
    (!thread.host || thread.host === selfHost);
  const beforePageCommit = useRef<(() => void) | undefined>(undefined);
  const history = useTranscript(transcripts, thread.id, controlItems, rowsMode, () =>
    beforePageCommit.current?.(),
  );
  const rowView = useTurns(thread.id, rowsMode, true);
  // A new function after a reread empties the rows' items, so an open span
  // whose read it voided reads again.
  const epoch = history.epoch;
  const loadSpan = useCallback(
    (from: number, through?: number) => {
      if (rowsMode && epoch !== undefined) transcripts.span(thread.id, from, through).catch(fail);
    },
    [rowsMode, transcripts, thread.id, fail, epoch],
  );
  useLayoutEffect(() => followTranscripts(transcripts), [transcripts]);
  // Subscribe before `useTurns` mounts (layout) and stay subscribed past its unmount cleanup (passive).
  useLayoutEffect(() => followTurnsTrim(transcripts), [transcripts]);
  useEffect(() => followTurnsTrim(transcripts), [transcripts]);
  // A message in the transcript is one the host has taken: it records the
  // message's item as it takes the message off its queue. So the transcript's
  // copy is the one shown, never a queue row the window still holds, which
  // for a linked host's thread arrives a frame or more after the item, and
  // after the reply to it: drawn from that row, the message would sit below
  // its reply, then move above it.
  const rowEntries = useMemo(
    () => rowView.entries && overRows(turnItems(thread.id, rowView.entries), rowView.related),
    [thread.id, rowView.entries, rowView.related],
  );
  const rowItems = useMemo(
    () => rowEntries && overRows(rowEntries, history.items),
    [rowEntries, history.items],
  );
  // Nothing shows until the rows do: items the cache holds already, as from
  // a prefetch, would paint unplaced a frame before them.
  const items = rowsMode ? (rowItems ?? noItems) : history.items;
  /** The ids of the entries the rows show, work spans among them, which a saved position may name. */
  const rowIds = useMemo(
    () => new Set(rowView.entries?.map((entry) => entry.id)),
    [rowView.entries],
  );
  // An entry its row may hold cut, or one still running, whose row holds no
  // text, with no whole copy held, is read whole.
  const cutIds = useMemo(() => {
    const held = new Set(history.items.map((item) => item.id));
    return rowView.entries
      ?.filter((entry) => !held.has(entry.id) && needsCopy(entry))
      .map((entry) => entry.id)
      .join(' ');
  }, [rowView.entries, history.items]);
  useEffect(() => {
    const ids = cutIds?.split(' ').filter(Boolean) ?? [];
    if (!ids.length) return;
    void transcripts.items(thread.id, ids, (id, error) => {
      console.debug('Could not read a transcript entry whole', id, error);
    });
  }, [transcripts, thread.id, cutIds, epoch]);
  // An answer the host took and the thread has not read yet shows with its
  // question, which may lie in rows not read: each such question is read alone.
  const answered = useRows((rows) => {
    if (!rowsMode) return '';
    const ids: string[] = [];
    for (const message of rows.queued.values())
      if (message.threadId === thread.id && message.answerTo) ids.push(message.answerTo);
    return ids.join(' ');
  });
  const unheldQuestions = answered
    .split(' ')
    .filter((id) => id && !rowIds.has(id) && !history.items.some((item) => item.id === id))
    .join(' ');
  useEffect(() => {
    const ids = unheldQuestions.split(' ').filter(Boolean);
    if (!ids.length) return;
    void transcripts.items(thread.id, ids, (id, error) => {
      console.debug('Could not read the question of an unread answer', id, error);
    });
  }, [transcripts, thread.id, unheldQuestions, epoch]);
  /** What the transcript has loaded: the rows, or the item pages. */
  const view = useMemo(
    () =>
      rowsMode
        ? {
            loaded: rowView.loaded,
            before: rowView.before,
            loading: rowView.loading,
            error: rowView.error && `Could not load messages: ${rowView.error}`,
            latestReplyId: rowView.latestReplyId ?? null,
            load: rowView.loadOlder,
          }
        : history,
    [
      rowsMode,
      rowView.loaded,
      rowView.before,
      rowView.loading,
      rowView.error,
      rowView.latestReplyId,
      rowView.loadOlder,
      history,
    ],
  );
  const [latestTarget, setLatestTarget] = useState<string>();
  const latestItem =
    revealLatest && !latestTarget && view.loaded ? latestHumanItem(items)?.id : undefined;
  if (latestItem && !latestTarget) setLatestTarget(latestItem);
  /** An item a link in the conversation asked for that was not loaded yet. */
  const [jump, setJump] = useState<string>();
  const reveal = jump ?? requestedReveal ?? latestTarget;
  const [savedAnchor] = useState(openAt === undefined ? thread.scrollAnchor : openAt);
  const [savedScroll] = useState(openAt === null ? 0 : thread.scroll);
  const [continueAnchor, setContinueAnchor] = useState(false);
  const [anchorDismissed, setAnchorDismissed] = useState(false);
  const activeSavedAnchor = anchorDismissed ? null : savedAnchor;
  /** Where the reader is in the turns shown before the items load; null at the latest. */
  const previewAnchor = useRef<{ id: string; offset: number } | null>(null);
  const [previewItem, setPreviewItem] = useState<string | null>(null);
  const anchor = reveal
    ? { id: reveal, offset: 72 }
    : revealLatest
      ? null
      : (activeSavedAnchor ?? (previewItem ? { id: previewItem, offset: 0 } : null));
  // Shown: an entry of the rows, or an item in a span whose items were read,
  // or one newer than every row; not a held item inside a span still unread,
  // or older than the rows read so far.
  const shows = (id: string) => {
    if (rowIds.has(id)) return true;
    const seq = history.items.find((item) => item.id === id)?.seq;
    if (seq === undefined) return false;
    const oldest = rowView.entries?.[0]?.seq;
    if (oldest === undefined || (seq < oldest && rowView.before !== null)) return false;
    return spanRead(history.spans, rowView.entries, seq);
  };
  const anchorMissing =
    !rowsMode &&
    !reveal &&
    !revealLatest &&
    activeSavedAnchor != null &&
    history.loaded &&
    history.before !== null &&
    !history.items.some((item) => item.id === activeSavedAnchor.id);
  const anchorCapped =
    anchorMissing && !continueAnchor && history.items.length >= MAX_AUTO_LOAD_ITEMS;
  const rowAnchor = useRowAnchor(
    transcripts,
    thread.id,
    rowsMode && view.loaded && anchor != null && !shows(anchor.id) ? anchor.id : undefined,
  );
  const oldestRow = rowView.entries?.[0]?.seq;
  // Opened at the latest human reply: rows are read back until one shows.
  const seekingLatest =
    revealLatest && !reveal && view.loaded && view.before !== null && !!view.latestReplyId;
  const restoring = rowsMode
    ? seekingLatest ||
      (anchor != null &&
        view.loaded &&
        !shows(anchor.id) &&
        (rowAnchor === undefined ||
          (rowAnchor !== null &&
            ((view.before !== null && oldestRow !== undefined && rowAnchor < oldestRow) ||
              !spanRead(history.spans, rowView.entries, rowAnchor)))))
    : history.loaded &&
      history.before !== null &&
      ((revealLatest && !reveal && history.latestReplyId !== null) ||
        (anchor != null &&
          !history.items.some((item) => item.id === anchor.id) &&
          (!!reveal || continueAnchor || history.items.length < MAX_AUTO_LOAD_ITEMS)));
  const pagesBack =
    restoring &&
    (!rowsMode ||
      seekingLatest ||
      (typeof rowAnchor === 'number' && oldestRow !== undefined && rowAnchor < oldestRow));
  useEffect(() => {
    if (pagesBack && !view.loading && !view.error) void view.load();
  }, [pagesBack, view]);
  const opensAtLatest = !requestedReveal && !jump && !revealLatest && !savedAnchor && !savedScroll;
  // The saved turns stand in while the messages load, and while they fail to, as with their host
  // offline. A failed reset keeps `resetPending`, so a fork's dropped history never comes back.
  const previewing =
    !rowsMode && (!history.loaded || restoring) && !history.resetPending && opensAtLatest;
  const turnsPreview = useTurns(thread.id, previewing && !provisional && !copyingFork);
  const turns = turnsPreview.entries;
  const turnsShown = previewing && !!turns?.length;
  // Rows with earlier history above them stand on the dock, and stay there once it all loads.
  const [tail, setTail] = useState(false);
  if (!tail && view.loaded && view.before !== null) setTail(true);
  const showTail = tail || (turnsShown && turnsPreview.hasEarlier);
  const heldItems = useMemo(
    () => (turnsShown || rowsMode ? mergeItems(items, controlItems) : items),
    [turnsShown, rowsMode, items, controlItems],
  );
  // Placeholders appear only once a load has been slow for a beat, never
  // for the ordinary case where the page is cached or arrives at once.
  // While a fork is copying its history, a current daemon immediately serves a
  // `forkPreview` page from the source thread; against an older daemon that
  // returns empty rows mid-copy, show "Copying history…" instead of tripping
  // the 10 s message-load timeout.
  const copyingShown = useDelayedFlag(
    copyingFork && (!history.loaded || (!history.forkPreview && items.length === 0)),
    300,
  );
  const loadingShown = useDelayedFlag(!copyingFork && !view.loaded, 300);
  const waitingLong = useDelayedFlag(!copyingFork && !view.loaded, 10_000);
  const restoringShown = useDelayedFlag(restoring, 300);
  const submittingThis = useSubmitting(thread.id);
  const launchIsCommitted = useLaunchCommitted();
  const composerLocked = submittingThis || !launchIsCommitted;
  const outbox = useOutbox(thread.id);
  const queuedIds = queued.map((message) => message.id).join(' ');
  const hostQueued = useMemo(() => new Set(queuedIds.split(' ').filter(Boolean)), [queuedIds]);
  const all = useMemo(
    () =>
      pendingSends(
        queued,
        outbox,
        new Set([...items, ...((turnsShown && turns) || [])].map((item) => item.id)),
      ),
    [items, queued, outbox, turnsShown, turns],
  );
  const pending = useSame(useMemo(() => all.filter((message) => !waitsForTurn(message)), [all]));
  const afterTurn = useMemo(() => all.filter(waitsForTurn), [all]);
  useEffect(() => {
    const received = new Set(items.map((item) => item.id));
    const listed = new Set(queued.map((message) => message.id));
    const held = outbox.filter(
      (message) => received.has(message.item.id) || listed.has(message.item.id),
    );
    const done = held.filter((message) => message.state === 'delivered');
    // Settled by its item; by the queue listing it only for an owner that
    // says nothing else (`acknowledgeListed`), once the first page has loaded.
    acknowledge(done.filter((message) => received.has(message.item.id)).map((m) => m.item.id));
    if (view.loaded) acknowledgeListed(done.map((message) => message.item.id));
    // The host holds a message whose answer never arrived: it was delivered.
    settleHeld(
      held.filter((message) => message.state === 'failed').map((message) => message.item.id),
    );
  }, [items, queued, outbox, view.loaded]);
  const [showLatest, setShowLatest] = useState(false);
  const transcriptId = useId();
  const ownerLink = useHostDirectory((hosts) => hostOf(thread, hosts));
  const ownerOffline = !!details?.ownerOffline || hostOffline(ownerLink);
  const stats = useOwnerStats(thread.id, details?.stats, ownerOffline);
  // A string key keeps the lists stable across detail refreshes, so the transcript does not rerender.
  const prKey = attachedPrs(details);
  const prs = useMemo(
    () => (prKey === undefined ? UNKNOWN_PRS : knownPrs(prKey ? prKey.split(' ') : [])),
    [prKey],
  );
  const repositoryKey = useMemo(
    () =>
      [...new Set(prs.known ? prs.prs.map((url) => url.replace(/\/pull\/\d+.*$/, '')) : [])].join(
        ' ',
      ),
    [prs],
  );
  const repositories = useMemo(
    () => (repositoryKey ? repositoryKey.split(' ') : undefined),
    [repositoryKey],
  );
  // A daemon from before `github_repositories` cannot list them, so only known names resolve.
  const listRepositories = useContext(DaemonCapabilities).includes('github_repositories');
  const listedRepositories = useListedRepositories(
    [repoUrl, ...(repositories ?? [])],
    listRepositories,
  );
  const references = useMemo(
    () => ({ repoUrl, repositories, prs, listed: listedRepositories }),
    [repoUrl, repositories, prs, listedRepositories],
  );
  const model = thread.model || config.defaultModel;
  // Asked of the host that runs the thread: a linked host's providers are
  // its own, not this computer's.
  const modelHost = useHostDirectory((hosts) => fileHost(thread, hosts));
  const resumesOutage = useOwnerSupports(thread.host, RESUME_OUTAGE);
  const openDocument = useCallback(
    (document: string) => {
      window.dispatchEvent(
        new CustomEvent(OPEN_WORKSPACE_DOCUMENT, {
          detail: { document, threadId: thread.id } satisfies WorkspaceDocumentRequest,
        }),
      );
    },
    [thread.id],
  );
  const threadForReader = useRef(thread);
  const referencesForReader = useRef(references);
  useLayoutEffect(() => {
    threadForReader.current = thread;
    referencesForReader.current = references;
  }, [thread, references]);
  const openReplyInReader = useCallback((item: Item) => {
    const current = threadForReader.current;
    const refs = referencesForReader.current;
    openInReader({
      threadId: current.id,
      itemId: item.id,
      title: readerTitle(item.text, current.title || 'Reply'),
      text: item.text,
      at: item.at,
      recipientId: item.to,
      cwd: workspacePath(current),
      host: fileHost(current) ?? null,
      repoUrl: refs.repoUrl,
      repositories: refs.repositories,
      prs: refs.prs,
      listed: refs.listed,
    });
  }, []);
  const heldAnswers = useHeldAnswers(thread.id);
  const reportOverComposer = useReportOverComposer();
  const pendingApprovals = useMemo(
    () => heldItems.filter((item) => item.kind === 'approval' && item.state === 'pending'),
    [heldItems],
  );
  const briefs = useContext(DecisionBriefs);
  const warpDirectory = useContext(WarpDirectory);
  const dockDecisions = useMemo(
    () => openDecisions(thread.id, items, briefs, heldAnswers, warpDirectory),
    [thread.id, items, briefs, heldAnswers, warpDirectory],
  );
  const grantsForThread = useOwnerSupports(thread.host, APPROVE_FOR_THREAD);
  const revealsDocked =
    !!requestedReveal && dockDecisions.some((decision) => decision.item.id === requestedReveal);
  const autoFocusComposer = autoFocus && focused && !pendingApprovals.length && !revealsDocked;
  const chatFontSize = config.chat?.fontSize ?? 14;
  const chatDirection = config.chatDirection?.mode ?? 'ltr';
  const composerHandle = useRef<ThreadComposerHandle>(null);
  // Text the user chose to remember, with the message it came from, until
  // the dialog confirms or cancels it.
  const [remembering, setRemembering] = useState<{ text: string; item: string }>();
  const quote = useCallback((selected: string) => {
    composerHandle.current?.quote(selected);
  }, []);
  const fillStarter = useCallback((prompt: string) => {
    composerHandle.current?.fill(prompt);
  }, []);
  const rememberQuote = useCallback(
    (text: string, item: string) => setRemembering({ text, item }),
    [],
  );
  const list = useRef<HTMLDivElement>(null);
  const contentMenu = useRef<ContentContextMenuHandle>(null);
  const runningTools = thread.runningTools;
  const runningCalls = useMemo(
    () => ({
      running: new Set(runningTools ?? []),
      stop: (call: string) =>
        act({ action: 'cancel_tool', id: thread.id, call }).then(
          () => undefined,
          (error: unknown) => {
            fail(error);
            throw error;
          },
        ),
    }),
    [runningTools, thread.id, fail],
  );
  const floor = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const dock = useRef<HTMLDivElement>(null);
  const spacer = useRef<HTMLDivElement>(null);
  const motion = useRef<ReturnType<typeof transcriptMotion>>(undefined);
  // The dock floats over the transcript's foot without altering the scroller's
  // height. Mirror its height onto the spacer so the last message settles clear
  // of it, and pass the pane's height onto the dock so panels cap against it
  // without restyling every message in the transcript.
  useLayoutEffect(() => {
    const element = dock.current;
    const pane = element?.parentElement;
    if (!element || !pane) return;
    const measure = () => {
      const height = `${Math.ceil(element.getBoundingClientRect().height)}px`;
      if (spacer.current && spacer.current.style.height !== height) {
        spacer.current.style.height = height;
        motion.current?.update();
      }
      element.style.setProperty('--pane-height', `${pane.clientHeight}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    observer.observe(pane);
    return () => observer.disconnect();
  }, []);
  const latest = useRef(thread);
  const scrollRef = useRef(revealLatest ? 0 : savedScroll);
  const observedScroll = useRef(0);
  useLayoutEffect(() => {
    latest.current = thread;
  }, [thread]);
  const busy = thread.status === 'running' || thread.status === 'waiting';
  const sending = pending.some((message) => message.state !== 'failed');
  const closedKey = `river-pilot:report:${thread.id}:closed`;
  const [closedReport, setClosedReport] = useState(() => localStorage.getItem(closedKey));
  // With decisions over the message box, the thread that acts for the user keeps its latest
  // report or reply to the user there too, until the user replies or closes it.
  const reports = reportOverComposer && !!thread.delegate;
  const lastReport = reports
    ? items.findLast(
        (item) =>
          (item.kind === 'assistant' && (item.reply || item.notification)) ||
          (item.kind === 'user' && messageOf(item).type === 'text'),
      )
    : undefined;
  const report =
    !sending && lastReport?.kind === 'assistant' && lastReport.id !== closedReport
      ? lastReport
      : undefined;
  // The latest report can be older than the loaded page: load back to it.
  const reportBehind =
    reports &&
    !lastReport &&
    view.before !== null &&
    !!view.latestReplyId &&
    view.latestReplyId !== closedReport;
  useEffect(() => {
    if (reportBehind && !view.loading && !view.error) void view.load();
  }, [reportBehind, view]);
  const closeReport = (id: string) => {
    setClosedReport(id);
    try {
      localStorage.setItem(closedKey, id);
    } catch (error) {
      fail(error);
    }
  };
  const live = busy || thread.status === 'delegating';
  // A thread nobody has written in, whose agent is not at work: it offers a start.
  const unstarted =
    view.loaded &&
    !restoring &&
    heldItems.length === 0 &&
    all.length === 0 &&
    thread.status === 'idle' &&
    !thread.setup &&
    !thread.parent;
  const silentMs = useOwnerSilence(live || sending ? ownerLink : null);
  const silent =
    silentMs !== null && ownerLink
      ? `${ownerLink.name} not responding for ${formatGap(silentMs)}`
      : null;
  const slot: SlotStatus =
    view.loaded || sending || (live && !turnsShown)
      ? slotStatus({
          status: thread.status,
          items,
          compacting: !!thread.compacting,
          retry: !!thread.retry,
          sending,
          waits: outstandingRequests.length > 0,
        })
      : 'none';
  const historyBeforeRef = useRef(view.before);
  const anchorDismissedRef = useRef(anchorDismissed);
  useLayoutEffect(() => {
    historyBeforeRef.current = view.before;
    anchorDismissedRef.current = anchorDismissed;
  }, [view.before, anchorDismissed]);
  const previewShown = turnsShown || pending.length > 0;
  useLayoutEffect(() => {
    const preview = !view.loaded && previewShown;
    if (
      (!view.loaded && !preview) ||
      restoring ||
      !list.current ||
      !floor.current ||
      !content.current
    )
      return;
    const viewport = list.current;
    const body = content.current;
    const activeSaved = anchorDismissedRef.current ? null : savedAnchor;
    const anchor = reveal
      ? { id: reveal, offset: 72 }
      : revealLatest
        ? null
        : (activeSaved ?? previewAnchor.current);
    const initial = anchor ? transcriptAnchorPosition(viewport, body, anchor) : scrollRef.current;
    // If passive restoration stopped at the item cap while the saved reading
    // position is still further back, keep that saved anchor instead of
    // overwriting it with the fallback latest position.
    let keepingUnresolvedAnchor =
      !preview &&
      !reveal &&
      !revealLatest &&
      activeSaved != null &&
      initial === null &&
      historyBeforeRef.current !== null;
    const controller = transcriptMotion(
      list.current,
      floor.current,
      content.current,
      initial ?? 0,
      (position, following) => {
        observedScroll.current = position;
        setShowLatest(!following);
        if (preview) {
          previewAnchor.current = following ? null : readTranscriptAnchor(viewport, body);
          setPreviewItem(previewAnchor.current?.id ?? null);
          return;
        }
        if (keepingUnresolvedAnchor) {
          if (following && !anchorDismissedRef.current) return;
          keepingUnresolvedAnchor = false;
          if (!anchorDismissedRef.current) {
            anchorDismissedRef.current = true;
            setAnchorDismissed(true);
          }
        } else if (following && activeSaved && !anchorDismissedRef.current) {
          anchorDismissedRef.current = true;
          setAnchorDismissed(true);
        }
        scrollRef.current = following ? 0 : position;
        rememberScroll(
          thread.id,
          save,
          scrollRef.current,
          following ? null : readTranscriptAnchor(viewport, body),
        );
      },
      anchor ? initial === null : scrollRef.current === 0,
    );
    motion.current = controller;
    const hide = reveal ? revealTranscriptItem(viewport, reveal, revealNeed) : undefined;
    if (reveal && reveal === jump)
      transcriptItemElement(viewport, reveal)?.focus({ preventScroll: true });
    return () => {
      hide?.();
      controller.dispose();
      if (motion.current === controller) motion.current = undefined;
    };
  }, [
    view.loaded,
    previewShown,
    restoring,
    thread.id,
    save,
    reveal,
    revealNeed,
    revealLatest,
    savedAnchor,
    jump,
  ]);
  const showItem = useCallback((from: Element, id: string) => {
    if (!showTranscriptItem(from, id)) setJump(id);
  }, []);
  const jumpToItem = useCallback((id: string) => {
    if (!showTranscriptItemIn(list.current, id)) setJump(id);
  }, []);
  const openAlerts = useMemo(
    () => openThreadAlerts(thread.id, items, controlItems),
    [thread.id, items, controlItems],
  );
  const lastVisibleItemId = useMemo(
    () => lastVisibleTranscriptItemId(items, pending.length),
    [items, pending.length],
  );
  const showAlertBanner = shouldShowAlertBanner({
    openAlerts,
    historyLoaded: view.loaded,
    restoring,
    turnsShown,
    lastVisibleItemId,
  });
  /** `history.loaded` and `restoring` as of the latest commit, for a page that started loading earlier. */
  const historyLoadedNow = useRef(view.loaded);
  const restoringNow = useRef(restoring);
  const snapToLatest = useRef(false);
  const restoreAnchor = useRef<(() => void) | undefined>(undefined);
  useLayoutEffect(() => {
    historyLoadedNow.current = view.loaded;
    restoringNow.current = restoring;
    beforePageCommit.current = () => {
      // Only page commits onto an already-loaded transcript need motion
      // coordination here: initial loads (`loaded: false -> true`) and reveal
      // or saved-anchor restorations place the view in the setup effect above.
      if (!historyLoadedNow.current || restoringNow.current || !list.current || !content.current)
        return;
      if (motion.current?.following()) {
        restoreAnchor.current = undefined;
        snapToLatest.current = true;
        return;
      }
      snapToLatest.current = false;
      motion.current?.reflow('preserve');
      restoreAnchor.current = captureTranscriptAnchor(list.current, content.current);
    };
  }, [view.loaded, restoring]);
  // A page of items commits through the cache, which runs `beforePageCommit`;
  // rows commit through the row store, so their read runs it.
  function loadEarlier() {
    void (rowsMode ? view.load(() => beforePageCommit.current?.()) : history.load());
  }
  function approachHistory() {
    const viewport = list.current;
    if (
      !viewport ||
      viewport.scrollTop > Math.min(600, viewport.clientHeight) ||
      !view.loaded ||
      view.before === null ||
      view.loading ||
      view.error ||
      restoring
    )
      return;
    loadEarlier();
  }
  /** Find holds a query: every row is read, so it finds what any of them says. */
  const [finding, setFinding] = useState(false);
  const atLatest =
    !showLatest &&
    !finding &&
    !restoring &&
    !reveal &&
    !revealLatest &&
    !activeSavedAnchor &&
    (view.loaded || savedScroll === 0);
  useTurnsPinned(thread.id, rowsMode && atLatest, true);
  /**
   * Reads older rows, with no input, while those shown fall short of the
   * pane and a margin of another pane, or while find holds a query: the
   * pane is full on any monitor, and stays full as it grows.
   */
  const fill = useEffectEvent(() => {
    const viewport = list.current;
    const body = content.current;
    if (
      !rowsMode ||
      !viewport ||
      !body ||
      !view.loaded ||
      view.before === null ||
      view.loading ||
      view.error ||
      restoring
    )
      return;
    if (finding || body.getBoundingClientRect().height < viewport.clientHeight * 2) loadEarlier();
  });
  useLayoutEffect(() => fill(), [rowView.entries, rowView.loading, rowView.before, finding]);
  useEffect(() => {
    const viewport = list.current;
    if (!rowsMode || !viewport) return;
    const observer = new ResizeObserver(() => fill());
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [rowsMode]);
  useLayoutEffect(() => {
    if (restoreAnchor.current) {
      restoreAnchor.current();
      restoreAnchor.current = undefined;
      motion.current?.scrolled();
    }
    if (snapToLatest.current) {
      snapToLatest.current = false;
      if (motion.current?.following()) {
        motion.current.latest(false);
        return;
      }
    }
    motion.current?.update();
  }, [history.state, items, busy, queuedIds, outbox, view.before]);
  const submissionToReveal = pending.find((message) => message.state !== 'failed')?.item.id;
  useLayoutEffect(() => {
    if (!submissionToReveal) return;
    if (savedAnchor != null && !anchorDismissedRef.current) {
      anchorDismissedRef.current = true;
      setAnchorDismissed(true);
      scrollRef.current = 0;
      rememberScroll(thread.id, save, 0, null);
    }
    motion.current?.latest();
  }, [submissionToReveal, savedAnchor, thread.id, save]);
  useEffect(
    () => () => {
      void flushDrafts(latest.current.id).catch(fail);
    },
    [fail],
  );
  useEffect(() => {
    // Typed text is already scheduled for disk; leaving the window writes it now.
    const flush = () => void flushDrafts().catch(fail);
    const hidden = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('blur', flush);
    window.addEventListener('beforeunload', flush);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      window.removeEventListener('blur', flush);
      window.removeEventListener('beforeunload', flush);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, [fail]);
  const runningWork = useMemo(
    () => (
      <OwnerSilent.Provider value={silent !== null}>
        <RunningWork
          thread={thread}
          items={heldItems}
          scroller={list}
          fail={fail}
          showItem={jumpToItem}
        />
      </OwnerSilent.Provider>
    ),
    [silent, thread, heldItems, list, fail, jumpToItem],
  );
  const timing = useMemo(
    () => (
      <div className="conversation-timing" data-owner-silent={silent ? '' : undefined}>
        <ActivityTiming
          items={items}
          live={live}
          waitingOnTools={thread.waitingOnTools}
          silent={silent}
        >
          {runningWork}
        </ActivityTiming>
      </div>
    ),
    [silent, items, live, thread.waitingOnTools, runningWork],
  );
  const recovery = useMemo(() => {
    if (modelHost || thread.status !== 'failed' || !model) return;
    return {
      model,
      threadId: thread.id,
      config: { providers: config.providers, signIns: config.signIns },
      privacyLocked: !!thread.privacyLocked,
    };
  }, [
    modelHost,
    thread.status,
    model,
    thread.id,
    thread.privacyLocked,
    config.providers,
    config.signIns,
  ]);

  return (
    <ChatTypography fontSize={chatFontSize} direction={chatDirection}>
      <ThreadHeader thread={thread} details={details} detailsError={detailsError} />
      <ThreadNotice thread={thread} stale={history.stale} save={save} fail={fail} />
      {showAlertBanner && (
        <ChatMarkdown value>
          <ThreadRepositories value={references}>
            <ThreadAlertBanner
              alerts={openAlerts}
              cwd={workspacePath(thread)}
              openDocument={openDocument}
              onJump={jumpToItem}
              fail={fail}
            />
          </ThreadRepositories>
        </ChatMarkdown>
      )}
      <div className="transcript-scroll" data-owner-silent={silent ? '' : undefined}>
        <div
          id={transcriptId}
          className={config.chatTables?.fullWidth ? 'messages full-width-tables' : 'messages'}
          data-history-loaded={view.loaded && !restoring && !(rowsMode && view.loading)}
          data-at-latest={showLatest ? undefined : ''}
          data-tail={showTail ? '' : undefined}
          data-rows={rowsMode ? '' : undefined}
          // An enlarged image steps through the thread's images with the arrow keys.
          data-image-gallery=""
          ref={list}
          onCopy={copyRichSelection}
          onContextMenu={(event) => contentMenu.current?.handleContextMenu(event)}
          onScroll={(event) => {
            const position = event.currentTarget.scrollTop;
            const upwards = position < observedScroll.current;
            motion.current?.scrolled();
            observedScroll.current = position;
            if (upwards) approachHistory();
          }}
          onWheel={(event) => {
            if (event.deltaY < 0 && event.currentTarget.scrollTop <= 0) approachHistory();
          }}
          onKeyDown={(event) => {
            if (
              ['ArrowUp', 'PageUp', 'Home'].includes(event.key) &&
              event.currentTarget.scrollTop <= 0
            )
              approachHistory();
          }}
          onClickCapture={(event) => {
            const target = event.target as Element;
            if (target.closest('summary, .run-header, .show-more')) {
              motion.current?.reflow(target.closest('.work-block > summary') !== null);
            }
          }}
        >
          <div className="messages-floor" ref={floor}>
            <div className="messages-content" ref={content}>
              <div data-transcript-history>
                {copyingShown && !view.error && <p role="status">Copying history…</p>}
                {loadingShown && !view.error && (waitingLong || !turnsShown) && (
                  <p role="status">
                    {waitingLong ? (
                      <>
                        Still waiting on the messages ·{' '}
                        <button type="button" onClick={loadEarlier}>
                          Retry
                        </button>
                      </>
                    ) : (
                      'Loading messages…'
                    )}
                  </p>
                )}
                {restoringShown && !view.error && (
                  <p role="status">Restoring saved reading position…</p>
                )}
                {view.loaded && view.before !== null && !restoring && !view.error && (
                  <p
                    role={view.loading ? 'status' : undefined}
                    style={{ visibility: view.loading ? 'visible' : 'hidden' }}
                  >
                    Loading earlier messages…
                  </p>
                )}
                {view.error && (
                  <p role={turnsShown ? 'status' : 'alert'}>
                    {turnsShown ? 'Showing saved messages. Newer ones could not load.' : view.error}{' '}
                    <button type="button" onClick={loadEarlier}>
                      Retry loading messages
                    </button>
                  </p>
                )}
              </div>
              {unstarted && (
                <UnstartedThreadStarters
                  thread={thread}
                  fail={fail}
                  fill={fillStarter}
                  locked={composerLocked}
                />
              )}
              <OwnerSilent.Provider value={silent !== null}>
                <RunningCalls.Provider value={runningCalls}>
                  <ChatMarkdown value>
                    <ThreadRepositories value={references}>
                      <ShowTranscriptItem value={showItem}>
                        <Transcript
                          cwd={workspacePath(thread)}
                          items={heldItems}
                          threadId={thread.id}
                          threadHost={modelHost}
                          status={thread.status}
                          retryable={resumesOutage && canRetry(thread)}
                          recovery={recovery}
                          openDocument={openDocument}
                          openInReader={openReplyInReader}
                          fail={fail}
                          fork={fork}
                          pending={pending}
                          hostQueued={hostQueued}
                          turns={rowsMode ? rowView.entries : turnsShown ? turns : undefined}
                          whole={rowsMode}
                          consumedAnswers={rowsMode ? rowView.consumedAnswers : undefined}
                          spans={history.spans}
                          loadSpan={loadSpan}
                          revealSeq={typeof rowAnchor === 'number' ? rowAnchor : undefined}
                          totals={stats ? threadTotals(stats) : undefined}
                        />
                      </ShowTranscriptItem>
                    </ThreadRepositories>
                  </ChatMarkdown>
                </RunningCalls.Provider>
              </OwnerSilent.Provider>
              <StatusSlot status={silent ? 'working' : slot} timing={null}>
                {silent ? (
                  <SilentLine text={silent} />
                ) : slot === 'waits' ? (
                  <ThreadWaits
                    threadId={thread.id}
                    requests={outstandingRequests}
                    blocked={blockedThreads}
                  />
                ) : slot === 'retry' ? (
                  thread.retry && <RetryStatus retry={thread.retry} />
                ) : slot === 'none' ? null : (
                  <StatusLine status={slot} />
                )}
              </StatusSlot>
              <HostedWaits requests={hostedRequests} />
            </div>
            <div className="messages-spacer" ref={spacer} aria-hidden="true" />
          </div>
        </div>
        <ChatScrollbar viewport={list} content={floor} controls={transcriptId} />
        <ChatFind
          threadId={thread.id}
          viewport={list}
          content={content}
          onSearch={rowsMode && view.before !== null ? setFinding : undefined}
        />
        <QuoteSelection
          scroller={list}
          quote={quote}
          remember={
            config.memory?.enabled && !thread.published && !ownerLink ? rememberQuote : undefined
          }
          disabled={composerLocked}
        />
        <ContentContextMenu
          ref={contentMenu}
          scroller={list}
          quote={quote}
          quoteDisabled={composerLocked}
          remember={
            config.memory?.enabled && !thread.published && !ownerLink ? rememberQuote : undefined
          }
          fail={fail}
          label="Chat actions"
        />
        {remembering && (
          <RememberDialog
            threadId={thread.id}
            itemId={remembering.item}
            text={remembering.text}
            close={() => setRemembering(undefined)}
          />
        )}
        {config.daily && <DailyGutter thread={thread} items={items} scroller={list} />}
      </div>
      {/* Everything below the transcript floats over its foot: the transcript runs
          under it, and a spacer as tall as this keeps the last message clear. */}
      <div className="conversation-dock" ref={dock}>
        {anchorCapped && (
          <div className="anchor-capped" role="status">
            <span>Saved reading position is further back.</span>
            <button type="button" onClick={() => setContinueAnchor(true)}>
              Continue restoring
            </button>
            <button
              type="button"
              onClick={() => {
                anchorDismissedRef.current = true;
                setAnchorDismissed(true);
                scrollRef.current = 0;
                rememberScroll(thread.id, save, 0, null);
              }}
            >
              Stay at latest
            </button>
          </div>
        )}
        {showLatest && (
          <div className="latest-anchor">
            <button
              aria-label="Scroll to latest"
              title="Scroll to latest"
              onClick={() => {
                motion.current?.latest(true);
              }}
            >
              <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
                <path
                  d="M8 3v10m-4-4 4 4 4-4"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </button>
          </div>
        )}
        {report && (
          <section className="report-card" aria-label="Latest report">
            <div className="report-card-heading">
              <span>{report.notification ? 'Latest report' : 'Latest answer'}</span>
              <button
                type="button"
                aria-label="Close report"
                title="Close"
                onClick={() => {
                  closeReport(report.id);
                }}
              >
                ×
              </button>
            </div>
            <div
              className="question-panel-body report-card-body markdown"
              dir={chatDir(chatDirection)}
              onCopy={copyRichSelection}
            >
              <Markdown
                text={report.text}
                at={report.at}
                cwd={workspacePath(thread)}
                {...references}
                openDocument={openDocument}
              />
            </div>
          </section>
        )}
        <ThreadRepositories value={references}>
          <DecisionDock
            threadId={thread.id}
            decisions={dockDecisions}
            reveal={requestedReveal}
            cwd={workspacePath(thread)}
            openDocument={openDocument}
            fail={fail}
          />
        </ThreadRepositories>
        {pendingApprovals.length > 0 && (
          <ApprovalPanel
            threadId={thread.id}
            host={thread.host}
            items={pendingApprovals}
            fail={fail}
            takeFocus={focused}
            forThread={grantsForThread}
          />
        )}
        {thread.allowed && thread.allowed.length > 0 && (
          <ThreadGrants threadId={thread.id} allowed={thread.allowed} fail={fail} />
        )}
        {afterTurn.length > 0 && (
          <ul className="after-turn" aria-label="Sent after this turn">
            {afterTurn.map((message) => (
              <AfterTurnRow
                key={message.item.id}
                thread={thread}
                message={message}
                held={queued.find((held) => held.id === message.item.id)}
                fail={fail}
                takeFocus={focused}
              />
            ))}
          </ul>
        )}
        <PlanStrip artifacts={details?.artifacts} open={openDocument} />
        <ThreadComposer
          thread={thread}
          hasDetails={!!details}
          stats={stats}
          ownerOffline={ownerOffline}
          config={config}
          model={model}
          modelHost={modelHost}
          provisional={provisional}
          composerLocked={composerLocked}
          submittingThis={submittingThis}
          launchIsCommitted={launchIsCommitted}
          autoFocusComposer={autoFocusComposer}
          openPalette={openPalette}
          openDocument={openDocument}
          fail={fail}
          fileDrop={fileDrop}
          threadDrop={threadDrop}
          discard={discard}
          chooseFolder={chooseFolder}
          stopping={stopping}
          live={live}
          devDebug={devDebug}
          openNextMessageDebug={openNextMessageDebug}
          chatFontSize={chatFontSize}
          items={items}
          all={all}
          queuedCount={queued.length}
          outstandingCount={outstandingRequests.length}
          hasOpenNeed={hasOpenNeed}
          hasPendingApproval={pendingApprovals.length > 0}
          hasDockDecision={dockDecisions.length > 0}
          historyLoaded={view.loaded}
          hasEarlierHistory={view.before !== null}
          restoring={restoring}
          rememberingOpen={!!remembering}
          timing={timing}
          handleRef={composerHandle}
        />
      </div>
    </ChatTypography>
  );
}

const UnstartedThreadStarters = memo(function UnstartedThreadStarters({
  thread,
  fail,
  fill,
  locked,
}: {
  thread: Thread;
  fail(error: unknown): void;
  fill(prompt: string): void;
  locked: boolean;
}) {
  const [contents] = useComposerDraft(thread, fail);
  return <ThreadStarters cwd={thread.cwd} draft={contents.text} fill={fill} locked={locked} />;
});

/** An answer whose question is on screen: the question row already shows it. */
function answersShownQuestion(item: Item, questions: Map<string, Item>) {
  if (item.kind !== 'user' && item.kind !== 'peer') return false;
  return questions.get(item.answerTo ?? item.id)?.kind === 'question';
}

/** How long a call may stay running in the window, unlisted by its idle thread, before the debug log names it. */
const STALE_CALL_MS = 60_000;
const loggedStaleCalls = new Set<string>();

/**
 * Names in the debug log, once each, a call the window still holds as running
 * a minute after its idle thread stopped listing it: the window missed the
 * event that ended it, and this says where to look. A running call's last
 * event the window keeps the time of is its start.
 */
function useStaleCallLog(threadId: string, threadHost: string | undefined, stale: Item[]) {
  const unlisted = useRef(new Map<string, number>());
  useEffect(() => {
    const since = unlisted.current;
    const now = Date.now();
    const kept = new Map(
      stale.map((item) => [`${threadId}:${item.id}`, since.get(`${threadId}:${item.id}`) ?? now]),
    );
    unlisted.current = kept;
    const timers = stale.flatMap((item) => {
      const key = `${threadId}:${item.id}`;
      if (loggedStaleCalls.has(key)) return [];
      const from = kept.get(key)!;
      return setTimeout(
        () => {
          loggedStaleCalls.add(key);
          console.debug('window holds a call as running that its idle thread does not list', {
            threadId,
            itemId: item.id,
            thread: threadHost === undefined ? 'local' : 'linked',
            msSinceStart: Date.now() - (Date.parse(item.at ?? '') || from),
            msUnlisted: Date.now() - from,
          });
        },
        Math.max(0, from + STALE_CALL_MS - Date.now()),
      );
    });
    return () => timers.forEach(clearTimeout);
  }, [threadId, threadHost, stale]);
}

export const Transcript = memo(function Transcript({
  cwd,
  items: heldItems,
  threadId,
  threadHost,
  status,
  retryable = false,
  recovery,
  openDocument,
  openInReader,
  fail,
  fork,
  pending = [],
  hostQueued,
  turns,
  whole = false,
  consumedAnswers,
  spans,
  loadSpan,
  revealSeq,
  totals,
}: {
  items: Item[];
  /**
   * The thread's turn rows: the transcript when `whole`, else shown in place
   * of `items` until they load.
   */
  turns?: readonly TurnEntry[];
  /** `turns` hold every entry whole: nothing in them is cut. */
  whole?: boolean;
  /** Question IDs whose consumed answer rows were trimmed out of the held window. */
  consumedAnswers?: ReadonlySet<string>;
  /** The spans of work whose items `items` holds (`TranscriptState.spans`). */
  spans?: ReadonlyMap<number, number>;
  /** Reads the items of the span of work from seq `from` through `through` (the newest without one). */
  loadSpan?(from: number, through?: number): void;
  /** The seq of an item to open the span of work holding it for. */
  revealSeq?: number;
  cwd: string;
  threadId: string;
  /** The host the thread runs on, as `fileHost` gives it: `undefined` for this computer. */
  threadHost?: string;
  status: Thread['status'];
  /** The latest turn's error offers Retry (`canRetry`). */
  retryable?: boolean;
  /** The local sign-in provider whose billing or wallet can resolve a failed turn. */
  recovery?: RecoverySource;
  openDocument(document: string): void;
  openInReader?(item: Item): void;
  fail: ThreadProps['fail'];
  fork: ThreadProps['fork'];
  /** Sends not in `items` yet; each keeps its row when its item arrives. */
  pending?: readonly PendingSend[];
  hostQueued?: ReadonlySet<string>;
  /** The thread's totals in one line, shown under the reply that concludes its latest turn. */
  totals?: string;
}) {
  const heldAnswers = useHeldAnswers(threadId);
  const [openedPreviews] = useState<OpenedPreviews>(() => new Map());
  const [pipeline, setPipeline] = useState(() => ({
    threadId,
    groupWork: createWorkGrouper(),
    groupPeers: createPeerGrouper(),
    collapseUpdates: createUpdateCollapser(),
  }));
  let activePipeline = pipeline;
  if (pipeline.threadId !== threadId) {
    activePipeline = {
      threadId,
      groupWork: createWorkGrouper(),
      groupPeers: createPeerGrouper(),
      collapseUpdates: createUpdateCollapser(),
    };
    setPipeline(activePipeline);
  }
  const toolFiles = useMemo(() => ({ cwd, open: openDocument }), [cwd, openDocument]);
  const references = useContext(ThreadRepositories);
  const briefs = useContext(DecisionBriefs);
  const busy = ['running', 'waiting', 'delegating'].includes(status);
  // Work shows as under way only while the thread runs a turn or a tool call:
  // a call the window holds as running may have missed the event that ended it.
  const calls = useContext(RunningCalls);
  const live = busy || !!calls?.running.size;
  // So does each call: one the window holds as running that the idle thread
  // does not list has ended.
  const { items, stale } = useMemo(
    () => (busy ? { items: heldItems, stale: [] } : settleCalls(heldItems, calls?.running)),
    [busy, heldItems, calls?.running],
  );
  useStaleCallLog(threadId, threadHost, stale);
  const listed = turns && fromTurns(threadId, turns, items, busy, whole, live);
  // It acts on a call's real end, which a settled copy only stands in for.
  useDevServerOpener(threadId, threadHost, heldItems, status);
  const shownItems = listed ? listed.filter((row): row is Item => row.kind !== 'collapsed') : items;
  const questions = questionReplies(shownItems);
  // Read from rows, an answer's question may lie in rows not read: the answer
  // stands for it (`standalone`).
  const allQuestions = listed ? questionReplies(items) : questions;
  /** A decision the dock held: its answer shows where it was sent, with its question, not where it was asked. */
  const fromDock = (question: Item | undefined) => question?.kind === 'question';
  const inQuestion = (item: Item) =>
    answersShownQuestion(item, questions) && !fromDock(questions.get(item.answerTo ?? item.id));
  const shownAnswers = new Map<string, string[]>();
  const answeredFromDock = new Set<string>(consumedAnswers);
  for (const item of shownItems) {
    if (!answersShownQuestion(item, allQuestions)) continue;
    const question = allQuestions.get(item.answerTo ?? item.id)!;
    if (fromDock(question)) answeredFromDock.add(question.id);
    else shownAnswers.set(question.id, [...(shownAnswers.get(question.id) ?? []), item.id]);
  }
  const latestError = shownItems.findLast((item) => item.kind === 'error')?.id;
  const sends = new Map(pending.map((send) => [send.item.id, send]));
  // Shown under the id of the row the host writes on reading the answer, so that row replaces this one in place.
  const unread: { question: string; at: string; row: Item }[] = [];
  const unsent = new Set<string>();
  // Read from rows, an answered question may lie in rows not read: its
  // answer still shows, standing for it.
  for (const item of listed ? items : shownItems) {
    if (!fromDock(item) || answeredFromDock.has(item.id)) continue;
    const held = item.state === 'pending' ? heldAnswer(threadId, item.id) : undefined;
    const answered = held
      ? item.request?.questions?.map((question) => ({
          ...question,
          answer: held.answers[question.id],
        }))
      : item.state !== 'pending' && !item.request?.dismissed && !item.request?.skipReason
        ? item.request?.questions?.filter((question) => question.answer)
        : undefined;
    if (!answered?.length) continue;
    const id = `answer-${item.id}`;
    if (held) unsent.add(id);
    const from = held ? undefined : item.from;
    // A form's note shows with its answers, as sent until the host records it.
    const asked = item.request?.form;
    const note = held ? held.note : asked?.note;
    const form = asked && { title: asked.title, ...(note ? { note } : {}) };
    unread.push({
      question: item.id,
      // The host reads answers in the order it accepted them; one it has not accepted comes after.
      at: held ? `~${held.sentAt ?? '~'}` : (item.doneAt ?? ''),
      row: {
        id,
        threadId,
        kind: 'user',
        state: 'complete',
        text: '',
        // The pictures show with the answer before the host writes its row.
        attachments: answered.flatMap((question) => question.answer?.attachments ?? []),
        answerTo: item.id,
        from,
        message: {
          type: 'answer',
          question: item.id,
          questions: answered,
          via: 'question',
          from,
          ...(form ? { form } : {}),
        },
      },
    });
  }
  const awaited = new Map(
    unread
      .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
      .map(({ question, row }) => [question, row]),
  );
  const settled = shownItems.filter((item) => item.state !== 'pending' && fromDock(item));
  const delivered = settled.filter((item) => heldAnswers.has(item.id));
  const refused = useRefusedAnswers()
    .filter(
      (answer) =>
        answer.threadId === threadId && settled.some((item) => item.id === answer.question),
    )
    .map((answer) => answer.id)
    .join('\n');
  useEffect(() => {
    for (const id of refused.split('\n').filter(Boolean)) void dismissAnswer(id).catch(fail);
  }, [refused, fail]);
  const answersLast = <Row extends Item | CollapsedSpan>(rows: Row[]) => [
    ...rows,
    ...awaited.values(),
  ];
  const visible = (item: Item) =>
    item.id !== 'welcome' &&
    (item.kind !== 'question' ||
      (fromDock(item)
        ? item.state !== 'pending' && !answeredFromDock.has(item.id) && !awaited.has(item.id)
        : item.state !== 'pending' || heldAnswers.has(item.id))) &&
    (item.kind !== 'approval' || item.state !== 'pending') &&
    !inQuestion(item) &&
    (item.kind !== 'system' || item.state !== 'resolved');
  // A span whose items were read, or whose every event the window holds, as
  // one it watched stream in, shows them: every item from its first up to the
  // row after it, which takes in calls made since its row was written. One not
  // read names the running calls the window holds in it, so Jump finds it.
  if (listed) {
    populateCollapsedSpans(listed, items, turns, spans, visible, (within, active) =>
      groupPeers(groupWork(within, active && status === 'running')),
    );
  }
  const revealSpan =
    revealSeq === undefined
      ? undefined
      : listed?.find(
          (row): row is CollapsedSpan =>
            row.kind === 'collapsed' &&
            !!row.seqs &&
            row.seqs.seq <= revealSeq &&
            revealSeq <= row.seqs.through,
        );
  useEffect(() => {
    if (!revealSpan?.itemId || !revealSpan.seqs) return;
    openedPreviews.set(revealSpan.itemId, revealSpan.seqs);
    loadSpan?.(
      revealSpan.seqs.seq,
      revealSpan.active ? revealSpan.readTo : revealSpan.seqs.through,
    );
  }, [
    revealSpan?.itemId,
    revealSpan?.seqs,
    revealSpan?.active,
    revealSpan?.readTo,
    openedPreviews,
    loadSpan,
  ]);
  const entries = listed
    ? undefined
    : activePipeline.groupPeers(
        activePipeline.groupWork(
          withSends(answersLast(items.filter(visible)), pending),
          status === 'running',
        ),
      );
  // Read from rows, a turn's work is its spans, whose items may be unread.
  const conclusions = turnConclusions(
    listed
      ? listed.map((row): TranscriptEntry =>
          row.kind === 'collapsed'
            ? { kind: 'work', id: row.id, items: [], continuing: false, compactionsBefore: 0 }
            : row,
        )
      : entries!,
    busy,
  );
  const read = useMemo(() => readMessages(items), [items]);
  const dir = chatDir(useContext(ChatTextDirection));
  const rows: (Item | CollapsedSpan)[] = listed
    ? withSends(
        answersLast(listed.filter((row) => row.kind === 'collapsed' || visible(row))),
        pending,
      )
    : activePipeline.collapseUpdates(entries!, busy, live);
  const latest = (listed ? rows : entries!).at(-1)?.id;
  // While the thread works, the first open task in its newest task list is the step it is on.
  const liveTasks = busy
    ? (listed
        ? items.findLast(
            (item) => item.kind === 'assistant' && visible(item) && hasTaskList(item.text),
          )
        : entries!.findLast((entry) => entry.kind === 'assistant' && hasTaskList(entry.text))
      )?.id
    : undefined;
  const latestReply = latestPeerReplyId(rows);
  const links = answerLinks(rows);
  const answeredBy = (id: string) => {
    const link = links.questions.get(id);
    return link && !link.adjacent ? link.answer : undefined;
  };
  const render = (entry: Item | PeerRow) =>
    entry.kind === 'peers' ? (
      <PeerMessage key={entry.id} row={entry} cwd={cwd} openDocument={openDocument} fail={fail} />
    ) : entry.kind === 'error' || (entry.kind === 'user' && interruptedSince(entry)) ? (
      <NoticeMessage
        key={entry.id}
        item={entry}
        cwd={cwd}
        openDocument={openDocument}
        dismiss={entry.kind === 'error' && status === 'failed' && entry.id === latestError}
        retry={retryable && entry.kind === 'error' && entry.id === latestError}
        recovery={
          entry.kind === 'error' && status === 'failed' && entry.id === latestError
            ? recovery
            : undefined
        }
        fail={fail}
        fork={fork}
      />
    ) : peerExchange(entry) ? (
      <PeerExchange
        key={entry.id}
        item={entry}
        cwd={cwd}
        openDocument={openDocument}
        openInReader={openInReader}
        defaultExpanded={entry.id === latestReply}
        fail={fail}
        fork={fork}
      />
    ) : sends.has(entry.id) ? (
      <UserMessage
        key={entry.id}
        item={entry}
        question={questions.get(entry.answerTo ?? entry.id)}
        receipt={sendReceipt(sends.get(entry.id)!, !!hostQueued?.has(entry.id))}
        sendState={sends.get(entry.id)!.state}
        cwd={cwd}
        openDocument={openDocument}
        fail={fail}
      />
    ) : entry.kind === 'user' || entry.kind === 'peer' ? (
      <UserMessage
        key={entry.id}
        item={entry}
        question={allQuestions.get(entry.answerTo ?? entry.id)}
        standalone={
          fromDock(questions.get(entry.answerTo ?? entry.id)) ||
          (!questions.has(entry.answerTo ?? entry.id) &&
            allQuestions.has(entry.answerTo ?? entry.id))
        }
        answeredBy={answeredBy(entry.id)}
        receipt={
          entry.kind !== 'user' || entry.from || unsent.has(entry.id)
            ? undefined
            : read.has(entry.id)
              ? 'read'
              : 'received'
        }
        cwd={cwd}
        openDocument={openDocument}
        fail={fail}
        fork={awaited.has(entry.answerTo ?? '') ? undefined : fork}
        unwritten={awaited.has(entry.answerTo ?? '')}
      />
    ) : entry.kind === 'tool' && CREATED_DOCUMENTS[entry.tool?.name ?? ''] ? (
      <CreatedDocumentRow
        key={entry.id}
        item={entry}
        openDocument={openDocument}
        fail={fail}
        fork={fork}
      />
    ) : (
      <TranscriptMessageRow
        key={entry.id}
        entry={entry}
        cwd={cwd}
        dir={dir}
        references={references}
        decisionNeed={entry.kind === 'question' ? briefs.get(entry.id) : undefined}
        answerIds={shownAnswers.get(entry.id)?.join(' ')}
        forkAt={shownAnswers.get(entry.id)?.at(-1)}
        isConclusion={conclusions.has(entry.id)}
        answerLink={links.answers.get(entry.id)}
        isLiveTasks={entry.id === liveTasks}
        totals={totals && entry.id === latest && conclusions.has(entry.id) ? totals : undefined}
        openDocument={openDocument}
        openInReader={openInReader}
        fail={fail}
        fork={fork}
      />
    );
  return (
    <CutText.Provider value={!!listed && !whole}>
      <LoadSpan value={loadSpan}>
        <OpenedPreviews value={openedPreviews}>
          <ToolFiles.Provider value={toolFiles}>
            {delivered.map((item) => (
              <DeliveredAnswer key={item.id} threadId={threadId} question={item.id} />
            ))}
            {rows.flatMap((row) =>
              row.kind === 'collapsed'
                ? [
                    <CollapsedUpdates
                      key={row.id}
                      span={row}
                      cwd={cwd}
                      references={references}
                      liveTasks={spanContainsId(row, liveTasks) ? liveTasks : undefined}
                      openDocument={openDocument}
                      fail={fail}
                      fork={fork}
                    />,
                  ]
                : sends.get(row.id)?.state === 'failed'
                  ? [
                      render(row),
                      <PendingSendError
                        key={`${row.id}:send-error`}
                        send={sends.get(row.id)!}
                        fail={fail}
                      />,
                    ]
                  : [render(row)],
            )}
          </ToolFiles.Provider>
        </OpenedPreviews>
      </LoadSpan>
    </CutText.Provider>
  );
});

function spanContainsId(span: CollapsedSpan, id: string | undefined): boolean {
  if (!id) return false;
  return span.entries.some((entry) =>
    entry.kind === 'work' || entry.kind === 'peers'
      ? entry.items.some((item) => item.id === id)
      : entry.id === id,
  );
}

const CreatedDocumentRow = memo(function CreatedDocumentRow({
  item,
  openDocument,
  fail,
  fork,
}: {
  item: Item;
  openDocument(document: string): void;
  fail: ThreadProps['fail'];
  fork: ThreadProps['fork'];
}) {
  return (
    <article className="message" data-item-id={item.id}>
      <CreatedPlan item={item} openDocument={openDocument} />
      <MessageMeta item={item} fail={fail} fork={fork} />
    </article>
  );
});

function sameAnswerLink(a: AnswerLink | undefined, b: AnswerLink | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.answer === b.answer && a.question === b.question && a.adjacent === b.adjacent;
}

const TranscriptMessageRow = memo(
  function TranscriptMessageRow({
    entry,
    cwd,
    dir,
    references,
    decisionNeed,
    answerIds,
    forkAt,
    isConclusion,
    answerLink,
    isLiveTasks,
    totals,
    openDocument,
    openInReader,
    fail,
    fork,
  }: {
    entry: Item;
    cwd: string;
    dir: ReturnType<typeof chatDir>;
    references: ReferenceRepositories;
    decisionNeed?: NeedsHuman;
    answerIds?: string;
    forkAt?: string;
    isConclusion: boolean;
    answerLink?: AnswerLink;
    isLiveTasks: boolean;
    totals?: string;
    openDocument(document: string): void;
    openInReader?(item: Item): void;
    fail: ThreadProps['fail'];
    fork: ThreadProps['fork'];
  }) {
    return (
      <article
        id={`message-${entry.id}`}
        data-item-id={entry.id}
        data-rememberable={rememberable(entry) || undefined}
        data-answer-ids={answerIds}
        tabIndex={-1}
        className={`message ${entry.kind}${entry.kind === 'question' ? ' decision' : ''}${isConclusion ? ' conclusion' : ''}${answerLink ? ' answer-card' : ''}`}
        data-live-tasks={isLiveTasks || undefined}
      >
        {answerLink && <AnswerLabel link={answerLink} />}
        {entry.kind !== 'assistant' && (
          <div className="message-label">
            <span
              className={
                entry.state === 'running' || entry.state === 'pending' ? 'shimmer' : undefined
              }
            >
              {entry.kind === 'system'
                ? 'RIVER PILOT'
                : entry.kind === 'question'
                  ? 'DECISION'
                  : entry.kind.toUpperCase()}
            </span>
            {entry.kind === 'system' && <DismissAlert item={entry} fail={fail} />}
          </div>
        )}
        {entry.kind === 'question' ? (
          <Recommendation value={decisionNeed ? recommendedOptions(decisionNeed) : undefined}>
            <DecisionBrief
              need={decisionNeed}
              cwd={cwd}
              references={references}
              openDocument={openDocument}
            />
            <QuestionCard
              item={entry}
              cwd={cwd}
              openDocument={openDocument}
              fail={fail}
              alwaysOpen
            />
          </Recommendation>
        ) : entry.kind === 'approval' ? (
          <p className="muted">{entry.text}</p>
        ) : (
          <div className="markdown" dir={dir}>
            <LiveTasks.Provider value={isLiveTasks}>
              <Markdown
                text={entry.text}
                at={entry.at}
                cwd={cwd}
                // River Pilot's and the agent's words link their references; a person's stay as typed.
                {...(entry.kind === 'assistant' || entry.kind === 'system' ? references : {})}
                streaming={entry.state === 'running' || entry.state === 'pending'}
                openDocument={openDocument}
              />
            </LiveTasks.Provider>
          </div>
        )}
        {totals && <p className="turn-totals">{totals}</p>}
        {!!entry.needs?.length && (
          <ul className="notification-needs" aria-label="Declared needs">
            {[
              ...new Map(
                entry.needs.map((need) => [declaredNeedId(entry.threadId, need), need]),
              ).entries(),
            ].map(([id, need]) => (
              <li key={id} data-need-id={id}>
                {withoutCitationMarkers(need.title)}
              </li>
            ))}
          </ul>
        )}
        <MessageMeta
          item={entry}
          text={entry.kind === 'question' ? questionCopyText(entry) : entry.text}
          forkAt={forkAt}
          openInReader={openInReader}
          fail={fail}
          fork={fork}
        />
      </article>
    );
  },
  (previous, next) =>
    previous.entry === next.entry &&
    previous.cwd === next.cwd &&
    previous.dir === next.dir &&
    previous.references === next.references &&
    previous.decisionNeed === next.decisionNeed &&
    previous.answerIds === next.answerIds &&
    previous.forkAt === next.forkAt &&
    previous.isConclusion === next.isConclusion &&
    previous.isLiveTasks === next.isLiveTasks &&
    previous.totals === next.totals &&
    previous.openDocument === next.openDocument &&
    previous.openInReader === next.openInReader &&
    previous.fail === next.fail &&
    previous.fork === next.fork &&
    sameAnswerLink(previous.answerLink, next.answerLink),
);

/**
 * The transcript's items with this window's sends not in it yet, so a send
 * is one row from the moment it is sent. Sends follow the items; a failed
 * one stays before the first message this window sent after it.
 */
function withSends<T extends { id: string }>(
  items: T[],
  pending: readonly PendingSend[],
): (T | Item)[] {
  const rows: (T | Item)[] = [
    ...items,
    ...pending.filter((send) => send.state !== 'failed').map((send) => send.item),
  ];
  for (const { item, state } of pending) {
    if (state !== 'failed') continue;
    const sent = sentTime(item.id) ?? Infinity;
    const later = rows.findIndex((row) => (sentTime(row.id) ?? -Infinity) > sent);
    rows.splice(later === -1 ? rows.length : later, 0, item);
  }
  return rows;
}

/** Forgets the answer this Mac held for a resolved question whose card is not drawn. */
function DeliveredAnswer({ threadId, question }: { threadId: string; question: string }) {
  const held = useAnswerState(threadId, question);
  useEffect(() => {
    settleAnswer(threadId, question);
  }, [threadId, question, held]);
  return null;
}

function PendingSendError({ send, fail }: { send: PendingSend; fail(error: unknown): void }) {
  const launchIsCommitted = useLaunchCommitted();
  return (
    <div
      className="pending-send-error"
      role="alert"
      data-unconfirmed={send.unconfirmed || undefined}
    >
      <span>
        {send.unconfirmed
          ? `Not confirmed yet: ${send.error}. It may have arrived; Retry cannot send it twice.`
          : `Not sent: ${send.error}`}
      </span>
      <button
        disabled={!launchIsCommitted}
        onClick={() => {
          void launchCommitted()
            .then(() => retrySubmission(send.item.id))
            .catch(fail);
        }}
      >
        Retry
      </button>
      <button
        onClick={() => {
          void copyText(send.item.text).catch(fail);
        }}
      >
        Copy
      </button>
      <button
        onClick={() => {
          void dismissSubmission(send.item.id).catch(fail);
        }}
      >
        Dismiss
      </button>
    </div>
  );
}

function sameSpanEntries(
  previous: CollapsedSpan['entries'],
  next: CollapsedSpan['entries'],
): boolean {
  if (previous.length !== next.length) return false;
  for (let index = 0; index < previous.length; index++) {
    const a = previous[index];
    const b = next[index];
    if (a === b) continue;
    if (a.kind !== b.kind || a.id !== b.id) return false;
    if (a.kind === 'work' && b.kind === 'work') {
      if (
        a.continuing !== b.continuing ||
        a.compactionsBefore !== b.compactionsBefore ||
        a.items.length !== b.items.length ||
        !a.items.every((item, itemIndex) => item === b.items[itemIndex])
      )
        return false;
    } else if (a.kind === 'peers' && b.kind === 'peers') {
      if (
        a.items.length !== b.items.length ||
        !a.items.every((item, itemIndex) => item === b.items[itemIndex])
      )
        return false;
    } else {
      return false;
    }
  }
  return true;
}

function CollapsedEntry({
  entry,
  cwd,
  references,
  liveTasks,
  openDocument,
  fail,
  fork,
}: {
  entry: Item | PeerRow;
  cwd: string;
  references: ReferenceRepositories;
  liveTasks?: string;
  openDocument(document: string): void;
  fail: ThreadProps['fail'];
  fork: ThreadProps['fork'];
}) {
  const dir = chatDir(useContext(ChatTextDirection));
  if (entry.kind === 'peers') {
    return <PeerMessage row={entry} cwd={cwd} openDocument={openDocument} fail={fail} />;
  }
  if (entry.kind === 'user' && interruptedSince(entry)) {
    return (
      <NoticeMessage
        item={entry}
        cwd={cwd}
        openDocument={openDocument}
        dismiss={false}
        fail={fail}
        fork={fork}
      />
    );
  }
  if (peerExchange(entry)) {
    return (
      <PeerExchange item={entry} cwd={cwd} openDocument={openDocument} fail={fail} fork={fork} />
    );
  }
  if (entry.kind === 'user' || entry.kind === 'peer') {
    return (
      <UserMessage item={entry} cwd={cwd} openDocument={openDocument} fail={fail} fork={fork} />
    );
  }
  if (entry.kind === 'tool' && CREATED_DOCUMENTS[entry.tool?.name ?? '']) {
    return (
      <article className="message" data-item-id={entry.id}>
        <CreatedPlan item={entry} openDocument={openDocument} />
        <MessageMeta item={entry} fail={fail} fork={fork} />
      </article>
    );
  }
  return (
    <article
      id={`message-${entry.id}`}
      data-item-id={entry.id}
      data-rememberable={rememberable(entry) || undefined}
      tabIndex={-1}
      className={`message ${entry.kind}`}
      data-live-tasks={entry.id === liveTasks || undefined}
    >
      {entry.kind !== 'assistant' && (
        <div className="message-label">
          <span
            className={
              entry.state === 'running' || entry.state === 'pending' ? 'shimmer' : undefined
            }
          >
            {entry.kind === 'system' ? 'RIVER PILOT' : entry.kind.toUpperCase()}
          </span>
        </div>
      )}
      <div className="markdown" dir={dir}>
        <LiveTasks.Provider value={entry.id === liveTasks}>
          <Markdown
            text={entry.text}
            at={entry.at}
            cwd={cwd}
            {...(entry.kind === 'assistant' || entry.kind === 'system' ? references : {})}
            streaming={entry.state === 'running' || entry.state === 'pending'}
            openDocument={openDocument}
          />
        </LiveTasks.Provider>
      </div>
      <MessageMeta item={entry} text={entry.text} fail={fail} fork={fork} />
    </article>
  );
}

/** Reads the items of a span of work read from `turns` rows when it opens (`Transcript`'s `loadSpan`). */
const LoadSpan = createContext<((from: number, through?: number) => void) | undefined>(undefined);

/**
 * Whether the items of the work holding seq `seq` were read: a span of
 * `spans` covers it, or no work entry of `turns`, when given, does.
 */
function spanRead(
  spans: ReadonlyMap<number, number> | undefined,
  turns: readonly TurnEntry[] | undefined,
  seq: number,
): boolean {
  for (const [from, through] of spans ?? []) if (from <= seq && seq <= through) return true;
  return (
    !!turns &&
    !turns.some((entry) => entry.kind === 'work' && entry.seq <= seq && seq <= entry.through)
  );
}

/**
 * The seq of item `id` of a thread shown from its rows, read from its host:
 * undefined while unread or with no `id`, null when the host has no such item.
 */
function useRowAnchor(
  transcripts: TranscriptCache,
  threadId: string,
  id: string | undefined,
): number | null | undefined {
  const [found, setFound] = useState<{ id: string; seq: number | null }>();
  useEffect(() => {
    if (!id) return;
    let current = true;
    transcripts.item(threadId, id).then(
      (seq) => current && setFound({ id, seq: seq ?? null }),
      (error: unknown) => {
        console.debug('Could not find a transcript item', id, error);
        if (current) setFound({ id, seq: null });
      },
    );
    return () => {
      current = false;
    };
  }, [transcripts, threadId, id]);
  return id && found?.id === id ? found.seq : undefined;
}

type OpenedPreviews = Map<string, { seq: number; through: number }>;

/** The items of each turns-preview span left open in this transcript, by its first item: each loaded span holding one opens. */
const OpenedPreviews = createContext<OpenedPreviews>(new Map());

function openedPreview(opened: OpenedPreviews, item: Item) {
  if (opened.has(item.id)) return item.id;
  if (item.seq === undefined) return;
  for (const [id, { seq, through }] of opened)
    if (item.seq >= seq && item.seq <= through) return id;
}

/** What an active span's header says it is doing: its latest call's heading, or that call's name. */
function currentAction(
  span: CollapsedSpan,
  titles: Record<string, string>,
): { id: string; parts: LinePart[] } | undefined {
  if (!span.lastCall)
    return span.lastTool ? { id: span.lastTool, parts: [{ text: span.lastTool }] } : undefined;
  const { verb, object } = toolHeading(span.lastCall, titles);
  const id = span.lastCall.id;
  if (!object) return { id, parts: [{ text: verb }] };
  const objectPart = { text: object, className: 'current-action-object' };
  if (!verb) return { id, parts: [objectPart] };
  return {
    id,
    parts: [{ text: verb }, { text: ' · ', className: 'current-action-separator' }, objectPart],
  };
}

const CollapsedUpdates = memo(
  function CollapsedUpdates({
    span,
    cwd,
    references,
    liveTasks,
    openDocument,
    fail,
    fork,
  }: {
    span: CollapsedSpan;
    cwd: string;
    references: ReferenceRepositories;
    liveTasks?: string;
    openDocument(document: string): void;
    fail: ThreadProps['fail'];
    fork: ThreadProps['fork'];
  }) {
    const [expanded, setExpanded] = useState(false);
    const element = useRef<HTMLDetailsElement>(null);
    useOpenMotion(element, expanded);
    const silent = useContext(OwnerSilent);
    const now = useNow(span.active);
    const end = span.active ? now : Date.parse(span.endAt ?? '');
    const elapsed = span.startAt ? formatDuration(Math.max(0, end - Date.parse(span.startAt))) : '';
    const items = span.entries.flatMap((entry) =>
      entry.kind === 'work' || entry.kind === 'peers' ? entry.items : [entry],
    );
    // Finished work says what it did; nothing is counted while any of it runs.
    const unfinished = items.some((item) => item.state === 'running' || item.state === 'pending');
    const done = span.active || unfinished ? '' : workDone(items);
    const titles = useContext(ThreadTitles);
    const heading = span.active ? currentAction(span, titles) : undefined;
    const openedPreviews = useContext(OpenedPreviews);
    const loadSpan = useContext(LoadSpan);
    if (!expanded && items.some((item) => openedPreview(openedPreviews, item))) setExpanded(true);
    const unread = expanded && !span.entries.length ? span.seqs : undefined;
    const [unreadFrom, unreadThrough] = [unread?.seq, unread?.through];
    const readTo = span.readTo;
    useEffect(() => {
      if (unreadFrom === undefined) return;
      loadSpan?.(unreadFrom, span.active ? readTo : unreadThrough);
    }, [unreadFrom, unreadThrough, span.active, readTo, loadSpan]);
    useEffect(() => {
      if (!expanded) return;
      for (const item of items) {
        const id = openedPreview(openedPreviews, item);
        if (id) openedPreviews.delete(id);
      }
    });
    return (
      <>
        <details
          ref={element}
          className="message trace work-block collapsed-updates"
          data-item-id={items[0]?.id ?? span.itemId}
          data-scroll-items={items.map((item) => item.id).join(' ')}
          data-running-calls={
            [
              ...items
                .filter(
                  (item) =>
                    item.kind === 'tool' && (item.state === 'running' || item.state === 'pending'),
                )
                .map((item) => item.id),
              ...(span.runningCalls ?? []),
            ].join(' ') || undefined
          }
          data-complete="true"
          data-active={span.active || undefined}
          open={expanded}
          onToggle={(event) => {
            const { open } = event.currentTarget;
            if (span.itemId && span.seqs) {
              if (open) openedPreviews.set(span.itemId, span.seqs);
              else openedPreviews.delete(span.itemId);
            }
            setExpanded(open);
          }}
        >
          <summary title={localTimestamp(span.startAt)} onClick={closeWithMotion}>
            <span>
              {span.events > 0 && `${span.events} ${span.events === 1 ? 'event' : 'events'}`}
              {span.active ? (
                <>
                  {span.events > 0 && ' · '}
                  {silent ? (
                    <span className="owner-silent">not responding</span>
                  ) : (
                    <span className="shimmer">
                      {span.events ? 'Working' : 'Thinking'}
                      {elapsed ? ` ${elapsed}` : ''}
                    </span>
                  )}
                  {heading && (
                    <>
                      {' · '}
                      <ActionLine id={heading.id} parts={heading.parts} />
                    </>
                  )}
                </>
              ) : (
                <>
                  {span.events === 0 && 'Thought'}
                  {elapsed && `${span.events ? ' · Worked' : ''} for ${elapsed}`}
                </>
              )}
              {done && ` · ${done}`}
            </span>
          </summary>
          {expanded && (
            <div className="work-content">
              {!span.entries.length && <p role="status">Loading events…</p>}
              {span.entries.map((entry) =>
                entry.kind === 'work' ? (
                  <WorkContent key={entry.id} run={entry} />
                ) : (
                  <CollapsedEntry
                    key={entry.id}
                    entry={entry}
                    cwd={cwd}
                    references={references}
                    liveTasks={liveTasks}
                    openDocument={openDocument}
                    fail={fail}
                    fork={fork}
                  />
                ),
              )}
              {span.entries.length > 0 && (
                <button
                  type="button"
                  className="work-close"
                  aria-label="Close"
                  title="Close"
                  onClick={() => {
                    const summary = element.current?.querySelector<HTMLElement>(':scope > summary');
                    // Its heading comes into view first and stays put while the work under it
                    // folds, so closing a tall block does not land the reader in later messages.
                    summary?.scrollIntoView({ block: 'nearest' });
                    summary?.click();
                  }}
                >
                  <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                    <path
                      d="m3.5 10 4.5-4.5 4.5 4.5"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>
              )}
            </div>
          )}
        </details>
        {/* Videos stay in sight while the work is folded. */}
        <TurnImages items={items} videos={span.videos} />
      </>
    );
  },
  (previous, next) =>
    previous.cwd === next.cwd &&
    previous.openDocument === next.openDocument &&
    previous.fail === next.fail &&
    previous.fork === next.fork &&
    previous.references === next.references &&
    previous.liveTasks === next.liveTasks &&
    (previous.span === next.span ||
      (previous.span.id === next.span.id &&
        previous.span.events === next.span.events &&
        previous.span.active === next.span.active &&
        previous.span.startAt === next.span.startAt &&
        previous.span.endAt === next.span.endAt &&
        previous.span.lastTool === next.span.lastTool &&
        previous.span.lastCall === next.span.lastCall &&
        previous.span.itemId === next.span.itemId &&
        previous.span.seqs?.seq === next.span.seqs?.seq &&
        previous.span.seqs?.through === next.span.seqs?.through &&
        previous.span.videos?.length === next.span.videos?.length &&
        previous.span.runningCalls?.join(' ') === next.span.runningCalls?.join(' ') &&
        previous.span.readTo === next.span.readTo &&
        sameSpanEntries(previous.span.entries, next.span.entries))),
);

const NoticeMessage = memo(function NoticeMessage({
  item,
  cwd,
  openDocument,
  dismiss,
  retry = false,
  recovery,
  fail,
  fork,
}: {
  item: Item;
  cwd: string;
  openDocument(document: string): void;
  dismiss: boolean;
  retry?: boolean;
  recovery?: RecoverySource;
  fail: ThreadProps['fail'];
  fork: ThreadProps['fork'];
}) {
  const [expanded, setExpanded] = useState(false);
  const elapsed = Date.parse(item.at ?? '') - Date.parse(interruptedSince(item) ?? '');
  const duration = Number.isFinite(elapsed) ? formatDuration(Math.max(0, elapsed)) : '';
  const error = item.kind === 'error' ? parseError(item.text) : undefined;
  // While River Pilot has no model it can use, an error setting one up answers
  // points at that setup.
  const setup = useContext(ProviderSetup);
  const dir = chatDir(useContext(ChatTextDirection));
  return (
    <article className={`message ${error ? 'error' : 'recovery'}`} data-item-id={item.id}>
      <details className="trace" onToggle={(event) => setExpanded(event.currentTarget.open)}>
        <summary>
          <span>{error ? 'Error' : `Resumed${duration ? ` after ~${duration}` : ''}`}</span>
          {error && <span className="error-headline">{error.headline}</span>}
          {error && setup.needed && setupError(item.text) && (
            <button
              type="button"
              className="error-setup"
              onClick={(event) => {
                event.preventDefault();
                setup.open();
              }}
            >
              Set up a provider
            </button>
          )}
          {retry && <RetryTurn threadId={item.threadId} fail={fail} />}
          {dismiss && <DismissAlert item={item} fail={fail} />}
        </summary>
        {expanded && (
          <>
            {error ? (
              <pre className="error-detail">{error.detail}</pre>
            ) : (
              <div className="markdown" dir={dir}>
                <Markdown text={item.text} at={item.at} cwd={cwd} openDocument={openDocument} />
              </div>
            )}
            <MessageAttachments attachments={item.attachments ?? []} fail={fail} />
          </>
        )}
      </details>
      {recovery && (
        <InlineRecovery
          source={recovery}
          text={item.text}
          openProviders={setup.open}
          openBilling={setup.openBilling}
          fail={fail}
        />
      )}
      {expanded && <MessageMeta item={item} fail={fail} fork={fork} />}
    </article>
  );
});

type ErrorBody = { message?: unknown; error?: { message?: unknown } | null };

function parseError(text: string) {
  // A service's own words lead, a blank line ahead of the detail: they are
  // the headline, whatever the detail holds.
  const [lead, ...detail] = text.trim().split(/\n\s*\n/);
  if (detail.length && !lead.includes('{'))
    return { headline: firstLine(lead), detail: text.trim() };
  const brace = text.indexOf('{');
  const body = brace < 0 ? undefined : parseErrorBody(text.slice(brace));
  if (!body) return { headline: firstLine(text), detail: text.trim() };
  const prefix = text.slice(0, brace).trim();
  const message = body.error?.message ?? body.message;
  const summary = typeof message === 'string' ? firstLine(message) : '';
  const label = prefix.replace(/:$/, '');
  return {
    headline: summary ? (label ? `${label}: ${summary}` : summary) : firstLine(text),
    detail: [prefix, JSON.stringify(body, null, 2)].filter(Boolean).join('\n'),
  };
}

function parseErrorBody(text: string): ErrorBody | undefined {
  try {
    const body: unknown = JSON.parse(text);
    return typeof body === 'object' && body !== null ? body : undefined;
  } catch {
    return undefined;
  }
}

function firstLine(text: string) {
  return (
    text
      .split('\n')
      .map((line) => line.trim())
      .find(Boolean) ?? ''
  );
}

function DismissAlert({ item, fail }: { item: Item; fail(error: unknown): void }) {
  const actions = useContext(Actions);
  const [pending, setPending] = useState(false);
  const dismiss = async () => {
    setPending(true);
    try {
      await actions.act({
        action: item.kind === 'error' ? 'dismiss_error' : 'dismiss_alert',
        id: item.threadId,
        item: item.id,
      });
    } catch (error) {
      setPending(false);
      fail(error);
    }
  };
  return (
    <button
      type="button"
      className="dismiss-alert"
      aria-label={item.kind === 'error' ? 'Dismiss error' : 'Dismiss alert'}
      disabled={pending}
      aria-busy={pending}
      onClick={() => {
        void dismiss();
      }}
    >
      {pending ? 'Dismissing…' : 'Dismiss'}
    </button>
  );
}

/**
 * Heads a `notify_user` message that answers what the user typed while the
 * thread worked. It quotes the question only when other messages separate
 * the two; the quote scrolls back to it.
 */
/** Goes to the question an answer answers: from the answer's label, or its Reply to question. */
function showAnsweredQuestion(show: () => void) {
  show();
}

function AnswerLabel({ link }: { link: AnswerLink }) {
  const show = useContext(ShowTranscriptItem);
  const { question } = link;
  const target = question?.id ?? link.answer.answers;
  return (
    <div className="answer-label">
      <span>
        <span aria-hidden="true">↳</span> Answer
      </span>
      {target && !link.adjacent && (
        <button
          type="button"
          className="answer-quote"
          title={question?.text}
          onClick={(event) => {
            const from = event.currentTarget;
            showAnsweredQuestion(() => show(from, target));
          }}
        >
          {question ? `“${question.text.replace(/\s+/g, ' ').trim()}”` : 'Show question'}{' '}
          <span aria-hidden="true">↑</span>
        </button>
      )}
    </div>
  );
}

/** Resolves a `brief:<id>` page-reply chip to the brief's title without fetching the index for non-brief rows. */
function BriefReplyLabel({ id, fallback }: { id: string; fallback: string }) {
  const brief = usePlanReference(id);
  return <>{brief?.title || fallback}</>;
}

export const UserMessage = memo(function UserMessage({
  item,
  question,
  standalone = false,
  unwritten = false,
  answeredBy,
  receipt,
  sendState,
  cwd,
  openDocument,
  fail,
  fork,
}: {
  item: Item;
  question?: Item;
  /** The answer's question shows nowhere else in the transcript: this row stands for it too. */
  standalone?: boolean;
  /** The host has not written this answer's row yet: a reading position on it is saved as its question's. */
  unwritten?: boolean;
  /** The agent's answer to this message, when other messages separate the two. */
  answeredBy?: Item;
  receipt?: Receipt;
  /** Set while the message is a send not yet in the transcript. */
  sendState?: PendingSend['state'];
  cwd?: string;
  openDocument?(path: string): void;
  fail(error: unknown): void;
  fork?: ThreadProps['fork'];
}) {
  const show = useContext(ShowTranscriptItem);
  const dir = chatDir(useContext(ChatTextDirection));
  const references = useContext(ThreadRepositories);
  const message = messageOf(item);
  const pageReply = message.type === 'text' ? message.page : undefined;
  const briefReplyId = pageReply ? briefIdFromPagePath(pageReply.path) : undefined;
  const pageReplyName = pageReply
    ? (pageReply.path.split(/[\\/]/).filter(Boolean).pop() ?? pageReply.path)
    : undefined;
  const selfHost = useSelfHost();
  /** Opens the page a reply came from on the machine it recorded, whatever thread asks. */
  const openPageSource = (page: NonNullable<typeof pageReply>) => {
    const source = pageReplySource(page, selfHost, item.threadId);
    if ('machine' in source)
      window.dispatchEvent(new CustomEvent(OPEN_MACHINE_FILE, { detail: source.machine }));
    else openDocument?.(source.workspace);
  };
  const isAnswer = !!question || message.type === 'answer';
  const body = userMessageText(item, question);
  const planBuild = planBuildMessage(item, question);
  const answers = isAnswer
    ? answeredQuestions(item, question).filter((entry) => entry.answer)
    : undefined;
  const formNote = isAnswer ? answerNote(item, question) : undefined;
  const [expanded, setExpanded] = useState(false);
  const [hiddenLines, setHiddenLines] = useState(0);
  const text = useRef<HTMLDivElement>(null);
  const chip = !!answers?.length;
  // Find shows a match in the folded lines by unfolding the message at once,
  // so it can scroll to the match's new place before the event returns.
  useEffect(() => {
    const element = text.current;
    if (!element) return;
    const unfold = () => flushSync(() => setExpanded(true));
    element.addEventListener(FIND_REVEAL, unfold);
    return () => element.removeEventListener(FIND_REVEAL, unfold);
  }, [chip]);
  useLayoutEffect(() => {
    const element = text.current;
    if (!element) return;
    const measure = () => {
      if (element.scrollHeight <= element.clientHeight + 2) {
        setHiddenLines(0);
        return;
      }
      const range = document.createRange();
      range.selectNodeContents(element);
      const bottom = element.getBoundingClientRect().bottom;
      const hidden = new Set<number>();
      for (const rect of range.getClientRects()) {
        if (rect.bottom > bottom + 1) hidden.add(rect.top);
      }
      setHiddenLines(hidden.size);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const child of element.children) observer.observe(child);
    return () => observer.disconnect();
  }, [body, expanded]);
  const textBody = planBuild ? planBuild.body : body;
  const showBubble =
    Boolean(textBody.trim()) ||
    Boolean(answers?.length) ||
    Boolean(planBuild?.tasks.length) ||
    Boolean(pageReply) ||
    Boolean(isAnswer && !standalone) ||
    Boolean(answeredBy) ||
    !item.attachments?.length;
  const isExternalSender = Boolean(item.from && externalSenderName(item.from));
  return (
    <article
      className={`message ${item.from ? 'peer' : 'user'}${answers?.length ? ' answer' : ''}${sendState ? ' pending-submission' : ''}`}
      data-item-id={item.id}
      data-anchor-id={unwritten ? question?.id : undefined}
      data-answer-ids={standalone ? question?.id : undefined}
      tabIndex={-1}
      data-pending-id={sendState && item.id}
      data-send-state={sendState}
      data-rememberable={rememberable(item) || undefined}
    >
      {item.from && (
        <div className="message-from">
          From <PeerSender id={item.from} />
        </div>
      )}
      {showBubble && (
        <div className={`bubble ${expanded ? 'expanded' : ''} ${hiddenLines > 0 ? 'clipped' : ''}`}>
          {isAnswer && !standalone && (
            <button
              type="button"
              className="message-reference question-reference"
              title={question?.text}
              disabled={!question}
              onClick={() =>
                showAnsweredQuestion(() => {
                  const target = document.getElementById(`message-${question?.id}`);
                  target?.scrollIntoView({ block: 'center' });
                  target?.focus({ preventScroll: true });
                })
              }
            >
              <span aria-hidden="true">↩</span> Reply to question
            </button>
          )}
          {pageReply && (
            <button
              type="button"
              className="message-reference page-reply-reference"
              title={
                briefReplyId
                  ? `Brief reply (${pageReply.sha256.slice(0, 12)})`
                  : `${pageReply.path} (${pageReply.sha256.slice(0, 12)})`
              }
              disabled={!pageReply.host && !openDocument}
              onClick={() => {
                openPageSource(pageReply);
              }}
            >
              From{' '}
              {briefReplyId ? (
                <BriefReplyLabel id={briefReplyId} fallback="brief" />
              ) : (
                pageReplyName
              )}
            </button>
          )}
          {answers?.length ? (
            <div className="user-text answer-chip" ref={text} data-find-reveal="">
              {answers.map((entry) => (
                <div key={entry.id} className="answer-row">
                  <div className="answer-question markdown" dir={dir}>
                    <Markdown
                      text={entry.question}
                      at={item.at}
                      cwd={cwd}
                      {...references}
                      openDocument={openDocument}
                    />
                  </div>
                  <span className="answer-value" dir={dir}>
                    {entry.answer?.skipped
                      ? 'Skipped'
                      : [...(entry.answer?.selected ?? []), entry.answer?.text ?? '']
                          .filter((part) => part.trim())
                          .join(' · ')}
                  </span>
                </div>
              ))}
              {formNote && (
                <div className="answer-row answer-note">
                  <span className="answer-value" dir={dir}>
                    {noteLine(formNote)}
                  </span>
                </div>
              )}
            </div>
          ) : (
            <div className="user-text markdown" dir={dir} ref={text} data-find-reveal="">
              {isExternalSender ? (
                <Files value={externalFiles}>
                  <FileThread value={undefined}>
                    <Markdown text={textBody} at={item.at} breaks />
                  </FileThread>
                </Files>
              ) : (
                <Markdown
                  text={textBody}
                  at={item.at}
                  breaks
                  cwd={cwd}
                  openDocument={openDocument}
                />
              )}
              {planBuild && <PlanTasks tasks={planBuild.tasks} />}
            </div>
          )}
          {pageReply?.data !== undefined && (
            <details className="page-reply-data">
              <summary>Structured data</summary>
              <pre>{JSON.stringify(pageReply.data, null, 2)}</pre>
            </details>
          )}
          {(hiddenLines > 0 || expanded) && (
            <button
              type="button"
              className="show-more"
              aria-expanded={expanded}
              onClick={() => {
                setExpanded((open) => !open);
              }}
            >
              {expanded
                ? 'Show less'
                : `Show more · ${hiddenLines} hidden ${hiddenLines === 1 ? 'line' : 'lines'}`}{' '}
              <Chevron />
            </button>
          )}
          {answeredBy && (
            <button
              type="button"
              className="answered-link"
              onClick={(event) => {
                show(event.currentTarget, answeredBy.id);
              }}
            >
              <span aria-hidden="true">↳</span> Answered
              {answeredBy.at && <> · {localTimestamp(answeredBy.at, 'time')}</>}{' '}
              <span aria-hidden="true">↓</span>
            </button>
          )}
        </div>
      )}
      <MessageAttachments attachments={item.attachments ?? []} fail={fail} />
      <MessageMeta
        item={item}
        text={body}
        fail={fail}
        fork={fork}
        mark={<DeliveryMark receipt={receipt} sentAt={item.at} />}
      />
    </article>
  );
});

function Chevron() {
  return (
    <svg className="chevron" viewBox="0 0 10 10" width="9" height="9" aria-hidden="true">
      <path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}
