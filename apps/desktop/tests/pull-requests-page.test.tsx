// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openUrl } from '@tauri-apps/plugin-opener';
import { workflow } from '../src/api';
import { prGroup, prSegments } from '../src/prGroups';
import { followPrIndex, type PrIndex } from '../src/prIndex';
import { prMergeTokens } from '../src/prMergeTokens';
import { PR_PAGE, PullRequestsPage } from '../src/PullRequestsPage';
import type { PullRequest } from '../src/types';

vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../src/api', () => ({ workflow: vi.fn() }));
vi.mock('../src/prIndex', () => ({ followPrIndex: vi.fn(() => () => {}) }));
vi.mock('../src/ThreadHeader', () => ({
  CopyValue: ({ children, value }: { children?: React.ReactNode; value: string }) => (
    <button data-copy={value}>{children ?? value}</button>
  ),
  refreshDetailsNow: vi.fn(),
}));

const pr = (number: number, threadId: string, extra: Partial<PullRequest> = {}) =>
  ({
    id: `pr-${number}`,
    threadId,
    url: `https://github.com/owner/repo/pull/${number}`,
    title: `Change ${number}`,
    body: '',
    number,
    state: 'OPEN',
    isDraft: false,
    headRefName: `branch-${number}`,
    baseRefName: 'main',
    reviewDecision: '',
    checks: 'passed',
    mergeable: 'MERGEABLE',
    mergedAt: null,
    lastCheckedAt: new Date().toISOString(),
    error: null,
    ...extra,
  }) as PullRequest;
const queued = { state: 'queued', position: 2, entryState: 'QUEUED', enqueuedAt: '' } as const;
const threads = [
  { id: 'a', title: 'First thread' },
  { id: 'b', title: 'Second thread' },
];

let container: HTMLElement;
let root: Root;
const openThread = vi.fn();
const fail = vi.fn();
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // The … menu places itself with one.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.mocked(workflow).mockResolvedValue(undefined);
  vi.mocked(openUrl).mockResolvedValue(undefined);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  localStorage.clear();
});
const show = async (index: PrIndex) => {
  vi.mocked(followPrIndex).mockImplementation((publish) => {
    publish(index);
    return () => {};
  });
  await act(async () => root.render(<PullRequestsPage openThread={openThread} fail={fail} />));
};
const rows = () => [...container.querySelectorAll<HTMLElement>('.prs-row')];
const numbers = () => rows().map((row) => row.querySelector('.prs-number')!.textContent);
const link = (text: string) =>
  [...container.querySelectorAll('a')].find((each) => each.textContent === text)!;
const button = (text: string) =>
  [...container.querySelectorAll('button')].find((each) => each.textContent.trim() === text)!;
const press = (key: string) =>
  act(async () =>
    container
      .querySelector('.prs-list')!
      .dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })),
  );

it('puts a pull request in the group its reported state names', () => {
  expect(prGroup(pr(1, 'a', { readyToMerge: true }))).toBe('ready');
  expect(prGroup(pr(2, 'a', { readyToMerge: true, mergeQueue: queued }))).toBe('flight');
  expect(prGroup(pr(3, 'a', { checks: 'failed' }))).toBe('blocked');
  expect(prGroup(pr(4, 'a', { reviewDecision: 'CHANGES_REQUESTED' }))).toBe('blocked');
  expect(prGroup(pr(5, 'a', { mergeable: 'CONFLICTING' }))).toBe('blocked');
  expect(prGroup(pr(6, 'a', { unresolvedReviews: 2 }))).toBe('blocked');
  expect(prGroup(pr(7, 'a', { checks: 'pending' }))).toBe('flight');
  expect(
    prGroup(pr(8, 'a', { autoMerge: { enabledAt: '', enabledBy: '', mergeMethod: 'SQUASH' } })),
  ).toBe('flight');
  expect(prGroup(pr(9, 'a', { reviewDecision: 'REVIEW_REQUIRED' }))).toBe('other');
  expect(prGroup(pr(10, 'a', { isDraft: true }))).toBe('other');
});

