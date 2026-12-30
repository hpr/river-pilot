// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openWindowStorage, SEARCH_QUERY_KEY, SELECTED_KEY } from '../src/windowStorage';
import { forgetWindow } from '../src/localHistory';
import { SPLIT_KEY } from '../src/splitView';

const keep = vi.fn();
const open = (label: string, state: Record<string, string> = {}) =>
  openWindowStorage({ label, state }, () => localStorage, sessionStorage, keep);

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  keep.mockClear();
});

describe('what a window keeps for itself', () => {
  it('is web storage in the first window, and in one the host gave nothing', () => {
    localStorage.setItem(SELECTED_KEY, 'a');
    for (const given of [undefined, { label: 'main', state: {} }]) {
      const first = openWindowStorage(given, () => localStorage, sessionStorage, keep);
      expect(first.getItem(SELECTED_KEY)).toBe('a');
      first.setItem(SPLIT_KEY, 'split');
      expect(localStorage.getItem(SPLIT_KEY)).toBe('split');
      first.removeItem(SPLIT_KEY);
      expect(localStorage.getItem(SPLIT_KEY)).toBeNull();
    }
    expect(keep).not.toHaveBeenCalled();
  });

  it('is apart from the other windows and handed to the host', () => {
    localStorage.setItem(SELECTED_KEY, 'a');
    const second = open('window-2', { [SELECTED_KEY]: 'b' });
    expect(second.getItem(SELECTED_KEY)).toBe('b');
    second.setItem(SELECTED_KEY, 'c');
    second.setItem(SELECTED_KEY, 'c');
    expect(second.getItem(SELECTED_KEY)).toBe('c');
    expect(localStorage.getItem(SELECTED_KEY)).toBe('a');
    expect(keep.mock.calls).toEqual([[SELECTED_KEY, 'c']]);
    second.removeItem(SELECTED_KEY);
    expect(second.getItem(SELECTED_KEY)).toBeNull();
    expect(keep).toHaveBeenLastCalledWith(SELECTED_KEY, null);
  });

  it("starts from the first window's layout, not from what it is doing", () => {
    localStorage.setItem('river-pilot-left', '300');
    for (const key of [SELECTED_KEY, SPLIT_KEY, SEARCH_QUERY_KEY]) localStorage.setItem(key, 'x');
    const second = open('window-2');
    expect(second.getItem('river-pilot-left')).toBe('300');
    for (const key of [SELECTED_KEY, SPLIT_KEY, SEARCH_QUERY_KEY])
      expect(second.getItem(key)).toBeNull();
    second.setItem('river-pilot-left', '350');
    expect(localStorage.getItem('river-pilot-left')).toBe('300');
  });

  it('outlives a reload, which gives the window what it opened with again', () => {
    open('window-2', { [SELECTED_KEY]: 'b' }).setItem(SELECTED_KEY, 'c');
    expect(open('window-2', { [SELECTED_KEY]: 'b' }).getItem(SELECTED_KEY)).toBe('c');
  });

  it('starts with nothing once local history was deleted', () => {
    window.__RIVER_PILOT_WINDOW__ = { label: 'window-2', state: { [SELECTED_KEY]: 'b' } };
    forgetWindow();
    delete window.__RIVER_PILOT_WINDOW__;
    expect(open('window-2', { [SELECTED_KEY]: 'b' }).getItem(SELECTED_KEY)).toBeNull();
  });

  it('replaces what the first window was doing, once, when it opens in its place', () => {
    for (const key of [SELECTED_KEY, SPLIT_KEY, SEARCH_QUERY_KEY])
      localStorage.setItem(key, 'closed');
    localStorage.setItem('river-pilot-left', '300');
    const promoted = () =>
      openWindowStorage(
        { label: 'main', state: { [SELECTED_KEY]: 'b' }, promoted: true },
        () => localStorage,
        sessionStorage,
        keep,
      );
    const first = promoted();
    expect(first.getItem(SELECTED_KEY)).toBe('b');
    expect(first.getItem(SPLIT_KEY)).toBeNull();
    expect(first.getItem(SEARCH_QUERY_KEY)).toBeNull();
    expect(first.getItem('river-pilot-left')).toBe('300');
    first.setItem(SPLIT_KEY, 'later');
    expect(promoted().getItem(SPLIT_KEY)).toBe('later');
  });
});
