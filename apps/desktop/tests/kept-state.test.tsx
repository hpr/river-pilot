// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { keptScroll, rememberScroll } from '../src/keptScroll';
import { useKeptChoice, useKeptCount, useKeptText } from '../src/keptState';

let root: Root | undefined;
let page: {
  text: readonly [string, (next: string) => void];
  choice: readonly [string | undefined, (next: string | undefined) => void];
  count: readonly [number, (next: number) => void];
};
function Page() {
  page = {
    text: useKeptText('text'),
    choice: useKeptChoice('choice'),
    count: useKeptCount('count', 100),
  };
  return null;
}
const open = async () => {
  const opened = createRoot(document.createElement('div'));
  root = opened;
  await act(async () => opened.render(<Page />));
  return [page.text[0], page.choice[0], page.count[0]];
};
const close = () => act(async () => root?.unmount());
const change = (text: string, choice: string | undefined, count: number) =>
  act(async () => {
    page.text[1](text);
    page.choice[1](choice);
    page.count[1](count);
  });

beforeEach(() => vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true));
afterEach(async () => {
  await close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

it('opens again with what was there, also with a choice taken back', async () => {
  expect(await open()).toEqual(['', undefined, 100]);
  await change('odd', 'MERGED', 200);
  await close();
  expect(await open()).toEqual(['odd', 'MERGED', 200]);
  await change('', undefined, 100);
  await close();
  expect(await open()).toEqual(['', undefined, 100]);
});

it.each(['{', '{}', '[]', 'null', 'true', '-10', '0', '1.5'])(
  'starts afresh from a stored %s',
  async (stored) => {
    for (const key of ['text', 'choice', 'count']) sessionStorage.setItem(key, stored);
    expect(await open()).toEqual(['', undefined, 100]);
  },
);

it('never takes a number for text, nor text for a number', async () => {
  sessionStorage.setItem('text', '123');
  sessionStorage.setItem('choice', '123');
  sessionStorage.setItem('count', '"100"');
  expect(await open()).toEqual(['', undefined, 100]);
});

it('is plain state where nothing can be stored', async () => {
  const full = () => {
    throw new DOMException('full', 'QuotaExceededError');
  };
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(full);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(full);
  vi.spyOn(console, 'debug').mockImplementation(() => {});
  expect(await open()).toEqual(['', undefined, 100]);
  await change('odd', 'MERGED', 200);
  expect([page.text[0], page.choice[0], page.count[0]]).toEqual(['odd', 'MERGED', 200]);
  rememberScroll('scroll', 300, 'sessionStorage');
  expect(keptScroll('scroll', 'sessionStorage')).toBe(0);
});

it.each([
  ['300.5', 300.5],
  ['-100', 0],
  ['far', 0],
])('scrolls to a stored %s as %d', (stored, top) => {
  sessionStorage.setItem('scroll', stored);
  expect(keptScroll('scroll', 'sessionStorage')).toBe(top);
});