it('never calls a pull request ready or blocked against the words its row shows', () => {
  const cases = [
    pr(1, 'a', { readyToMerge: true }),
    pr(2, 'a', { checks: 'failed' }),
    pr(3, 'a', { checkDetails: [{ name: 'test', state: 'failed', link: '' }] }),
    pr(4, 'a', { reviewDecision: 'CHANGES_REQUESTED' }),
    pr(5, 'a', { mergeStateStatus: 'DIRTY' }),
    pr(6, 'a', { unresolvedReviews: 1 }),
    pr(7, 'a', { reviewDecision: 'REVIEW_REQUIRED' }),
    pr(8, 'a', { checks: 'pending' }),
  ];
  for (const each of cases) {
    const kinds = prMergeTokens(each).map((token) => token.kind);
    expect(prGroup(each) === 'ready').toBe(kinds.includes('ready'));
    if (prGroup(each) === 'blocked')
      expect(kinds.some((kind) => ['failed', 'review', 'merge'].includes(kind))).toBe(true);
  }
});

it('offers a segment only for a state some pull request is in', () => {
  const names = (prs: PullRequest[]) => prSegments(prs).map((segment) => segment.name);
  expect(names([])).toEqual(['Open']);
  expect(names([pr(1, 'a'), pr(2, 'a', { state: 'CLOSED' })])).toEqual(['Open', 'Closed']);
  expect(names([pr(1, 'a', { state: 'MERGED' }), pr(2, 'a', { state: 'CLOSED' })])).toEqual([
    'Open',
    'Merged',
    'Closed',
  ]);
});

it('lists open pull requests by group and shows the first one beside them', async () => {
  await show({
    threads,
    prs: [
      pr(1, 'a', { reviewDecision: 'REVIEW_REQUIRED' }),
      pr(2, 'b', { mergeQueue: queued }),
      pr(3, 'b', { checks: 'failed' }),
      pr(4, 'a', { readyToMerge: true }),
      pr(5, 'a', { state: 'MERGED' }),
    ],
  });
  expect(followPrIndex).toHaveBeenCalledWith(expect.any(Function), expect.any(Function), true);
  expect(
    [...container.querySelectorAll('.prs-group')].map((group) => [
      group.getAttribute('aria-label'),
      [...group.querySelectorAll('.prs-number')].map((number) => number.textContent),
    ]),
  ).toEqual([
    ['Ready to merge', ['#4']],
    ['Blocked', ['#3']],
    ['In flight', ['#2']],
    ['Not ready', ['#1']],
  ]);
  expect(
    [...container.querySelectorAll('.segmented button')].map((each) => each.textContent),
  ).toEqual(['Open', 'Merged']);
  const detail = container.querySelector<HTMLElement>('.prs-detail')!;
  expect(detail.dataset.pr).toBe(rows()[0].dataset.pr);
  expect(rows()[0].getAttribute('aria-selected')).toBe('true');
  expect(workflow).not.toHaveBeenCalled();
});

it('loads only the selected description from a lean index and keeps the live title', async () => {
  const first = pr(41, 'a', { body: undefined });
  const second = pr(42, 'b', { body: undefined });
  vi.mocked(workflow)
    .mockResolvedValueOnce({ pr: { ...first, title: 'Old title', body: 'First description' } })
    .mockResolvedValueOnce({ pr: { ...second, body: 'Second description' } });
  await show({ threads, prs: [first, second] });
  expect(workflow).toHaveBeenCalledTimes(1);
  expect(workflow).toHaveBeenCalledWith(
    'a',
    'pr_preview',
    expect.objectContaining({ url: first.url }),
  );
  const detail = container.querySelector('.prs-detail')!;
  expect(detail.textContent).toContain('First description');
  expect(detail.textContent).toContain(first.title);
  await act(async () => rows()[1].click());
  expect(workflow).toHaveBeenLastCalledWith(
    'b',
    'pr_preview',
    expect.objectContaining({ url: second.url }),
  );
  expect(detail.textContent).toContain('Second description');
  expect(detail.textContent).not.toContain('First description');
});

