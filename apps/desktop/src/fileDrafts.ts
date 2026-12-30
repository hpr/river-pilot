import type { FileBuffer } from './fileBuffer';
import { givenWindow, MAIN } from './givenWindow';
import { parseJson } from './storageJson';

const drafts = new Map<string, FileBuffer>();
/** What this window last wrote in its own slot for each file (`slot`). */
const written = new Map<string, string>();
/** The copy another window left that this one opened a file with, until it keeps its own. */
const adopted = new Map<string, { key: string; raw: string }>();
const storedDirtyCache = new Map<string, { raw: string; dirty: boolean }>();
export const unsavedDraftErrors = new Map<string, string>();

function parseFileBuffer(raw: string | null): FileBuffer | undefined {
  const parsed = parseJson(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const candidate = parsed as Partial<FileBuffer>;
  if (
    typeof candidate.text !== 'string' ||
    !candidate.base ||
    typeof candidate.base !== 'object' ||
    typeof candidate.base.content !== 'string'
  ) {
    return undefined;
  }
  return candidate as FileBuffer;
}

type DraftReader = Pick<Storage, 'getItem'> & Partial<Pick<Storage, 'key' | 'length'>>;
type DraftStorage = DraftReader & Pick<Storage, 'setItem' | 'removeItem'>;

const draftKey = (path: string) => `river-pilot-file-draft-${path}`;
const OTHER = 'river-pilot-file-other-draft-';
const slotPrefix = (path: string) => `${OTHER}${path}\n`;
/**
 * Where the window labelled `label` keeps its unsaved text of a file. Two
 * windows can edit one file, and web storage has no lock between them, so each
 * writes only its own slot.
 */
const slot = (path: string, label: string) =>
  label === MAIN ? draftKey(path) : `${slotPrefix(path)}${label}`;
const windowLabel = () => givenWindow()?.label ?? MAIN;
const ownSlot = (path: string) => slot(path, windowLabel());
/** Marks the slots a rename makes, which no window writes. */
const MOVED = 'moved-';
/** The label of the window whose slot `key` is. */
const slotLabel = (key: string) =>
  key.startsWith(OTHER) ? key.slice(key.lastIndexOf('\n') + 1) : MAIN;

/**
 * Beside a slot, the text another window took from it. Only the window that
 * writes a slot, or one that knows it is gone, removes the slot: another could
 * remove newer text, written as it looked. What was taken is not offered
 * again; anything written there since is.
 */
const TAKEN = 'river-pilot-file-taken-draft-';

const taken = (key: string, raw: string | null, storage: Pick<Storage, 'getItem'>) =>
  raw !== null && raw === storage.getItem(TAKEN + key);

/**
 * The text in the slot `key`, unless another window took it. This window's own
 * is always its to go back to: it may have ended with that text unsaved.
 */
function offered(key: string, storage: Pick<Storage, 'getItem'>): string | null {
  const raw = storage.getItem(key);
  return slotLabel(key) !== windowLabel() && taken(key, raw, storage) ? null : raw;
}

function take(key: string, raw: string, storage: DraftStorage) {
  if (slotLabel(key).startsWith(MOVED)) return storage.removeItem(key);
  try {
    storage.setItem(TAKEN + key, raw);
  } catch (error) {
    // It is only offered once more.
    console.debug('Marking the draft another window left as taken', error);
  }
}

const keysOf = (storage: DraftReader) =>
  Array.from({ length: storage.length ?? 0 }, (_, index) => storage.key?.(index) ?? '');

/**
 * Clears the text taken from the slots of windows that are gone: no label but
 * the first window's is used twice. Those are read before
 * `openWindows` says which windows there are, so none is of a window opened since.
 */
export async function sweepTakenDrafts(
  openWindows: () => Promise<string[]>,
  storage: DraftStorage = localStorage,
) {
  const marks = keysOf(storage).filter((key) => key.startsWith(TAKEN));
  if (!marks.length) return;
  const open = await openWindows();
  for (const mark of marks) {
    const key = mark.slice(TAKEN.length);
    const label = slotLabel(key);
    if (label === MAIN || label === windowLabel() || open.includes(label)) continue;
    if (taken(key, storage.getItem(key), storage)) storage.removeItem(key);
    storage.removeItem(mark);
  }
}

/** The slots other windows keep text of `path` in, open or not. */
function otherSlots(path: string, storage: DraftReader): string[] {
  const prefix = slotPrefix(path);
  // A path may hold a line break; a label does not.
  const others = keysOf(storage).filter(
    (key) => key.startsWith(prefix) && !key.includes('\n', prefix.length),
  );
  return [draftKey(path), ...others].filter((key) => key !== ownSlot(path));
}

/** The draft this window holds of `path`: its own, or the one it opened the file with. */
export function heldFileDraft(
  path: string,
  storage: Pick<Storage, 'getItem'>,
): FileBuffer | undefined {
  const held = drafts.get(path) ?? parseFileBuffer(offered(ownSlot(path), storage));
  if (held) return held;
  const left = adopted.get(path);
  return left && parseFileBuffer(left.raw);
}

/**
 * The draft to open `path` with: this window's, or else one another window
 * left. The rest are offered in turn once that is saved or reverted. `legacy`
 * is the key a window from before hosts kept the same file's draft under (the
 * attached host's ssh label in place of its id); a draft found there moves to
 * `path`.
 */
export function recoverFileDraft(
  path: string,
  storage: DraftStorage,
  legacy?: string,
): FileBuffer | undefined {
  adopted.delete(path);
  const held = heldFileDraft(path, storage);
  if (held) return held;
  for (const key of otherSlots(path, storage)) {
    const raw = offered(key, storage);
    const buffer = parseFileBuffer(raw);
    if (raw && buffer) {
      adopted.set(path, { key, raw });
      return buffer;
    }
  }
  if (!legacy || legacy === path) return undefined;
  const moved = storage.getItem(draftKey(legacy));
  if (!moved) return undefined;
  const parsed = parseFileBuffer(moved);
  if (!parsed) return undefined;
  storage.setItem(ownSlot(path), moved);
  written.set(path, moved);
  storage.removeItem(draftKey(legacy));
  return parsed;
}

/**
 * Takes the drafts other windows keep of `from` along as it is renamed to
 * `to`, now at `documentPath`. Each goes to a slot no window writes.
 */
export function moveOtherFileDrafts(
  from: string,
  to: string,
  documentPath: string,
  storage: DraftStorage,
) {
  for (const key of otherSlots(from, storage)) {
    const raw = offered(key, storage);
    const buffer = parseFileBuffer(raw);
    if (!raw || !buffer || !isDirtyFileBuffer(buffer)) continue;
    const moved = { ...buffer, base: { ...buffer.base, path: documentPath } };
    storage.setItem(slot(to, `${MOVED}${crypto.randomUUID()}`), JSON.stringify(moved));
    take(key, raw, storage);
  }
}

function isDirtyFileBuffer(buffer: FileBuffer | undefined): boolean {
  return !!buffer && (!!buffer.retainText || buffer.text !== buffer.base.content);
}

/**
 * Whether `path` (or its `legacy` pre-host key) currently holds an unsaved file draft
 * in memory or recovery storage, without mutating storage or mounting an editor.
 */
export function hasFileDraft(path: string, storage: DraftReader, legacy?: string): boolean {
  const memory = drafts.get(path);
  if (memory) return isDirtyFileBuffer(memory);
  const storedDirty = (storageKey: string) => {
    const raw = offered(storageKey, storage);
    if (!raw) {
      storedDirtyCache.delete(storageKey);
      return false;
    }
    const cached = storedDirtyCache.get(storageKey);
    if (cached && cached.raw === raw) return cached.dirty;
    const dirty = isDirtyFileBuffer(parseFileBuffer(raw));
    storedDirtyCache.set(storageKey, { raw, dirty });
    return dirty;
  };
  return (
    storedDirty(ownSlot(path)) ||
    otherSlots(path, storage).some(storedDirty) ||
    (!!legacy && legacy !== path && storedDirty(draftKey(legacy)))
  );
}

/**
 * Keeps a recovery copy of `buffer` in this window's slot while it has unsaved
 * text, and drops it once it has none. The copy it opened the file with is
 * then taken (`TAKEN`).
 */
export function preserveFileDraft(path: string, buffer: FileBuffer, storage: DraftStorage): string {
  const dirty = isDirtyFileBuffer(buffer);
  const storageKey = ownSlot(path);
  if (dirty) drafts.set(path, buffer);
  else drafts.delete(path);
  storedDirtyCache.delete(storageKey);
  try {
    if (dirty) {
      const serialized = JSON.stringify(buffer);
      storage.setItem(storageKey, serialized);
      written.set(path, serialized);
      storedDirtyCache.set(storageKey, { raw: serialized, dirty: true });
    } else {
      storage.removeItem(storageKey);
      written.delete(path);
    }
    storage.removeItem(TAKEN + storageKey);
    const left = adopted.get(path);
    if (left) take(left.key, left.raw, storage);
    adopted.delete(path);
    unsavedDraftErrors.delete(path);
    return '';
  } catch (error) {
    const message = `Could not preserve the file draft: ${String(error)}. Your edits remain in memory; save before closing River Pilot.`;
    if (dirty) unsavedDraftErrors.set(path, message);
    else unsavedDraftErrors.delete(path);
    return message;
  }
}

/** Writes this window's unsaved text again where its copy is gone, or was taken by another. */
function restoreCopies(storage: DraftStorage) {
  for (const [path, buffer] of drafts) {
    // One that could not be written stays in `unsavedDraftErrors`.
    if (unsavedDraftErrors.has(path)) continue;
    const raw = storage.getItem(ownSlot(path));
    if (raw !== written.get(path) || taken(ownSlot(path), raw, storage))
      preserveFileDraft(path, buffer, storage);
  }
}

/** Throw while any dirty file editor's text exists only in memory. */
export function requireDurableFileDrafts() {
  if (drafts.size) restoreCopies(localStorage);
  if (!unsavedDraftErrors.size) return;
  const paths = [...unsavedDraftErrors.keys()].join(', ');
  throw new Error(
    `Unsaved edits to ${paths} exist only in memory because their recovery copy could not be written. Save or revert them before quitting or updating River Pilot.`,
  );
}
