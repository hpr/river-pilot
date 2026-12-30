import { listen } from '@tauri-apps/api/event';
import { backend } from './api';
import { selfHostId } from './hosts';
import { rowsStore, type Changes } from './rows';
import type { Thread } from './types';

export interface ProviderSnapshotEntry {
  account: string;
  signIn: number;
}

export interface ProviderReadResult<T extends ProviderSnapshotEntry> {
  accounts: string[];
  entries: T[];
  transient: Record<string, number>;
}

type SignInEvent = {
  account?: unknown;
  signIn?: unknown;
  ready?: unknown;
} | null;

/** Extracts valid finite numeric `signIn` entries from a backend `transient` map. */
export function parseTransientMap(raw: unknown): Record<string, number> {
  const transient: Record<string, number> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [account, signIn] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof signIn === 'number' && Number.isFinite(signIn)) {
        transient[account] = signIn;
      }
    }
  }
  return transient;
}

/** Extracts string account IDs from a backend `accounts` array. */
export function parseAccountsList(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
}

/** Whether `thread` belongs to the local host (or has no host metadata yet). */
export function isLocalThread(thread: Pick<Thread, 'host'> | undefined): boolean {
  const self = selfHostId();
  return !thread?.host || !self || thread.host === self;
}

/** Safely calls every Tauri `listen()` cleanup handle, swallowing listen failures. */
export function unlistenAll(stops: readonly Promise<() => void>[], label?: string): void {
  for (const stop of stops) {
    void stop
      .then((unlisten) => unlisten())
      .catch((error: unknown) => {
        if (label) console.debug(`${label} unlisten failed:`, error);
      });
  }
}

export interface ProviderStoreOptions<T extends ProviderSnapshotEntry> {
  label: string;
  method: string;
  /** Read with this when the owner asked. A daemon older than it is read with `method`. */
  forceMethod?: string;
  pollMs: number;
  visibilityStaleMs: number;
  turnDebounceMs?: number;
  requireWatching?: boolean;
  filterUnknownSignIn?: boolean;
  forceOnSignIn?: boolean;
  /** Reads as the owner asking would while an account it should hold is missing. */
  forceWhenMissing?: boolean;
  /** Also while this says so. */
  forceWhile?: () => boolean;
  clearOnStop?: boolean;
  /** Brings back what it last read of an account that cannot be read after a stop or a resync. */
  keepHeld?: boolean;
  listenResync?: boolean;
  listenChatgpt?: boolean;
  parseRead(raw: unknown): ProviderReadResult<T>;
  filterSnapshot?(entry: T): boolean;
  onPublish?(entries: readonly T[], watching: boolean): void;
  onWatchStart?(): void;
  onWatchStop?(): void;
  onRowsChange?(
    changes: Changes,
    helpers: { invalidateAll: () => void; clearConfigured: () => void },
  ): boolean;
  onReset?(): void;
  clearListenersOnReset?: boolean;
}

/**
 * Shared subscription, background polling, sign-in epoch deduplication, and
 * generation-guarded refresh engine used by provider billing, wallets, and limits.
 */
