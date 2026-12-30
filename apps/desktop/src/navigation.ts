import { createContext } from 'react';
import { isDestination, type Destination } from './destinations';
import { flushAllPlanDrafts } from './planDrafts';
import { readJsonArray, readJsonObject } from './storageJson';
import { readTranscriptAnchor } from './transcriptAnchor';
import type { ActivityEvent, Thread } from './types';
import {
  loadWorkspace,
  restorableTab,
  retiredTab,
  type WorkspaceState,
  type WorkspaceTab,
} from './workspace';

export type Location = {
  thread?: string;
  item?: string;
  need?: string;
  latest?: boolean;
  document?: WorkspaceTab;
  warpFilter?: string;
  /** The destination the main pane shows in place of the conversation. */
  destination?: Destination;
  statusEvent?: ActivityEvent;
};

export type NavigationView = {
  documentTitle?: string;
  status?: {
    id?: string;
    offset: number;
    top: number;
    height?: number;
    needsTop: number;
    pinned?: boolean;
  };
  /**
   * Where the conversation was being read: null at its latest, `item` with the place's own item
   * still on screen, and left out where no conversation showed.
   */
  chat?: NonNullable<Thread['scrollAnchor']> | 'item' | null;
  /** The conversation was in front, not under a tab or a sheet. */
  chatFront?: boolean;
};
export type NavigationEntry = { location: Location; title?: string; view?: NavigationView };
export type NavigationState = {
  back: NavigationEntry[];
  current: NavigationEntry;
  forward: NavigationEntry[];
};
export type NavigationDirection = 'back' | 'forward';
export type NavigateOptions = {
  replace?: boolean;
  title?: string;
  /**
   * Brings up a document no one asked for just now, such as the one a thread's agent opened
   * while the thread was off screen: it comes in front in the thread's workspace pane without
   * opening the pane beside the chat, so arriving at a thread never opens a pane the user
   * closed.
   */
  quiet?: boolean;
  /** The user opened the document itself, so a file may take the cursor. */
  opened?: boolean;
};
/** Told of each move: by `navigate`, with its options; by history, with none. */
export type NavigationListener = (options?: NavigateOptions) => void;
export const NAVIGATION_KEY = 'river-pilot-navigation';
export const NAVIGATION_LIMIT = 200;

/** Whether `a` and `b` are the same place. */
export const samePlace = (a: Location, b: Location) => locationKey(a) === locationKey(b);

function locationKey(location: Location): string {
  const tab = location.document;
  return JSON.stringify([
    location.thread,
    location.item,
    location.need,
    location.latest ?? false,
    tab?.id,
    tab?.kind,
    tab?.kind === 'briefs' ? tab.briefId : undefined,
    tab && 'threadId' in tab ? tab.threadId : undefined,
    tab && 'path' in tab ? tab.path : undefined,
    tab && 'cwd' in tab ? tab.cwd : undefined,
    tab?.kind === 'file' ? [tab.location?.line, tab.location?.column] : undefined,
    location.warpFilter,
    location.destination,
    location.statusEvent?.id,
  ]);
}

