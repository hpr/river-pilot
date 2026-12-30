import { useCallback, useState } from 'react';
import { parseJson } from './storageJson';

const isText = (value: unknown): value is string => typeof value === 'string';
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;

/**
 * `useState` for a page in the main pane, which opens again as it was left: the value is kept
 * under `key` until River Pilot restarts, as Back and Forward's places are. Without a key, or
 * where nothing can be stored, it is plain state.
 */
function useKept<T>(key: string | undefined, valid: (value: unknown) => value is T, initial: T) {
  const [value, setValue] = useState<T>(() => {
    if (!key) return initial;
    try {
      const kept = parseJson(sessionStorage.getItem(key));
      return valid(kept) ? kept : initial;
    } catch {
      return initial;
    }
  });
  const keep = useCallback(
    (next: T) => {
      setValue(next);
      if (!key) return;
      try {
        // Nothing chosen is kept as null, which no choice is.
        sessionStorage.setItem(key, JSON.stringify(next ?? null));
      } catch (error) {
        console.debug('Keeping a page as it is', error);
      }
    },
    [key],
  );
  return [value, keep] as const;
}

/** A text field's text. */
export const useKeptText = (key: string | undefined) => useKept(key, isText, '');

/** What is chosen of a list, by a name the page checks against what it has. */
export const useKeptChoice = <T extends string>(key: string | undefined) =>
  useKept<T | undefined>(key, isText as (value: unknown) => value is T, undefined);

/** How many rows a list shows. */
export const useKeptCount = (key: string, initial: number) => useKept(key, isCount, initial);
