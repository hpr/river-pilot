import { useSyncExternalStore } from 'react';
import type { ExecTraceEntry, RuntimeEvent } from './types';

export interface LiveExecState {
  entries: ExecTraceEntry[];
  emittedPreview: string;
  rawNestedOutputBytes?: number;
}

const states = new Map<string, LiveExecState>();
const listeners = new Map<string, Set<() => void>>();

function notify(callId: string) {
  const subs = listeners.get(callId);
  if (!subs) return;
  for (const listener of subs) listener();
}

export function applyExecEvent(event: RuntimeEvent): boolean {
  if (
    event.item?.kind === 'tool' &&
    event.item.state !== 'running' &&
    event.item.tool?.name === 'exec'
  ) {
    clearExecTrace(event.item.id);
  }
  if (event.kind === 'execProgress' && event.callId) {
    states.set(event.callId, {
      entries: event.entries ?? [],
      emittedPreview: event.emittedPreview ?? '',
    });
    notify(event.callId);
    return true;
  }
  if (event.kind === 'execTrace' && event.callId) {
    const prev = states.get(event.callId);
    states.set(event.callId, {
      entries: event.entries ?? [],
      emittedPreview: prev?.emittedPreview ?? '',
      rawNestedOutputBytes: event.rawNestedOutputBytes,
    });
    notify(event.callId);
    return true;
  }
  return false;
}

export function clearExecTrace(callId: string) {
  states.delete(callId);
  notify(callId);
}

export function useLiveExecTrace(callId: string): LiveExecState | undefined {
  return useSyncExternalStore(
    (onChange) => {
      let subs = listeners.get(callId);
      if (!subs) {
        subs = new Set();
        listeners.set(callId, subs);
      }
      subs.add(onChange);
      return () => {
        subs.delete(onChange);
        if (subs.size === 0) listeners.delete(callId);
      };
    },
    () => states.get(callId),
    () => undefined,
  );
}
