import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { preserveFileDraft } from '../src/fileDrafts';
import { quitAfterSaving, saveBeforeExit } from '../src/quit';
import { installReviewedUpdate } from '../src/updateInstall';

const document = { path: '/repo/notes.md', content: 'saved', hash: 'h' };
const buffer = { text: 'edited in memory', base: document, disk: document };
const full = {
  getItem: () => null,
  setItem: () => {
    throw new Error('QuotaExceededError');
  },
  removeItem: () => {},
};
/** Web storage, as every window of the app shares it. */
const kept = new Map<string, string>();
const working = {
  getItem: (key: string) => kept.get(key) ?? null,
  setItem: (key: string, value: string) => void kept.set(key, value),
  removeItem: (key: string) => void kept.delete(key),
  key: (index: number) => [...kept.keys()][index] ?? null,
  get length() {
    return kept.size;
  },
};
beforeEach(() => vi.stubGlobal('localStorage', working));
afterEach(() => {
  kept.clear();
  vi.unstubAllGlobals();
});

describe('exit with memory-only file drafts', () => {
  it('waits for pending composer persistence before confirming and quitting', async () => {
    let finishSave!: () => void;
    const pending = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    const flush = vi.fn(async () => pending);
    const confirm = vi.fn(async () => true);
    const quit = vi.fn(async () => {});
    const closing = quitAfterSaving(flush, confirm, quit);
    expect(confirm).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
    finishSave();
    await closing;
    expect(flush).toHaveBeenCalledTimes(2);
    expect(confirm).toHaveBeenCalledOnce();
    expect(quit).toHaveBeenCalledOnce();
  });

  it('keeps the client open when composer persistence fails', async () => {
    const failure = new Error('draft storage unavailable');
    const confirm = vi.fn(async () => true);
    const quit = vi.fn(async () => {});
    await expect(
      quitAfterSaving(
        async () => {
          throw failure;
        },
        confirm,
        quit,
      ),
    ).rejects.toBe(failure);
    expect(confirm).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
  });

  it('refuses quit and update restart until the file draft is durable', async () => {
    expect(preserveFileDraft(document.path, buffer, full)).toMatch(/remain in memory/);
    const flush = vi.fn(async () => {});
    const confirm = vi.fn(async () => true);
    const quit = vi.fn(async () => {});
    await expect(quitAfterSaving(flush, confirm, quit)).rejects.toThrow(document.path);
    expect(confirm).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();

    const install = vi.fn(async () => {});
    await expect(
      installReviewedUpdate(
        {
          currentBuildId: 'current',
          development: false,
          available: { buildId: 'build', notes: null },
          phase: 'ready',
          received: 100,
          total: 100,
          error: null,
        },
        { flush: () => saveBeforeExit(flush), install },
      ),
    ).rejects.toThrow(document.path);
    expect(install).not.toHaveBeenCalled();

    expect(preserveFileDraft(document.path, buffer, working)).toBe('');
    await quitAfterSaving(flush, confirm, quit);
    expect(quit).toHaveBeenCalledOnce();
  });

  it('does not block exit for a clean editor whose recovery copy could not be removed', async () => {
    const clean = { ...buffer, text: document.content };
    const failing = { ...working, removeItem: full.setItem };
    preserveFileDraft('/repo/clean.md', buffer, failing);
    expect(preserveFileDraft('/repo/clean.md', clean, failing)).toMatch(/Could not preserve/);
    const quit = vi.fn(async () => {});
    await quitAfterSaving(
      async () => {},
      async () => true,
      quit,
    );
    expect(quit).toHaveBeenCalledOnce();
  });
});