it('shows the selected pull request: its thread, branch, checks by name, and its actions', async () => {
  const checks = [
    { name: 'test', state: 'passed' as const, link: 'https://ci.example/test' },
    { name: 'typecheck', state: 'failed' as const, link: '' },
  ];
  await show({
    threads,
    prs: [
      pr(1, 'a', { readyToMerge: true }),
      pr(2, 'b', { checks: 'failed', checkDetails: checks }),
    ],
  });
  await act(async () => rows()[1].click());
  const detail = container.querySelector<HTMLElement>('.prs-detail')!;
  expect(detail.dataset.pr).toBe(rows()[1].dataset.pr);
  expect(detail.querySelector('[data-copy="branch-2"]')).not.toBeNull();
  // As in a thread's PR tab: what failed shows at once, what passed on request.
  const checkRows = () =>
    [...detail.querySelectorAll<HTMLElement>('.prs-check-item')].map((item) => [
      item.querySelector('.prs-check-item-name')!.textContent,
      item.querySelector('.prs-check-state')!.textContent,
    ]);
  expect(checkRows()).toEqual([['typecheck', 'failed']]);
  await act(async () =>
    detail.querySelector<HTMLButtonElement>('.prs-gate-card button[aria-expanded]')!.click(),
  );
  expect(checkRows()).toEqual([
    ['typecheck', 'failed'],
    ['test', 'passed'],
  ]);
  const checkLink = link('test');
  expect(checkLink.getAttribute('href')).toBe('https://ci.example/test');
  expect(checkLink.getAttribute('rel')).toBe('noopener noreferrer');
  await act(async () => checkLink.click());
  await act(async () => button('GitHub').click());
  expect(vi.mocked(openUrl).mock.calls).toEqual([
    ['https://ci.example/test'],
    ['https://github.com/owner/repo/pull/2'],
  ]);
  // GitHub stays in reach; the rest is behind the … menu.
  const more = detail.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!;
  const choose = async (label: string) => {
    await act(async () => more.click());
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const item = items.find((each) => each.textContent?.trim() === label)!;
    const labels = items.map((each) => each.textContent?.trim());
    await act(async () => item.click());
    return labels;
  };
  expect(await choose('Open thread')).toEqual(['Copy link', 'Open thread', 'Detach']);
  expect(openThread.mock.calls).toEqual([['b']]);
  await choose('Detach');
  expect(vi.mocked(workflow).mock.calls).toEqual([
    ['b', 'detach_pr', { url: 'https://github.com/owner/repo/pull/2' }],
  ]);
});

it('moves the selection with the arrow keys and opens its thread on Enter', async () => {
  await show({ threads, prs: [pr(1, 'a', { readyToMerge: true }), pr(2, 'b'), pr(3, 'a')] });
  await press('ArrowDown');
  expect(rows().map((row) => row.getAttribute('aria-selected'))).toEqual([
    'false',
    'true',
    'false',
  ]);
  expect(document.activeElement).toBe(rows()[1]);
  await press('End');
  await press('ArrowDown');
  expect(document.activeElement).toBe(rows()[2]);
  await press('ArrowUp');
  await press('Enter');
  expect(openThread.mock.calls).toEqual([['b']]);
});

it('lists another state when its segment is chosen', async () => {
  await show({ threads, prs: [pr(1, 'a'), pr(2, 'b', { state: 'MERGED' })] });
  expect(numbers()).toEqual(['#1']);
  await act(async () => button('Merged').click());
  expect(numbers()).toEqual(['#2']);
  expect(container.querySelector('.prs-group h2')).toBeNull();
  expect(container.querySelector<HTMLElement>('.prs-detail')!.dataset.pr).toBe(
    rows()[0].dataset.pr,
  );
});

