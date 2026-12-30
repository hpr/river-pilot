// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HistoryButton } from '../src/HistoryButton';
import type { NavigationEntry } from '../src/navigation';

const go = vi.fn();
const chosen = vi.fn();
let container: HTMLElement;
let root: Root;
const show = (here: NavigationEntry) =>
  act(async () =>
    root.render(
      <HistoryButton
        direction="back"
        title="Back to B"
        disabled={false}
        here={here}
        go={go}
        places={() => ['B', 'A', 'A'].map((label, at) => ({ label, run: () => chosen(at) }))}
      />,
    ),
  );
beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await show({ location: { thread: 'c' } });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const button = () => container.querySelector('button')!;
const items = () => [
  ...document.querySelectorAll<HTMLElement>('.history-places [role="menuitem"]'),
];
const pointer = (type: string, on: EventTarget = button(), init: MouseEventInit = {}) =>
  act(async () => void on.dispatchEvent(new MouseEvent(type, { bubbles: true, ...init })));
const hold = async () => {
  await pointer('pointerdown');
  await act(async () => void vi.advanceTimersByTime(400));
};

it('goes a step on a click, however quick or slow short of a hold', async () => {
  await pointer('pointerdown');
  await act(async () => void vi.advanceTimersByTime(300));
  await pointer('pointerup');
  await pointer('click', button(), { detail: 1 });
  await act(async () => void vi.advanceTimersByTime(1000));
  expect(go).toHaveBeenCalledOnce();
  expect(items()).toHaveLength(0);
});

it('lists the places while held, and letting go of the button is no click', async () => {
  await hold();
  expect(items().map((item) => item.textContent)).toEqual(['B', 'A', 'A']);
  expect(button().getAttribute('aria-expanded')).toBe('true');
  document.elementFromPoint = () => button();
  await pointer('pointerup');
  await pointer('click', button(), { detail: 1 });
  expect(go).not.toHaveBeenCalled();
  expect(items()).toHaveLength(3);
  await act(async () => items()[2].click());
  expect(chosen).toHaveBeenCalledExactlyOnceWith(2);
  expect(items()).toHaveLength(0);
  // The next click is a step again.
  await pointer('pointerdown');
  await pointer('pointerup');
  await pointer('click', button(), { detail: 1 });
  expect(go).toHaveBeenCalledOnce();
});

it('goes to the place a held press is let go of', async () => {
  await hold();
  document.elementFromPoint = () => items()[1];
  await pointer('pointerup', window);
  expect(chosen).toHaveBeenCalledExactlyOnceWith(1);
  expect(go).not.toHaveBeenCalled();
});

it('lists the places on a right-click', async () => {
  await pointer('pointerdown', button(), { button: 2 });
  await pointer('contextmenu', button(), { button: 2 });
  expect(items()).toHaveLength(3);
  await pointer('pointerup', window, { button: 2 });
  expect(items()).toHaveLength(3);
});

it('only lists them on a click with Control, a right-click on a Mac', async () => {
  await pointer('pointerdown', button(), { ctrlKey: true });
  await pointer('contextmenu', button(), { ctrlKey: true });
  document.elementFromPoint = () => button();
  await pointer('pointerup', button(), { ctrlKey: true });
  await pointer('click', button(), { ctrlKey: true, detail: 1 });
  expect(items()).toHaveLength(3);
  expect(go).not.toHaveBeenCalled();
});

it('closes the list on a click, without a step, and on going anywhere', async () => {
  await pointer('contextmenu', button(), { button: 2 });
  await pointer('pointerdown');
  await pointer('pointerup');
  await pointer('click', button(), { detail: 1 });
  expect(items()).toHaveLength(0);
  expect(go).not.toHaveBeenCalled();
  await pointer('contextmenu', button(), { button: 2 });
  await show({ location: { thread: 'd' } });
  expect(items()).toHaveLength(0);
});

it('takes a key after a press that was let go of elsewhere', async () => {
  await hold();
  document.elementFromPoint = () => document.body;
  await pointer('pointerup', window);
  await act(async () =>
    items()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
  );
  expect(items()).toHaveLength(0);
  // Enter on a button is a click without a `detail`.
  await pointer('click');
  expect(go).toHaveBeenCalledOnce();
});

it('forgets a hold the system took over, such as a finger that scrolls', async () => {
  await hold();
  await pointer('pointercancel');
  document.elementFromPoint = () => items()[1];
  await pointer('pointerup', window);
  expect(chosen).not.toHaveBeenCalled();
});

it('opens with the Down key, but not as part of a shortcut', async () => {
  const down = (init: KeyboardEventInit = {}) =>
    act(
      async () =>
        void button().dispatchEvent(
          new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, ...init }),
        ),
    );
  await down({ ctrlKey: true, shiftKey: true });
  expect(items()).toHaveLength(0);
  await down();
  expect(items()).toHaveLength(3);
  expect(go).not.toHaveBeenCalled();
});

it('marks the place under a dragged press', async () => {
  await hold();
  // React reads entering from the pair of events.
  await pointer('mouseover', items()[1]);
  expect(items().map((item) => item.dataset.active)).toEqual([undefined, 'true', undefined]);
});
