import { useEffect, useRef, useState } from 'react';
import { ActionMenu, below, type MenuAction, type MenuPlace } from './ActionMenu';
import type { NavigationDirection, NavigationEntry } from './navigation';

/** How long the button is held before its places open. */
const HOLD_MS = 400;

/**
 * The title bar's Back or Forward. A click goes one step. Holding the button, or a right-click,
 * lists the places it can go to, as browsers do: one can be clicked, or dragged to and let go of.
 */
export function HistoryButton({
  direction,
  title,
  disabled,
  here,
  go,
  places,
}: {
  direction: NavigationDirection;
  title: string;
  disabled: boolean;
  /** The current place: going to another closes the list, which would no longer be right. */
  here: NavigationEntry;
  go(): void;
  /** The places to list, nearest first; none where the button has no list. */
  places(): { label: string; run(): void }[];
}) {
  const label = direction === 'back' ? 'Back' : 'Forward';
  const button = useRef<HTMLButtonElement>(null);
  const [list, setList] = useState<{
    at: MenuPlace;
    actions: MenuAction[];
    here: NavigationEntry;
  }>();
  if (list && list.here !== here) setList(undefined);
  const hold = useRef(0);
  /** The press opened the list, so letting go is no click. */
  const held = useRef(false);
  const open = () => {
    const actions = places().map((place, index) => ({ ...place, id: String(index) }));
    if (actions.length) setList({ at: below(button.current!), actions, here });
    return actions.length > 0;
  };
  const release = () => clearTimeout(hold.current);
  useEffect(() => release, []);
  useEffect(() => {
    if (!list) return;
    const drop = (event: PointerEvent) => {
      if (!held.current) return;
      const over = document.elementFromPoint(event.clientX, event.clientY);
      over?.closest<HTMLElement>('.action-menu [role="menuitem"]')?.click();
    };
    window.addEventListener('pointerup', drop, { once: true });
    return () => window.removeEventListener('pointerup', drop);
  }, [list]);
  return (
    <>
      <button
        ref={button}
        className="pane-toggle history-button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={!!list}
        disabled={disabled}
        title={title}
        onPointerDown={(event) => {
          held.current = false;
          if (event.button !== 0) return;
          release();
          hold.current = window.setTimeout(() => (held.current = open()), HOLD_MS);
        }}
        onPointerUp={release}
        onPointerCancel={() => {
          release();
          held.current = false;
        }}
        onPointerLeave={release}
        onContextMenu={(event) => {
          event.preventDefault();
          release();
          // On a Mac a click with Control is a right-click, and a click follows it.
          held.current = open() && event.button === 0;
        }}
        onKeyDown={(event) => {
          // With another key held it is a shortcut, such as the one that moves a thread down.
          const { metaKey, ctrlKey, altKey, shiftKey } = event;
          if (event.key !== 'ArrowDown' || metaKey || ctrlKey || altKey || shiftKey) return;
          if (open()) event.preventDefault();
        }}
        onClick={(event) => {
          // A press let go of elsewhere had no click; a key's has no `detail`.
          const ended = held.current && event.detail > 0;
          held.current = false;
          if (ended) return;
          if (list) setList(undefined);
          else go();
        }}
      >
        <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
          <path
            d={direction === 'back' ? 'M10 3 5 8l5 5' : 'm6 3 5 5-5 5'}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
      {list && (
        <ActionMenu
          at={list.at}
          label={direction === 'back' ? 'Places to go back to' : 'Places to go forward to'}
          actions={list.actions}
          toggle={button}
          close={() => setList(undefined)}
          className="history-places"
        />
      )}
    </>
  );
}