it('draws a bounded number of rows and more on request', async () => {
  const prs = Array.from({ length: PR_PAGE + 30 }, (_, index) => pr(index + 1, 'a'));
  await show({ threads, prs });
  expect(rows()).toHaveLength(PR_PAGE);
  await act(async () => button('Show 30 more').click());
  expect(rows()).toHaveLength(PR_PAGE + 30);
});

it('opens again as it was left: its state, selection, length and scroll position', async () => {
  const merged = Array.from({ length: PR_PAGE + 30 }, (_, index) =>
    pr(index + 1, 'a', { state: 'MERGED' }),
  );
  const index = { threads, prs: [pr(1000, 'b'), ...merged] };
  await show(index);
  await act(async () => button('Merged').click());
  await act(async () => button('Show 30 more').click());
  await act(async () => rows()[PR_PAGE + 10].click());
  const list = container.querySelector('.prs-list')!;
  list.scrollTop = 900;
  list.dispatchEvent(new Event('scroll'));

  await act(async () => root.unmount());
  root = createRoot(container);
  await show(index);
  expect(button('Merged').getAttribute('aria-pressed')).toBe('true');
  expect(rows()).toHaveLength(PR_PAGE + 30);
  expect(rows().findIndex((row) => row.ariaSelected === 'true')).toBe(PR_PAGE + 10);
  expect(container.querySelector('.prs-list')!.scrollTop).toBe(900);
});

it('refreshes each owning thread once', async () => {
  await show({ threads, prs: [pr(1, 'a'), pr(2, 'b'), pr(3, 'b')] });
  await act(async () => button('Refresh').click());
  expect(vi.mocked(workflow).mock.calls.map(([thread, operation]) => [thread, operation])).toEqual([
    ['a', 'refresh_prs'],
    ['b', 'refresh_prs'],
  ]);
});

it('reports a failed read instead of showing it, and says the list is unavailable', async () => {
  const error = new Error('offline');
  vi.mocked(followPrIndex).mockImplementation((...follow) => {
    follow[1](error);
    return () => {};
  });
  await act(async () => root.render(<PullRequestsPage openThread={openThread} fail={fail} />));
  expect(fail).toHaveBeenCalledWith(error);
  expect(container.querySelector('[role="status"]')).not.toBeNull();
  expect(container.textContent).not.toContain('offline');
});