export function createNavigation(
  initial: Location,
  storage: Pick<Storage, 'getItem' | 'setItem'>,
  capture: (location: Location) => NavigationView = () => ({}),
) {
  const parsed = readJsonObject(storage, NAVIGATION_KEY);
  const validEntry = (value: unknown): value is NavigationEntry =>
    value !== null &&
    typeof value === 'object' &&
    typeof (value as Partial<NavigationEntry>).location === 'object' &&
    (value as Partial<NavigationEntry>).location !== null;
  const restored =
    parsed &&
    validEntry(parsed.current) &&
    Array.isArray(parsed.back) &&
    Array.isArray(parsed.forward)
      ? ({
          back: parsed.back.filter(validEntry),
          current: parsed.current,
          forward: parsed.forward.filter(validEntry),
        } satisfies NavigationState)
      : undefined;
  let state: NavigationState = restored ?? {
    back: [],
    current: { location: initial },
    forward: [],
  };
  if (restored) {
    for (const entry of [state.current, ...state.back, ...state.forward]) {
      // A session saved before destinations marked the work log, now History, this way.
      const { activity, ...location } = entry.location as Location & { activity?: boolean };
      entry.location = activity ? { ...location, destination: 'history' } : location;
      // A page since removed (the Overview): the place falls back to its conversation.
      if (!isDestination(entry.location.destination)) delete entry.location.destination;
      const document = entry.location.document;
      // The pane's retired PRs view is the sidebar's Pull requests page.
      if (document && retiredTab(document)) {
        delete entry.location.document;
        entry.location.destination ??= 'prs';
      } else if (document && !restorableTab(document)) {
        delete entry.location.document;
      }
    }
    if (state.current.location.document?.kind === 'file')
      delete state.current.location.document.location;
  }
  const listeners = new Set<NavigationListener>();
  let move = 0;
  let opened = false;
  const persist = () => storage.setItem(NAVIGATION_KEY, JSON.stringify(state));
  const checkpoint = () => {
    const view = capture(state.current.location);
    if (view.chat !== undefined || state.current.view?.chat === undefined)
      return { ...state.current, view };
    // Behind a page, or still loading, the conversation keeps the place it had.
    const { chat, chatFront } = state.current.view;
    return { ...state.current, view: { ...view, chat, chatFront } };
  };
  const publish = (options?: NavigateOptions) => {
    flushAllPlanDrafts();
    persist();
    listeners.forEach((listener) => listener(options));
  };
  /** Where in `state[direction]` a step lands, or -1: see `next`. */
  const landing = (direction: NavigationDirection, skip?: (location: Location) => boolean) =>
    state[direction].findLastIndex(
      ({ location }) => !samePlace(location, state.current.location) && !skip?.(location),
    );
  return {
    getState: () => state,
    /** Increments only when the current history entry actually moves (never on `amend` or `save`). */
    getMove: () => move,
    /**
     * Whether the user opened the current place's document itself, or an agent did in the thread
     * on screen. It came along otherwise: with its thread, or by Back or Forward.
     */
    opened: () => opened,
    subscribe(listener: NavigationListener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    navigate(location: Location, options: NavigateOptions = {}) {
      if (options.opened) opened = true;
      if (samePlace(location, state.current.location)) return;
      const previous = checkpoint();
      const keepStatusView =
        previous.location.document?.kind === 'needs' &&
        location.document?.kind === 'needs' &&
        previous.location.thread !== location.thread &&
        !location.statusEvent;
      state = {
        back: options.replace
          ? state.back
          : [...state.back, previous].slice(-(NAVIGATION_LIMIT - 1)),
        current: {
          location,
          title: options.title,
          ...(keepStatusView
            ? { view: { ...previous.view, chat: undefined, chatFront: undefined } }
            : {}),
        },
        forward: options.replace ? state.forward : [],
      };
      move += 1;
      opened = !!options.opened;
      publish(options);
    },
    /**
     * Brings what the current entry says of its own place up to date, such as the address of
     * the browser tab it shows. The place is the same one, so nothing moves and no one is told.
     */
    amend(location: Location) {
      if (!samePlace(location, state.current.location)) return;
      // The entry stays the one it is: what waits on this place to still be current, such as
      // a file being opened, compares entries.
      state.current.location = location;
      persist();
    },
    /**
     * The place a step back or forward goes to, if any. A place that is the one on screen, as
     * after another place was replaced by it, is passed over, and so is one `skip` names.
     */
    next(
      direction: NavigationDirection,
      skip?: (location: Location) => boolean,
    ): NavigationEntry | undefined {
      const at = landing(direction, skip);
      return at < 0 ? undefined : state[direction][at];
    },
    /** The places there are to go to, nearest first, each once however often it was visited. */
    places(direction: NavigationDirection, skip?: (location: Location) => boolean) {
      const seen = new Set([locationKey(state.current.location)]);
      return state[direction].toReversed().filter(({ location }) => {
        const key = locationKey(location);
        if (seen.has(key) || skip?.(location)) return false;
        seen.add(key);
        return true;
      });
    },
    /** Goes to `next`, or to `to` among the `places`; whether there was a place to go to. */
    go(
      direction: NavigationDirection,
      skip?: (location: Location) => boolean,
      to?: NavigationEntry,
    ) {
      const at = to ? state[direction].lastIndexOf(to) : landing(direction, skip);
      if (at < 0 || (to && skip?.(to.location))) return false;
      const entries = state[direction];
      const opposite = direction === 'back' ? 'forward' : 'back';
      // The places passed over keep their order on the other side.
      const left = [checkpoint(), ...entries.slice(at + 1).reverse()];
      state = {
        ...state,
        [direction]: entries.slice(0, at),
        current: entries[at],
        [opposite]: [...state[opposite], ...left],
      };
      move += 1;
      opened = false;
      publish();
      return true;
    },
    save() {
      state = { ...state, current: checkpoint() };
      persist();
    },
  };
}

export type Navigation = ReturnType<typeof createNavigation>;
export const NavigationContext = createContext<
  | {
      history: Navigation;
      entry: NavigationEntry;
    }
  | undefined
>(undefined);

export function captureNavigationView({ item }: Location): NavigationView {
  const activeTab = document.querySelector('.document-pane [role="tab"][aria-selected="true"]');
  const panelId = activeTab?.getAttribute('aria-controls');
  const briefTitle =
    panelId === 'panel-briefs'
      ? document.getElementById(panelId)?.querySelector('.brief-bar-title')?.textContent
      : undefined;
  const documentTitle = briefTitle || activeTab?.textContent || undefined;
  const chat = chatPlace(item);
  const history = document.querySelector<HTMLElement>(
    '.workspace-panel:not([hidden]) .status-history',
  );
  if (!history) return { documentTitle, ...chat };
  const top = history.getBoundingClientRect().top;
  const row = [...history.querySelectorAll<HTMLElement>('[data-status-id]')].find(
    (element) => element.getBoundingClientRect().bottom > top,
  );
  return {
    documentTitle,
    ...chat,
    status: {
      id: row?.dataset.statusId,
      offset: row ? row.getBoundingClientRect().top - top : 0,
      top: history.scrollTop,
      height: history.clientHeight,
      pinned: history.scrollHeight - history.scrollTop - history.clientHeight <= 2,
      needsTop:
        document.querySelector('.workspace-panel:not([hidden]) .status-needs')?.scrollTop ?? 0,
    },
  };
}

/** Where the focused conversation is being read, and whether it is in front; nothing without one. */
function chatPlace(item?: string): Pick<NavigationView, 'chat' | 'chatFront'> {
  const messages = document.querySelector<HTMLElement>(
    '.thread-pane[data-focused] .messages[data-history-loaded="true"]',
  );
  const content = messages?.querySelector<HTMLElement>('.messages-content');
  if (!messages?.clientHeight || !content) return {};
  const { top, bottom } = messages.getBoundingClientRect();
  const shown =
    !!item &&
    [...messages.querySelectorAll<HTMLElement>('[data-item-id], [data-call-id]')].some(
      (element) => {
        // A group of calls goes by the ID of its first, which its own row has too.
        const { itemId, callId, scrollItems } = element.dataset;
        if (callId !== item && (itemId !== item || scrollItems)) return false;
        const box = element.getBoundingClientRect();
        return box.height > 0 && box.bottom > top && box.top < bottom;
      },
    );
  return {
    chat: shown
      ? 'item'
      : 'atLatest' in messages.dataset
        ? null
        : readTranscriptAnchor(messages, content),
    chatFront: !messages.closest('[inert], .app[data-sheet="workspace"]'),
  };
}

export function savedThreadLocation(thread: string): Location {
  const key = thread || 'empty';
  const saved = localStorage.getItem(`river-pilot-workspace-${key}`);
  const workspace = loadWorkspace(key, saved);
  const document = workspace.tabs.find((tab) => tab.id === workspace.active);
  return {
    thread: thread || undefined,
    document: document && restorableTab(document) ? document : undefined,
  };
}

export const GLOBAL_VIEWS_CLEARED_KEY = 'river-pilot-global-views-cleared';

/**
 * Removes Status board and Daily tabs, once per host, from the saved workspace
 * of every thread `host` lists that does not act for the user. Workspaces of
 * threads `host` does not list are left alone. Returns whether it ran.
 */
export function clearLeakedGlobalViews(
  host: string,
  threads: readonly { id: string; delegate?: boolean }[],
) {
  const cleared = readJsonArray(localStorage, GLOBAL_VIEWS_CLEARED_KEY).filter(
    (entry): entry is string => typeof entry === 'string',
  );
  if (cleared.includes(host)) return false;
  for (const thread of threads) {
    if (thread.delegate) continue;
    const key = `river-pilot-workspace-${thread.id}`;
    const workspace = readJsonObject(localStorage, key) as Partial<WorkspaceState> | undefined;
    if (!workspace || !Array.isArray(workspace.tabs)) continue;
    const tabs = workspace.tabs.filter(
      (tab): tab is WorkspaceTab =>
        Boolean(tab) && typeof tab === 'object' && tab.kind !== 'needs' && tab.kind !== 'daily',
    );
    if (tabs.length === workspace.tabs.length) continue;
    const active =
      typeof workspace.active === 'string' && tabs.some((tab) => tab.id === workspace.active)
        ? workspace.active
        : '';
    localStorage.setItem(key, JSON.stringify({ ...workspace, tabs, active }));
  }
  localStorage.setItem(GLOBAL_VIEWS_CLEARED_KEY, JSON.stringify([...cleared, host]));
  return true;
}
