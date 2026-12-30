import { listen, type EventCallback, type UnlistenFn } from '@tauri-apps/api/event';
import { givenWindow } from './givenWindow';

/**
 * Listens to what the host sends this window: what it tells every window, and
 * what it tells this one alone, such as a menu's action or a key pressed in
 * it. Tauri's own `listen` names no window, and then hears what the host tells
 * any of them.
 */
export function listenHere<T>(event: string, handler: EventCallback<T>): Promise<UnlistenFn> {
  const label = givenWindow()?.label;
  return label ? listen(event, handler, { target: label }) : listen(event, handler);
}