describe('the recovery copy of a file two windows show', () => {
  /** Another window: its own copy of the module over the storage the windows share. */
  async function open(label = 'main') {
    vi.resetModules();
    const drafts = await import('../src/fileDrafts');
    /** Runs `use` as that window, whose label the module reads. */
    return <T>(use: (module: typeof drafts) => T): T => {
      vi.stubGlobal('window', { __RIVER_PILOT_WINDOW__: { label, state: {} } });
      return use(drafts);
    };
  }
  const path = '/repo/shared.md';
  const key = `river-pilot-file-draft-${path}`;
  const changed = { ...document, content: 'changed on disk', hash: 'i' };
  const clean = { text: changed.content, base: changed, disk: changed };
  const there = { ...buffer, text: 'edited there' };

  it('outlives a clean copy of the file in the other window', async () => {
    const [first, second] = [await open(), await open('window-2')];
    first((drafts) => drafts.preserveFileDraft(path, buffer, working));
    second((drafts) => drafts.preserveFileDraft(path, clean, working));
    first((drafts) => drafts.requireDurableFileDrafts());
    expect(JSON.parse(kept.get(key)!).text).toBe('edited in memory');
    // Saved here, it is this window's to drop.
    first((drafts) => drafts.preserveFileDraft(path, clean, working));
    expect(kept.has(key)).toBe(false);
  });

  it('is written again before a window goes, if the other saved the text it took on', async () => {
    const first = await open();
    first((drafts) => drafts.preserveFileDraft(path, buffer, working));
    const second = await open('window-2');
    expect(second((drafts) => drafts.recoverFileDraft(path, working))?.text).toBe(
      'edited in memory',
    );
    second((drafts) => drafts.preserveFileDraft(path, clean, working));
    const between = await open('window-3');
    expect(between((drafts) => drafts.hasFileDraft(path, working))).toBe(false);
    first((drafts) => drafts.requireDurableFileDrafts());
    const later = await open();
    expect(later((drafts) => drafts.recoverFileDraft(path, working))?.text).toBe(
      'edited in memory',
    );
  });

  it('keeps each window’s own text of one file, whichever types last or closes first', async () => {
    const [first, second] = [await open(), await open('window-2')];
    first((drafts) => drafts.preserveFileDraft(path, buffer, working));
    second((drafts) => {
      drafts.preserveFileDraft(path, there, working);
      drafts.requireDurableFileDrafts();
    });
    // The second window is gone, and the first types on.
    first((drafts) => {
      drafts.preserveFileDraft(path, { ...buffer, text: 'edited on' }, working);
      drafts.requireDurableFileDrafts();
    });
    const later = await open();
    expect(later((drafts) => drafts.recoverFileDraft(path, working))?.text).toBe('edited on');
    // Once that is saved, the other text is offered, and dropped once saved too.
    later((drafts) => drafts.preserveFileDraft(path, clean, working));
    const last = await open();
    expect(last((drafts) => drafts.hasFileDraft(path, working))).toBe(true);
    expect(last((drafts) => drafts.recoverFileDraft(path, working))?.text).toBe('edited there');
    last((drafts) => drafts.preserveFileDraft(path, clean, working));
    expect(last((drafts) => drafts.hasFileDraft(path, working))).toBe(false);
    // Its window is gone, so what was taken from it is cleared.
    await last((drafts) => drafts.sweepTakenDrafts(() => Promise.resolve(['main']), working));
    expect([...kept.keys()]).toEqual([]);
  });

  it('loses none of three windows’ text, though each writes as another closes', async () => {
    const [first, second, third] = [await open(), await open('window-2'), await open('window-3')];
    first((drafts) => drafts.preserveFileDraft(path, buffer, working));
    // The third writes and closes between the second's read of storage and its write.
    let closing = true;
    const interleaved = {
      ...working,
      setItem: (at: string, value: string) => {
        if (closing) {
          closing = false;
          third((drafts) => {
            drafts.preserveFileDraft(path, { ...buffer, text: 'edited last' }, working);
            drafts.requireDurableFileDrafts();
          });
        }
        kept.set(at, value);
      },
    };
    second((drafts) => drafts.preserveFileDraft(path, there, interleaved));
    const texts = [...kept.values()].map((value) => (JSON.parse(value) as { text: string }).text);
    expect(texts.sort()).toEqual(['edited in memory', 'edited last', 'edited there']);
  });

  it('outlives another window taking its older text as this one writes and closes', async () => {
    for (const taking of ['save', 'rename'] as const) {
      kept.clear();
      const [first, second] = [await open(), await open('window-2')];
      second((drafts) => drafts.preserveFileDraft(path, buffer, working));
      first((drafts) => drafts.recoverFileDraft(path, working));
      // Wherever the first window is in taking it, the second has the last word.
      let closing = true;
      const close = () => {
        if (!closing) return;
        closing = false;
        second((drafts) => {
          drafts.preserveFileDraft(path, there, working);
          drafts.requireDurableFileDrafts();
        });
      };
      const interleaved = {
        ...working,
        setItem: (at: string, value: string) => (close(), working.setItem(at, value)),
        removeItem: (at: string) => (close(), working.removeItem(at)),
      };
      first((drafts) =>
        taking === 'save'
          ? drafts.preserveFileDraft(path, clean, interleaved)
          : drafts.moveOtherFileDrafts(path, '/repo/renamed.md', '/repo/renamed.md', interleaved),
      );
      const later = await open();
      await later((drafts) => drafts.sweepTakenDrafts(() => Promise.resolve(['main']), working));
      expect(later((drafts) => drafts.recoverFileDraft(path, working))?.text).toBe('edited there');
    }
  });

  it('is there again for a window that ended without a word, though another took it', async () => {
    for (const owner of ['main', 'window-2']) {
      kept.clear();
      const [writer, taker] = [await open(owner), await open('window-3')];
      writer((drafts) => drafts.preserveFileDraft(path, buffer, working));
      taker((drafts) => {
        drafts.recoverFileDraft(path, working);
        drafts.preserveFileDraft(path, clean, working);
      });
      const again = await open(owner);
      await again((drafts) =>
        drafts.sweepTakenDrafts(() => Promise.resolve(['main', owner]), working),
      );
      expect(again((drafts) => drafts.recoverFileDraft(path, working))?.text).toBe(
        'edited in memory',
      );
    }
  });

  it('is kept past the sweep for a window that closed after another took it', async () => {
    const [writer, taker] = [await open('window-2'), await open()];
    writer((drafts) => drafts.preserveFileDraft(path, buffer, working));
    taker((drafts) => {
      drafts.recoverFileDraft(path, working);
      drafts.preserveFileDraft(path, clean, working);
    });
    writer((drafts) => drafts.requireDurableFileDrafts());
    const later = await open();
    await later((drafts) => drafts.sweepTakenDrafts(() => Promise.resolve(['main']), working));
    expect(later((drafts) => drafts.recoverFileDraft(path, working))?.text).toBe(
      'edited in memory',
    );
  });

  it('outlives being taken whatever its file is named', async () => {
    const odd = '/repo/notes\nmoved-section.md';
    for (const owner of ['main', 'window-2']) {
      kept.clear();
      const [writer, taker] = [await open(owner), await open('window-3')];
      writer((drafts) => drafts.preserveFileDraft(odd, buffer, working));
      taker((drafts) => drafts.recoverFileDraft(odd, working));
      writer((drafts) => {
        drafts.preserveFileDraft(odd, there, working);
        drafts.requireDurableFileDrafts();
      });
      taker((drafts) => drafts.preserveFileDraft(odd, clean, working));
      const later = await open();
      expect(later((drafts) => drafts.recoverFileDraft(odd, working))?.text).toBe('edited there');
    }
  });

  it('is cleared for no window that is still open', async () => {
    const [first, second] = [await open(), await open('window-2')];
    second((drafts) => drafts.preserveFileDraft(path, buffer, working));
    first((drafts) => {
      drafts.recoverFileDraft(path, working);
      drafts.preserveFileDraft(path, clean, working);
    });
    const before = [...kept.keys()];
    expect(before).toHaveLength(2);
    const sweep = (open: string[]) =>
      first((drafts) => drafts.sweepTakenDrafts(() => Promise.resolve(open), working));
    await sweep(['main', 'window-2']);
    expect([...kept.keys()]).toEqual(before);
    await sweep(['main']);
    expect([...kept.keys()]).toEqual([]);
  });

  it('follows the file as another window renames it', async () => {
    const renamed = '/repo/renamed.md';
    const [first, second] = [await open(), await open('window-2')];
    first((drafts) => drafts.preserveFileDraft(path, buffer, working));
    second((drafts) => drafts.preserveFileDraft(path, there, working));
    first((drafts) => {
      drafts.preserveFileDraft(renamed, buffer, working);
      drafts.preserveFileDraft(path, clean, working);
      drafts.moveOtherFileDrafts(path, renamed, renamed, working);
      drafts.preserveFileDraft(renamed, clean, working);
    });
    const later = await open();
    expect(later((drafts) => drafts.hasFileDraft(path, working))).toBe(false);
    const left = later((drafts) => drafts.recoverFileDraft(renamed, working));
    expect(left).toMatchObject({ text: 'edited there', base: { path: renamed } });
  });

  it('is never saved by a window that did not open the file with it', async () => {
    const [first, second] = [await open(), await open('window-2')];
    second((drafts) => drafts.preserveFileDraft(path, there, working));
    expect(first((drafts) => drafts.heldFileDraft(path, working))).toBeUndefined();
    expect(first((drafts) => drafts.recoverFileDraft(path, working))?.text).toBe('edited there');
    expect(first((drafts) => drafts.heldFileDraft(path, working))?.text).toBe('edited there');
  });

  it('gives a window that loads again its own text back', async () => {
    const first = await open();
    first((drafts) => drafts.preserveFileDraft(path, buffer, working));
    const second = await open('window-2');
    second((drafts) => drafts.preserveFileDraft(path, there, working));
    const again = await open('window-2');
    expect(again((drafts) => drafts.recoverFileDraft(path, working))?.text).toBe('edited there');
  });
});
