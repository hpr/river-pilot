/** What the host gives a window as it opens. */
export interface GivenWindow {
  label: string;
  state: Record<string, string>;
  /** It opens as the first window in place of one that was closed. */
  promoted?: boolean;
}

declare global {
  interface Window {
    __RIVER_PILOT_WINDOW__?: GivenWindow;
  }
}

/** The label of the first window, the only one a host from before several names. */
export const MAIN = 'main';

/** What the host gave this window; nothing from a host from before several windows. */
export const givenWindow = (): GivenWindow | undefined => globalThis.window?.__RIVER_PILOT_WINDOW__;