export function createProviderStore<T extends ProviderSnapshotEntry>(
  options: ProviderStoreOptions<T>,
) {
  let current: T[] | undefined;
  const listeners = new Set<() => void>();
  const byAccount = new Map<string, T>();
  /**
   * What was last read of each account before a stop or a resync, until it is read again. It may be
   * someone else's by now, so none of it shows before a read names the same sign-in: no two have
   * the same number.
   */
  const aside = new Map<string, T>();
  const configuredAccounts = new Set<string>();
  let configuredKnown = false;
  const seenSignIn = new Map<string, number>();
  let loading: Promise<void> | undefined;
  let pendingAgain = false;
  let pendingForce = false;
  let forceUnknown = false;
  let generation = 0;
  let lastRefreshedAt = 0;
  let turnTimer: ReturnType<typeof setTimeout> | undefined;

  let watching:
    | {
        users: number;
        params?: (force: boolean) => object;
        stops: Promise<() => void>[];
        stopRows?: () => void;
        poll: ReturnType<typeof setInterval>;
        onVisibility?: () => void;
      }
    | undefined;

  const publish = () => {
    const values = [...byAccount.values()];
    current = options.filterSnapshot ? values.filter(options.filterSnapshot) : values;
    options.onPublish?.(current, watching !== undefined);
    for (const listener of listeners) listener();
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const snapshot = () => current;

  const clearTurnTimer = () => {
    if (turnTimer !== undefined) {
      clearTimeout(turnTimer);
      turnTimer = undefined;
    }
  };

  const invalidate = (account?: string) => {
    generation++;
    if (account) {
      if (byAccount.delete(account)) publish();
    } else if (byAccount.size > 0) {
      byAccount.clear();
      publish();
    }
  };

  const setAside = () => {
    if (options.keepHeld) for (const [account, held] of byAccount) aside.set(account, held);
  };

  const clearConfigured = () => {
    configuredAccounts.clear();
    configuredKnown = false;
    seenSignIn.clear();
  };

  const acceptRead = (read: ProviderReadResult<T>) => {
    const configured = new Set(read.accounts);
    configuredAccounts.clear();
    for (const account of configured) configuredAccounts.add(account);
    configuredKnown = true;
    const seen = new Set<string>();
    for (const incoming of read.entries) {
      if (!configured.has(incoming.account)) continue;
      if (incoming.signIn > 0) seenSignIn.set(incoming.account, incoming.signIn);
      byAccount.set(incoming.account, incoming);
      seen.add(incoming.account);
    }
    for (const [account, signIn] of Object.entries(read.transient)) {
      if (configured.has(account) && signIn > 0) seenSignIn.set(account, signIn);
      // Below, one of another sign-in is dropped, like any other that is held.
      const kept = aside.get(account);
      if (kept && !byAccount.has(account)) byAccount.set(account, kept);
    }
    for (const [account, held] of [...byAccount.entries()]) {
      if (
        !configured.has(account) ||
        (!seen.has(account) && read.transient[account] !== held.signIn)
      )
        byAccount.delete(account);
    }
    // One that was read, and has no billing, has nothing to come back.
    for (const account of [...aside.keys()])
      if (!(account in read.transient)) aside.delete(account);
    lastRefreshedAt = Date.now();
    publish();
  };

  const missing = () =>
    !configuredKnown ||
    [...configuredAccounts].some((account) => !byAccount.has(account) || aside.has(account));

  const refresh = (force = false): Promise<void> => {
    if (options.requireWatching && !watching) return Promise.resolve();
    pendingForce ||=
      force || Boolean((options.forceWhenMissing && missing()) || options.forceWhile?.());
    if (loading) {
      pendingAgain = true;
      return loading;
    }
    loading = (async () => {
      try {
        do {
          if (options.requireWatching && !watching) break;
          pendingAgain = false;
          const useForce = pendingForce;
          pendingForce = false;
          const method =
            useForce && options.forceMethod && !forceUnknown ? options.forceMethod : options.method;
          const params = watching?.params?.(useForce) ?? {};
          const readGen = generation;
          try {
            const answer = await backend<unknown>(method, params);
            if (!watching && (options.requireWatching || readGen !== generation)) break;
            if (readGen === generation) acceptRead(options.parseRead(answer));
            else pendingAgain = true;
          } catch (error) {
            if (!watching && (options.requireWatching || readGen !== generation)) break;
            if (readGen !== generation) {
              pendingAgain = true;
              continue;
            }
            if (/Unknown backend operation/.test(String(error))) {
              if (method !== options.method) {
                forceUnknown = true;
                pendingAgain = true;
                continue;
              }
              configuredAccounts.clear();
              configuredKnown = false;
              byAccount.clear();
              publish();
            } else {
              console.debug(`${method} skipped:`, error);
              if (!current) publish();
            }
          }
        } while (pendingAgain && (!options.requireWatching || watching));
      } finally {
        loading = undefined;
        if (options.requireWatching && !watching) {
          pendingAgain = false;
          pendingForce = false;
        }
      }
    })();
    return loading;
  };

  /** Shows an account as `apply` leaves it, if it is held under that sign-in, until it is read. */
  const patch = (account: string, signIn: number, apply: (held: T) => T) => {
    const from = byAccount.has(account) ? byAccount : aside;
    const held = from.get(account);
    if (held?.signIn !== signIn) return;
    from.set(account, apply(held));
    if (from === byAccount) publish();
  };

  /** Has a read under way made again: it may have left before what is being asked for now. */
  const overtake = () => void generation++;

  /** Patches an account, and reads it again. */
  const reread = async (account: string, signIn: number, apply: (held: T) => T): Promise<void> => {
    // Also for an account that is only now being read, as one is when Settings opens again.
    overtake();
    patch(account, signIn, apply);
    await refresh(true);
  };

  const handleSignInEvent = (payload: SignInEvent) => {
    const account = typeof payload?.account === 'string' ? payload.account : undefined;
    const signIn = typeof payload?.signIn === 'number' ? payload.signIn : undefined;
    const ready = typeof payload?.ready === 'boolean' ? payload.ready : undefined;
    if (
      options.filterUnknownSignIn &&
      configuredKnown &&
      account &&
      !configuredAccounts.has(account)
    ) {
      return;
    }
    const force = Boolean(options.forceOnSignIn);
    if (account && ready === true && signIn !== undefined) {
      const held = byAccount.get(account);
      if (seenSignIn.get(account) === signIn || (held && held.signIn === signIn)) {
        seenSignIn.set(account, signIn);
        return;
      }
      seenSignIn.set(account, signIn);
      invalidate(account);
      void refresh(force);
      return;
    }
    if (account) seenSignIn.delete(account);
    else seenSignIn.clear();
    invalidate(account);
    void refresh(force);
  };

  const handleResync = () => {
    // It may be a newer daemon that answers now.
    forceUnknown = false;
    clearConfigured();
    setAside();
    invalidate();
    void refresh(false);
  };

  const scheduleTurnRefresh = () => {
    clearTurnTimer();
    turnTimer = setTimeout(() => {
      turnTimer = undefined;
      if (watching) void refresh(false);
    }, options.turnDebounceMs ?? 1_200);
  };

  const stopWatching = () => {
    if (!watching) return;
    const active = watching;
    watching = undefined;
    clearInterval(active.poll);
    clearTurnTimer();
    if (active.onVisibility && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', active.onVisibility);
    }
    active.stopRows?.();
    unlistenAll(active.stops, options.label);
    options.onWatchStop?.();
    if (options.clearOnStop) {
      setAside();
      byAccount.clear();
      clearConfigured();
      current = undefined;
      pendingAgain = false;
      pendingForce = false;
      generation++;
    }
  };

  const watch = (params?: (force: boolean) => object) => {
    if (!watching) {
      options.onWatchStart?.();
      const stops: Promise<() => void>[] = [
        listen<SignInEvent>('river-pilot-sign-in', ({ payload }) => handleSignInEvent(payload)),
        listen('river-pilot-config', () => void refresh(false)),
      ];
      if (options.listenChatgpt) {
        // The dedicated ChatGPT driver emits no sign-in epoch. Drop any
        // previous reading before a delayed response can restore it.
        stops.push(listen('river-pilot-chatgpt', () => handleSignInEvent({ account: 'chatgpt' })));
      }
      if (options.listenResync) {
        stops.push(listen('river-pilot-resync', handleResync));
      }
      for (const stop of stops) {
        stop.catch((error: unknown) => console.debug(`${options.label} listen failed:`, error));
      }
      const stopRows = options.onRowsChange
        ? rowsStore.onChanges((changes) => {
            if (
              options.onRowsChange?.(changes, {
                invalidateAll: () => invalidate(),
                clearConfigured,
              })
            ) {
              scheduleTurnRefresh();
            }
          })
        : undefined;
      const poll = setInterval(() => {
        if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
          void refresh(false);
        }
      }, options.pollMs);
      const onVisibility =
        typeof document !== 'undefined'
          ? () => {
              if (
                document.visibilityState === 'visible' &&
                Date.now() - lastRefreshedAt >= options.visibilityStaleMs
              ) {
                void refresh(false);
              }
            }
          : undefined;
      if (onVisibility) document.addEventListener('visibilitychange', onVisibility);
      watching = { users: 0, stops, stopRows, poll, onVisibility, params };
      void refresh(false);
    }
    const active = watching;
    active.users += 1;
    return () => {
      if (watching !== active) return;
      active.users -= 1;
      if (active.users <= 0) stopWatching();
    };
  };

  const resetForTest = () => {
    stopWatching();
    clearTurnTimer();
    byAccount.clear();
    aside.clear();
    clearConfigured();
    current = undefined;
    loading = undefined;
    pendingAgain = false;
    pendingForce = false;
    forceUnknown = false;
    generation = 0;
    lastRefreshedAt = 0;
    if (options.clearListenersOnReset) listeners.clear();
    options.onReset?.();
  };

  return {
    subscribe,
    snapshot,
    watch,
    refresh,
    patch,
    overtake,
    reread,
    getAccount: (account: string) => byAccount.get(account),
    isWatching: () => watching !== undefined,
    resetForTest,
  };
}