it('makes PR numbers clickable in list rows across states and in the detail header without hijacking row selection', async () => {
  await show({
    threads: [...threads, { id: 'child', title: 'Delegated worker' }],
    prs: [
      pr(10, 'a', { readyToMerge: true, via: 'child' }),
      pr(11, 'b'),
      pr(12, 'a', { state: 'MERGED' }),
      pr(13, 'b', { state: 'CLOSED' }),
    ],
  });
  // Row 0 (#10) is selected initially; clicking #11 in row 1 opens GitHub without changing selection or stealing focus.
  const secondNumber = rows()[1].querySelector<HTMLAnchorElement>('a.prs-number-link')!;
  expect(secondNumber.getAttribute('href')).toBe('https://github.com/owner/repo/pull/11');
  expect(secondNumber.getAttribute('rel')).toBe('noopener noreferrer');
  const mousedown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
  await act(async () => {
    secondNumber.dispatchEvent(mousedown);
  });
  expect(mousedown.defaultPrevented).toBe(true);
  await act(async () => {
    secondNumber.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }),
    );
    secondNumber.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, detail: 2 }),
    );
    secondNumber.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
  });
  expect(openUrl).toHaveBeenCalledExactlyOnceWith('https://github.com/owner/repo/pull/11');
  expect(container.querySelector<HTMLElement>('.prs-detail')!.dataset.pr).toBe(
    rows()[0].dataset.pr,
  );
  expect(openThread).not.toHaveBeenCalled();

  // Clicking the row body still selects PR #11 in the detail pane.
  await act(async () => rows()[1].click());
  expect(container.querySelector<HTMLElement>('.prs-detail')!.dataset.pr).toBe(
    rows()[1].dataset.pr,
  );

  // Clicking the detail header link opens the selected PR on GitHub and stays non-draggable for text selection.
  const headerLink = container.querySelector<HTMLAnchorElement>('.prs-detail a.prs-header-link')!;
  expect(headerLink.getAttribute('href')).toBe('https://github.com/owner/repo/pull/11');
  expect(headerLink.getAttribute('rel')).toBe('noopener noreferrer');
  expect(headerLink.draggable).toBe(false);
  vi.mocked(openUrl).mockClear();
  await act(async () => {
    headerLink.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 10 }));
    window.getSelection()!.selectAllChildren(headerLink);
    for (const type of ['mouseup', 'click']) {
      headerLink.dispatchEvent(
        new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 80, detail: 1 }),
      );
    }
  });
  expect(openUrl).not.toHaveBeenCalled();
  await act(async () => headerLink.click());
  expect(openUrl).toHaveBeenLastCalledWith('https://github.com/owner/repo/pull/11');

  // Pressing Enter on the focused PR number link does not call openThread.
  await act(async () => rows()[0].click());
  const firstNumber = rows()[0].querySelector<HTMLAnchorElement>('a.prs-number-link')!;
  firstNumber.focus();
  await act(async () => {
    firstNumber.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  expect(openThread).not.toHaveBeenCalled();

  // Clicking the delegated `via` thread button opens the child thread.
  await act(async () => button('Delegated worker').click());
  expect(openThread).toHaveBeenCalledExactlyOnceWith('child');

  // Merged and Closed segments also render clickable PR number links.
  await act(async () => button('Merged').click());
  const mergedNumber = rows()[0].querySelector<HTMLAnchorElement>('a.prs-number-link')!;
  expect(mergedNumber.getAttribute('href')).toBe('https://github.com/owner/repo/pull/12');
  await act(async () => mergedNumber.click());
  expect(openUrl).toHaveBeenLastCalledWith('https://github.com/owner/repo/pull/12');

  await act(async () => button('Closed').click());
  const closedNumber = rows()[0].querySelector<HTMLAnchorElement>('a.prs-number-link')!;
  expect(closedNumber.getAttribute('href')).toBe('https://github.com/owner/repo/pull/13');
  await act(async () => closedNumber.click());
  expect(openUrl).toHaveBeenLastCalledWith('https://github.com/owner/repo/pull/13');
});

it('does not turn unsafe PR or check URLs into clickable links', async () => {
  await show({
    threads,
    prs: [
      pr(20, 'a', {
        url: 'javascript:alert(1)',
        checkDetails: [
          { name: 'bad-scheme', state: 'failed', link: 'file:///etc/passwd' },
          { name: 'creds', state: 'passed', link: 'https://user:pass@ci.example/run/1' },
        ],
      }),
    ],
  });
  expect(container.querySelector('a.prs-number-link')).toBeNull();
  expect(container.querySelector('.prs-detail a.prs-header-link')).toBeNull();
  expect(container.querySelector('.prs-gate-card a')).toBeNull();
  expect(container.querySelectorAll('.prs-check-item').length).toBe(1);
  expect(button('GitHub')).toBeUndefined();
  expect(openUrl).not.toHaveBeenCalled();
});

