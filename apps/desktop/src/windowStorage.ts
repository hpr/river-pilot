import { invoke } from '@tauri-apps/api/core';
import { givenWindow, MAIN, type GivenWindow } from './givenWindow';
import { WINDOW_HELD_KEY } from './localHistory';
import { SPLIT_KEY } from './splitView';
import { deferredKey } from './state';
import { parseJson } from './storageJson';

/**
 * What a window keeps for itself: the thread it shows, its split, its search
 * and the widths and panes of its layout. Web storage is one for every window
 * of the app, so there only the first window, `main`, keeps these, as it
 * always has. Any other is given its own as it opens (`windows.rs`) and hands
 * back each change, so it opens again as it was left.
 */
export type WindowStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export const SELECTED_KEY = 'river-pilot-selected';
/** What was typed in the sidebar's search. */
export const SEARCH_QUERY_KEY = 'river-pilot-search-query';
/** The edits this window has not had the hub's answer to. */
const INTENTS_KEY = deferredKey('hub');
/**
 * What says what one window is doing. Another starts without it; for anything
 * else, a layout choice, it starts from the first window's.
 */
const OWN = [SELECTED_KEY, SPLIT_KEY, SEARCH_QUERY_KEY, INTENTS_KEY];

/** The storage of the window the host `given`s, over the web storage the windows share. */
export function openWindowStorage(
  given: GivenWindow | undefined,
  shared: () => Storage,
  session: Storage,
  keep: (key: string, value: string | null) => void,
): WindowStorage {
  const kept = parseJson(session.getItem(WINDOW_HELD_KEY)) as Record<string, string> | undefined;
  if (!given || given.label === MAIN) {
    // What the first window was doing as it closed is not this one's, which
    // may have no split, or no search. Its unanswered edits another took on.
    if (given?.promoted && !kept) {
      for (const key of OWN) shared().removeItem(key);
      for (const [key, value] of Object.entries(given.state)) shared().setItem(key, value);
      session.setItem(WINDOW_HELD_KEY, '{}');
    }
    return {
      getItem: (key) => shared().getItem(key),
      setItem: (key, value) => shared().setItem(key, value),
      removeItem: (key) => shared().removeItem(key),
    };
  }
  const held = new Map(Object.entries(kept ?? given.state));
  const save = (key: string, value: string | null) => {
    session.setItem(WINDOW_HELD_KEY, JSON.stringify(Object.fromEntries(held)));
    keep(key, value);
  };
  return {
    getItem: (key) => held.get(key) ?? (OWN.includes(key) ? null : shared().getItem(key)),
    setItem(key, value) {
      if (held.get(key) === value) return;
      held.set(key, value);
      save(key, value);
    },
    removeItem(key) {
      if (held.delete(key)) save(key, null);
    },
  };
}

export const windowStorage: WindowStorage = openWindowStorage(
  givenWindow(),
  () => localStorage,
  sessionStorage,
  (key, value) =>
    void invoke('window_keep', { key, value }).catch((error: unknown) =>
      console.debug('Keeping what this window shows', error),
    ),
);

/**
 * The edits this window has had no answer to, as it keeps them, for another
 * window to take on as this one closes; null when there are none.
 */
export const deferredLeft = () => windowStorage.getItem(INTENTS_KEY);

/** Opens another window of the app, on `thread` if given. */
export const openNewWindow = (thread?: string) => invoke<void>('new_window', { thread });
