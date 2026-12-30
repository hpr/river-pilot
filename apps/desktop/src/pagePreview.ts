import { report } from './report';
import { listenHere } from './windowEvents';

/**
 * Events forwarded from the isolated WebKit script world (`river-pilot-preview-world`)
 * of a `river-pilot-page:` preview iframe (`page_preview.rs`). The native message
 * handler does not exist in the page's JavaScript world.
 */
export const PAGE_PREVIEW_EVENT = 'river-pilot-page-preview';
/** Dispatched on `window` when a preview iframe inside `.document-pane` sees user interaction. */
export const WORKSPACE_FRAME_INTERACT = 'river-pilot-workspace-frame-interact';

export type PagePreviewEvent =
  | { kind: 'link'; session: string; href: string; external?: boolean }
  | { kind: 'selection'; session: string; text: string }
  | { kind: 'scroll'; session: string; top: number }
  | { kind: 'interact'; session: string; at: number }
  | { kind: 'escape'; session: string; composing: boolean; key_code: number }
  | { kind: 'swipe'; session: string; back: boolean }
  | { kind: 'find'; session: string; id: number; count: number; current: number; more?: boolean }
  | {
      kind: 'find_text';
      session: string;
      id: number;
      revision: number;
      text: string;
      truncated?: boolean;
    };

/** Active listeners keyed by preview session id. */
const sessions = new Map<string, (event: PagePreviewEvent) => void>();

/** Listeners told of a two-finger sideways swipe over any active preview (`swipeNavigation.ts`). */
const swipeListeners = new Set<(back: boolean) => void>();

/** Subscribes to swipes over preview frames, whose wheel events never reach the window. */
export function onPreviewSwipe(take: (back: boolean) => void): () => void {
  swipeListeners.add(take);
  return () => {
    swipeListeners.delete(take);
  };
}

/** Registers `take` for isolated-world events belonging to preview `session`. */
export function onPagePreview(
  session: string,
  take: (event: PagePreviewEvent) => void,
): () => void {
  sessions.set(session, take);
  return () => {
    if (sessions.get(session) === take) sessions.delete(session);
  };
}

/** Dispatches a single preview bridge event to the mounted preview owning `event.session`. */
export function deliverPagePreview(event: PagePreviewEvent): boolean {
  // Any open preview, PDFs included, which listen for nothing else: the app checked the session.
  if (event.kind === 'swipe') {
    swipeListeners.forEach((listener) => listener(event.back));
    return true;
  }
  const take = sessions.get(event.session);
  if (!take) return false;
  take(event);
  return true;
}

/** Subscribes the main window to isolated-world preview events until cleanup. */
export function attachPagePreviews(): () => void {
  const stop = Promise.resolve()
    .then(() =>
      listenHere<PagePreviewEvent>(PAGE_PREVIEW_EVENT, ({ payload }) =>
        deliverPagePreview(payload),
      ),
    )
    .catch((error: unknown) => {
      void report(error);
      return undefined;
    });
  return () => {
    void stop
      .then((unlisten) => unlisten?.())
      .catch((error: unknown) => {
        void report(error);
      });
  };
}