it('keeps advisory failures out of Blocked and aligns Checks summary with required checks', async () => {
  await show({
    threads,
    prs: [
      pr(42, 'a', {
        checks: 'passed',
        reviewDecision: 'REVIEW_REQUIRED',
        checkDetails: [
          { name: 'CI / Discover', state: 'passed', link: 'https://ci.example/1', required: true },
          {
            name: 'Advisory / Lint',
            state: 'failed',
            link: 'https://ci.example/2',
            required: false,
          },
          {
            name: 'Advisory / Bench',
            state: 'pending',
            link: 'https://ci.example/3',
            required: false,
          },
        ],
      }),
    ],
  });
  expect(rows()[0].dataset.group).toBe('other');
  expect(rows()[0].querySelector('.prs-state')!.textContent).toBe('review required');
  expect(container.querySelector('.prs-gate-card .prs-tone-passed')!.textContent).toContain(
    'Required checks passed',
  );
  // The chip and the review row say what the PR waits on; nothing repeats it under them.
  expect(container.querySelector('.prs-detail .pr-merge-state')).toBeNull();
  expect(container.querySelector('.prs-detail .prs-gate-card')!.textContent).toContain(
    'Review required',
  );
});

it('keeps unknown via thread IDs inert and labels lean advisory-only snapshots as required passed', async () => {
  await show({
    threads,
    prs: [
      pr(43, 'a', {
        via: 'deleted-worker-id',
        checks: 'passed',
        reviewDecision: 'REVIEW_REQUIRED',
        checkDetails: [
          {
            name: 'Advisory / Lint',
            state: 'failed',
            link: 'https://ci.example/2',
            required: false,
          },
        ],
      }),
    ],
  });
  expect(button('deleted-worker-id')).toBeUndefined();
  expect(container.querySelector('.thread-prs-eyebrow-meta')!.textContent).toContain(
    'via deleted-worker-id',
  );
  expect(container.querySelector('.prs-gate-card .prs-tone-passed')!.textContent).toContain(
    'Required checks passed',
  );
});

it('lets the details be dragged wider or narrower, within bounds, and keeps the width', async () => {
  localStorage.removeItem('river-pilot-prs-detail');
  await show({ threads, prs: [pr(1, 'a', { readyToMerge: true })] });
  const columns = container.querySelector<HTMLElement>('.prs-columns')!;
  const divider = container.querySelector<HTMLElement>('.prs-resizer')!;
  const width = () => Number(divider.getAttribute('aria-valuenow'));
  const initial = width();
  expect(columns.style.getPropertyValue('--prs-detail')).toBe(`${initial}px`);
  const arrow = (key: string) =>
    act(async () =>
      divider.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })),
    );
  await arrow('ArrowLeft');
  expect(width()).toBeGreaterThan(initial);
  expect(localStorage.getItem('river-pilot-prs-detail')).toBe(String(width()));
  for (let at = 0; at < 80; at += 1) await arrow('ArrowRight');
  expect(width()).toBe(Number(divider.getAttribute('aria-valuemin')));
  for (let at = 0; at < 80; at += 1) await arrow('ArrowLeft');
  expect(width()).toBe(Number(divider.getAttribute('aria-valuemax')));
  await act(async () => divider.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
  expect(width()).toBe(initial);
  // The arrows move the divider, not the list's selection.
  expect(rows()[0].getAttribute('aria-selected')).toBe('true');
});

it('colours each state of a row by what it means for merging, not by the row', async () => {
  await show({
    threads,
    prs: [
      pr(7, 'a', {
        isDraft: true,
        reviewDecision: 'REVIEW_REQUIRED',
        mergeable: 'CONFLICTING',
      }),
    ],
  });
  const tone = (chip: Element) =>
    ['passed', 'pending', 'failed', 'queued', 'draft', 'unknown'].filter((each) =>
      chip.classList.contains(each),
    );
  const chips = [...rows()[0].querySelectorAll('.prs-state > *')];
  // Waiting on a review is not a failure, and neither is being a draft; conflicts are.
  expect(chips.map(tone)).toEqual([['pending'], ['failed'], ['draft']]);
});
