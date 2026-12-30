// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { act as appAction, backend, workflow } from '../src/api';
import type { HostLink } from '../src/hosts';
import { toggleFavoriteModel } from '../src/model-favorites';
import {
  defaultConfig,
  type Action,
  type Config,
  type Item,
  type ModelList,
  type QueuedMessage,
  type Thread,
} from '../src/types';

const native = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args?: Record<string, unknown>) => Promise<unknown>>(),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, callback: (event: { payload: unknown }) => void) => {
    native.listeners.set(name, callback);
    return () => native.listeners.delete(name);
  }),
  emit: vi.fn(async () => {}),
}));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({}) }));
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({ setZoom: vi.fn(async () => {}) }),
}));
vi.mock('../src/windowWatch', () => ({ watchWindowFit: () => () => {} }));
vi.mock('../src/fullScreenPreference', () => ({ applyFullScreenPreference: async () => {} }));
vi.mock('../src/api', () => ({
  act: vi.fn(),
  saveThread: vi.fn(async () => ({})),
  workflow: vi.fn(async () => ({ prs: [] })),
  backend: vi.fn(),
}));
vi.mock('../src/ThreadHeader', () => ({
  ThreadHeader: () => null,
  useDetails: () => ({ details: undefined, error: '' }),
  prefetchDetails: async () => {},
}));
vi.mock('../src/RecordPane', () => ({ RecordPane: () => null }));
vi.mock('../src/Activity', () => ({ Activity: () => null }));
vi.mock('../src/StatusBar', () => ({ StatusBar: () => null }));
vi.mock('../src/Toast', () => ({ Toast: () => null }));
vi.mock('../src/AppliedThemeMode', () => ({ AppliedThemeMode: () => null }));
vi.mock('../src/ChatgptControls', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/ChatgptControls')>()),
  useChatgptOffered: () => false,
  useChatgpt: () => ({
    status: { signedIn: false, ready: false },
    phase: null,
    error: '',
    act: vi.fn(),
  }),
}));
vi.mock('../src/UpdateControls', () => ({
  useUpdates: () => ({ status: null, open: false }),
  UpdateDialog: () => null,
}));

let container: HTMLDivElement;
let root: Root;
let storage: Map<string, string>;
let run = 0;
let rowSeq = 1;
/** The hosts this window links to. */
let linked: HostLink[] = [];

function makeThread(id: string, model: string, effort: string): Thread {
  return {
    id,
    title: id,
    cwd: '/tmp/project',
    model,
    effort,
    window: 0,
    contextWindow: null,
    instructions: '',
    placement: 'active',
    hold: '',
    position: 0,
    draft: '',
    document: '',
    scroll: 0,
    status: 'idle',
    unread: false,
    untitled: false,
    queuePaused: false,
    warp: null,
  };
}

function threadEntry(thread: Thread) {
  return {
    tbl: 'threads',
    key: thread.id,
    thread: thread.id,
    seq: rowSeq,
    row: { id: thread.id, body: thread },
  };
}

function itemEntry(item: Item) {
  return {
    tbl: 'items',
    key: JSON.stringify([item.threadId, item.id]),
    thread: item.threadId,
    seq: rowSeq,
    row: { seq: rowSeq, body: item },
  };
}

function queuedEntry(message: QueuedMessage, rowid = 1) {
  return {
    tbl: 'queued_messages',
    key: message.id,
    thread: message.threadId,
    seq: rowSeq,
    row: { rowid, body: message },
  };
}

function emitRow(thread: Thread) {
  rowSeq += 1;
  native.listeners.get('river-pilot-rows')!({
    payload: { entries: [threadEntry(thread)], through: rowSeq },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

beforeEach(() => {
  run++;
  rowSeq = 1;
  linked = [];
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
  storage = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  const session = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => session.get(key) ?? null,
    setItem: (key: string, value: string) => session.set(key, value),
    removeItem: (key: string) => session.delete(key),
  });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener() {},
    removeEventListener() {},
  }));
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  native.listeners.clear();
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type SetModelAction = Extract<Action, { action: 'set_model' }>;

async function mountApp(
  initial: Thread | Thread[],
  modelsAnswer: () => Promise<ModelList>,
  configPatch?: Partial<Config>,
  attachPatch?: { clientOnly?: boolean },
  options?: {
    items?: Item[];
    queued?: QueuedMessage[];
    onSetModel?: (action: SetModelAction, apply: () => void) => Promise<unknown>;
  },
) {
  const initialThreads = Array.isArray(initial) ? initial : [initial];
  let currentThreads = initialThreads;
  const actions: SetModelAction[] = [];
  const config: Config = {
    ...defaultConfig,
    defaultWorkspace: '/tmp/project',
    providers: [
      {
        id: 'hosted',
        name: 'Hosted',
        api: 'responses',
        baseUrl: `https://cycle-${run}.invalid/v1`,
        credential: 'none',
      },
    ],
    ...configPatch,
  };
  storage.set('river-pilot-selected', initialThreads[0].id);
  const applySetModel = (action: SetModelAction) => {
    currentThreads = currentThreads.map((entry) => {
      if (entry.id !== action.id) return entry;
      const updated: Thread = {
        ...entry,
        rev: (entry.rev ?? 1) + 1,
        model: action.model,
        effort: action.effort,
        contextWindow: action.contextWindow ?? null,
      };
      emitRow(updated);
      return updated;
    });
    return currentThreads.find((entry) => entry.id === action.id) ?? {};
  };
  vi.mocked(appAction).mockImplementation(async (action: Action) => {
    if (action.action === 'set_model') {
      actions.push(action);
      if (options?.onSetModel) {
        let reply: unknown = {};
        await options.onSetModel(action, () => {
          reply = applySetModel(action);
        });
        return reply;
      }
      return applySetModel(action);
    }
    return {};
  });
  vi.mocked(backend).mockImplementation(async (method: string) => {
    if (method === 'models') return modelsAnswer();
    if (method === 'model_availability') return { available: true };
    if (method === 'provider_presets') return [];
    if (method === 'attach')
      return {
        state: 'connected',
        host: 'devbox',
        daemon: { capabilities: ['model_availability', 'host_models'] },
        ...attachPatch,
      };
    if (method === 'hosts')
      return { self: { id: 'self', name: 'devbox' }, hosts: linked, config: { hosts: [] } };
    return { docs: [], skills: [], invalidSkills: [] };
  });
  const initialItems = options?.items ?? [];
  const initialQueued = options?.queued ?? [];
  native.invoke.mockImplementation(async (command, args) => {
    if (command === 'rows')
      return {
        entries: [
          ...currentThreads.map(threadEntry),
          ...initialItems.map(itemEntry),
          ...initialQueued.map((message, index) => queuedEntry(message, index + 1)),
        ],
        through: rowSeq,
      };
    if (command === 'views') return { outstandingRequests: [], closable: [] };
    if (command === 'snapshot')
      return {
        warps: [],
        welcome: { threadId: null, dismissed: true },
        config,
        configPath: '/tmp/config.toml',
        home: '/tmp',
        project: null,
        launchThreads: null,
        error: null,
      };
    if (command === 'transcript_page')
      return {
        threadId: args?.threadId,
        items: initialItems.filter((item) => item.threadId === args?.threadId),
        before: null,
      };
    if (
      [
        'frontend_loaded',
        'attach_sync_progress',
        'attach_resumed',
        'attach_badge',
        'set_history_menu',
        'set_tray_state',
        'tail_from',
        'set_thread_menu',
        'set_menu_keys',
        'take_notification_target',
        'take_link',
      ].includes(command)
    )
      return undefined;
    if (command === 'installed_font_families' || command === 'app_notices') return [];
    if (command === 'attach_host') return '';
    if (command === 'vendor_sign_ins') return [];
    throw new Error(`Unexpected IPC command: ${command}`);
  });
  await act(async () => root.render(<App />));
  await vi.waitFor(() =>
    expect(container.querySelector(`[data-thread="${initialThreads[0].id}"]`)).not.toBeNull(),
  );
  // Wait for initial effects (selected thread + availability) to settle.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  return {
    actions,
    addThread(thread: Thread) {
      currentThreads = [...currentThreads, thread];
    },
  };
}

function press(key: string, code: string, shiftKey = false, target: EventTarget = window) {
  const event = new KeyboardEvent('keydown', {
    key,
    code,
    metaKey: true,
    shiftKey,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  return event;
}

function composerInput() {
  return container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
}

function modelButton() {
  return container.querySelector<HTMLButtonElement>('button[aria-label="Model"]')!;
}

async function typeInto(element: HTMLTextAreaElement, value: string, caret = value.length) {
  await act(async () => {
    element.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
      element,
      value,
    );
    element.setSelectionRange(caret, caret);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** The commands reported to usage analytics, in order. */
function reported() {
  return native.invoke.mock.calls
    .filter(([command]) => command === 'usage_track')
    .map(([, args]) => args?.event as { event: string; command?: string })
    .filter(({ event }) => event === 'command_run')
    .map(({ command }) => command);
}

it('reports a cycle shortcut only once it changed the thread', async () => {
  const modelId = `hosted/counted-${run}`;
  const listed = deferred<ModelList>();
  const { actions } = await mountApp(makeThread('t-counted', modelId, 'low'), () => listed.promise);
  // No favorite to go to, and an effort still waiting on the catalog.
  await act(async () => {
    press('?', 'Slash', true);
    press('.', 'Period');
  });
  // Queued behind it, and still no favorite to go to.
  await act(async () => press('?', 'Slash', true));
  expect(reported()).toEqual([]);
  await act(async () => {
    listed.resolve({
      models: [{ id: modelId, api: 'responses', efforts: ['low', 'high'] }],
      errors: [],
    });
  });
  expect(actions).toHaveLength(1);
  expect(reported()).toEqual(['cycle_effort']);
});

it('loads model effort metadata before cycling effort on a fresh launch without opening the picker', async () => {
  const modelId = `hosted/custom-efforts-${run}`;
  const listed = deferred<ModelList>();
  const { actions } = await mountApp(makeThread('t-effort', modelId, 'high'), () => listed.promise);

  // Lazy catalog: opening an available local thread must not eagerly list models.
  expect(backend).not.toHaveBeenCalledWith('models', expect.anything());

  // Cycle effort (Cmd+.) before the picker or Settings has ever opened.
  await act(async () => {
    press('.', 'Period');
  });
  expect(backend).toHaveBeenCalledWith('models', {});
  // Wait until effort metadata arrives; must not commit unsupported `xhigh`.
  expect(actions).toEqual([]);

  await act(async () => {
    listed.resolve({
      models: [{ id: modelId, api: 'responses', efforts: ['low', 'high', 'max'] }],
      errors: [],
    });
  });
  expect(actions).toEqual([
    { action: 'set_model', id: 't-effort', model: modelId, effort: 'max', contextWindow: null },
  ]);

  // Once loaded, the next press cycles synchronously (max -> low) without another models call.
  vi.mocked(backend).mockClear();
  await act(async () => {
    press('.', 'Period');
  });
  expect(backend).not.toHaveBeenCalledWith('models', expect.anything());
  expect(actions.at(-1)).toEqual({
    action: 'set_model',
    id: 't-effort',
    model: modelId,
    effort: 'low',
    contextWindow: null,
  });
});

it('loads model effort metadata before cycling favorite models on a fresh launch', async () => {
  const wide = `hosted/wide-${run}`;
  const narrow = `hosted/narrow-${run}`;
  toggleFavoriteModel(wide);
  toggleFavoriteModel(narrow);
  const { actions } = await mountApp(makeThread('t-fav', wide, 'xhigh'), async () => ({
    models: [
      { id: wide, api: 'responses', efforts: ['low', 'medium', 'high', 'xhigh'] },
      { id: narrow, api: 'responses', efforts: ['low', 'high', 'max'] },
    ],
    errors: [],
  }));

  expect(backend).not.toHaveBeenCalledWith('models', expect.anything());

  await act(async () => {
    press('?', 'Slash', true);
  });
  await vi.waitFor(() => expect(actions).toHaveLength(1));
  // Effort clamps to `high` for `narrow` instead of keeping unsupported `xhigh`.
  expect(actions[0]).toEqual({
    action: 'set_model',
    id: 't-fav',
    model: narrow,
    effort: 'high',
    contextWindow: null,
  });
});

it('applies a pending cold-launch effort cycle even if the thread starts running while models load', async () => {
  const modelId = `hosted/running-${run}`;
  const listed = deferred<ModelList>();
  const { actions } = await mountApp(makeThread('t-run', modelId, 'high'), () => listed.promise);

  await act(async () => {
    press('.', 'Period');
  });
  expect(backend).toHaveBeenCalledWith('models', {});

  // Thread begins running before the model listing resolves.
  await act(async () => {
    emitRow({ ...makeThread('t-run', modelId, 'high'), status: 'running' });
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });

  await act(async () => {
    listed.resolve({
      models: [{ id: modelId, api: 'responses', efforts: ['low', 'high', 'max'] }],
      errors: [],
    });
  });
  expect(actions).toEqual([
    { action: 'set_model', id: 't-run', model: modelId, effort: 'max', contextWindow: null },
  ]);
});

it('recovers effort metadata after an initial failed provider listing ages out', async () => {
  const modelId = `hosted/recover-${run}`;
  let now = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  let attempt = 0;
  const { actions } = await mountApp(makeThread('t-recover', modelId, 'high'), async () => {
    attempt += 1;
    if (attempt === 1) {
      return {
        models: [],
        errors: [{ endpoint: 'hosted', error: '503 Service Unavailable' }],
      };
    }
    return {
      models: [{ id: modelId, api: 'responses', efforts: ['low', 'high', 'max'] }],
      errors: [],
    };
  });

  // First press hits the failing provider and falls back to default efforts (high -> xhigh).
  await act(async () => {
    press('.', 'Period');
  });
  await vi.waitFor(() => expect(actions).toHaveLength(1));
  expect(actions[0]).toEqual({
    action: 'set_model',
    id: 't-recover',
    model: modelId,
    effort: 'xhigh',
    contextWindow: null,
  });

  // After the 30 s error retry window elapses, the next press re-lists and recovers `[low, high, max]`.
  now += 31_000;
  await act(async () => {
    press('.', 'Period');
  });
  await vi.waitFor(() => expect(actions).toHaveLength(2));
  expect(attempt).toBe(2);
  expect(actions[1]).toEqual({
    action: 'set_model',
    id: 't-recover',
    model: modelId,
    effort: 'max',
    contextWindow: null,
  });
});

it('accumulates repeated and mixed cycle shortcuts in order during a cold catalog fetch', async () => {
  const modelId = `hosted/multi-${run}`;
  const listed = deferred<ModelList>();
  const { actions } = await mountApp(
    makeThread('t-multi', modelId, 'minimal'),
    () => listed.promise,
  );

  // Three quick effort presses plus a context press while the cold fetch is still pending.
  await act(async () => {
    press('.', 'Period');
    press('.', 'Period');
    press('.', 'Period');
    press("'", 'Quote');
  });
  expect(vi.mocked(backend).mock.calls.filter(([method]) => method === 'models')).toHaveLength(1);
  expect(actions).toEqual([]);

  await act(async () => {
    listed.resolve({
      models: [{ id: modelId, api: 'responses', efforts: ['minimal', 'low', 'high', 'max'] }],
      errors: [],
    });
  });
  // minimal -> low -> high -> max (3 effort steps) AND 200K -> 1M (context step).
  expect(actions).toEqual([
    { action: 'set_model', id: 't-multi', model: modelId, effort: 'max', contextWindow: 1_000_000 },
  ]);
});

it('discards pending cold-fetch presses when switching threads', async () => {
  const modelId = `hosted/switch-${run}`;
  const listed = deferred<ModelList>();
  const { actions } = await mountApp(
    [makeThread('t-first', modelId, 'high'), makeThread('t-second', modelId, 'high')],
    () => listed.promise,
  );

  await act(async () => {
    press('.', 'Period');
  });
  expect(backend).toHaveBeenCalledWith('models', {});

  // Switch away to t-second and even back to t-first before the fetch resolves:
  // the earlier press must stay discarded.
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-thread="t-second"] .thread-select')!.click();
  });
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-thread="t-first"] .thread-select')!.click();
  });

  await act(async () => {
    listed.resolve({
      models: [{ id: modelId, api: 'responses', efforts: ['low', 'high', 'max'] }],
      errors: [],
    });
  });
  expect(actions).toEqual([]);
});

it('discards pending cold-fetch presses when an overlay opens and closes before resolution', async () => {
  const modelId = `hosted/overlay-${run}`;
  const listed = deferred<ModelList>();
  const { actions } = await mountApp(
    makeThread('t-overlay', modelId, 'high'),
    () => listed.promise,
  );

  await act(async () => {
    press('.', 'Period');
  });
  expect(backend).toHaveBeenCalledWith('models', {});

  // Open the model picker (Cmd+/) and close it before the deferred fetch resolves.
  await act(async () => {
    press('/', 'Slash');
  });
  expect(container.querySelector('.palette')).not.toBeNull();
  await act(async () => {
    [...container.querySelectorAll<HTMLButtonElement>('.palette-actions button')]
      .find((button) => button.textContent === 'Cancel')!
      .click();
  });
  expect(container.querySelector('.palette')).toBeNull();

  await act(async () => {
    listed.resolve({
      models: [{ id: modelId, api: 'responses', efforts: ['low', 'high', 'max'] }],
      errors: [],
    });
  });
  expect(actions).toEqual([]);
});

it('cycles a linked-host thread through the windows that host gives its model', async () => {
  // The host has a Gemini provider; this computer, only Hosted.
  // Give each host its own catalog: context shortcuts load it too.
  linked = [{ id: 'vm-gemini', name: 'vm-ada', state: 'connected', data: 'up' }];
  const thread = { ...makeThread('t-linked', 'gemini/gemini-4-carbon', 'high'), host: 'vm-gemini' };
  const { actions } = await mountApp(thread, async () => ({ models: [], errors: [] }));

  // 1M, the host's default, to its other tier, then back to the default as no choice.
  await act(async () => {
    press("'", 'Quote');
  });
  expect(actions.at(-1)).toMatchObject({ id: 't-linked', contextWindow: 200_000 });
  await act(async () => {
    press("'", 'Quote');
  });
  expect(actions.at(-1)).toMatchObject({ id: 't-linked', contextWindow: null });
  expect(actions).toHaveLength(2);
});

it('loads a remote-only default before cycling context on a cold host', async () => {
  const host = 'vm-router';
  linked = [{ id: host, name: host, state: 'connected', data: 'up' }];
  const model = 'work/vendor/model:free';
  const listed = deferred<ModelList>();
  const { actions } = await mountApp(
    { ...makeThread('t-router', model, 'high'), host },
    () => listed.promise,
  );
  await act(async () => press("'", 'Quote'));
  expect(backend).toHaveBeenCalledWith('models', { host });
  expect(actions).toEqual([]);
  await act(async () =>
    listed.resolve({
      providers: ['work'],
      models: [
        {
          id: model,
          provider: 'work',
          api: 'chat',
          defaultContextWindow: 32_768,
        },
      ],
      errors: [],
    }),
  );
  expect(actions).toEqual([]);
});

it('cycles a linked-host thread by the providers that host’s loaded list names', async () => {
  linked = [{ id: 'vm-host', name: 'vm-ada', state: 'connected', data: 'up' }];
  const thread = { ...makeThread('t-listed', 'gemini/gemini-4-carbon', 'high'), host: 'vm-host' };
  // The host has no Gemini provider: its daemon reads the reference whole.
  const { actions } = await mountApp(thread, async () => ({
    models: [],
    errors: [],
    providers: ['hosted'],
  }));
  // An effort press lists the host's models first.
  await act(async () => {
    press('.', 'Period');
  });
  expect(backend).toHaveBeenCalledWith('models', { host: 'vm-host' });
  await vi.waitFor(() => expect(actions).toHaveLength(1));
  // The generic tiers there: 200K, the default, to 1M.
  await act(async () => {
    press("'", 'Quote');
  });
  expect(actions.at(-1)).toMatchObject({ id: 't-listed', contextWindow: 1_000_000 });
});

it('opens Settings on Providers with Add provider open from the model picker', async () => {
  await mountApp(makeThread('t-add-provider', 'hosted/model-a', 'high'), async () => ({
    models: [{ id: 'hosted/model-a', model: 'model-a', provider: 'hosted', api: 'responses' }],
    errors: [],
  }));
  await act(async () => {
    press('/', 'Slash');
  });
  expect(container.querySelector('.palette')).not.toBeNull();
  const addButton = [
    ...container.querySelectorAll<HTMLButtonElement>('.palette-search button'),
  ].find((button) => button.textContent === 'Add providers');
  expect(addButton).toBeDefined();
  await act(async () => {
    addButton!.click();
  });
  expect(container.querySelector('.palette')).toBeNull();
  expect(container.querySelector('.settings-window')).not.toBeNull();
  expect(container.querySelector('dialog.add-provider')).not.toBeNull();
  // Palette unmount must not steal focus back to the hidden composer behind Settings.
  expect(document.activeElement).not.toBe(
    container.querySelector('textarea[aria-label="Message"]'),
  );
});

it('hides Add provider in the model picker for a shared-daemon client window', async () => {
  await mountApp(
    makeThread('t-shared-client', 'hosted/model-a', 'high'),
    async () => ({
      models: [{ id: 'hosted/model-a', model: 'model-a', provider: 'hosted', api: 'responses' }],
      errors: [],
    }),
    undefined,
    { clientOnly: true },
  );
  await act(async () => {
    press('/', 'Slash');
  });
  expect(container.querySelector('.palette')).not.toBeNull();
  const addButton = [
    ...container.querySelectorAll<HTMLButtonElement>('.palette-search button'),
  ].find((button) => button.textContent === 'Add providers');
  expect(addButton).toBeUndefined();
});

it.each([
  {
    name: 'idle',
    patch: { status: 'idle' as const },
    items: (): Item[] => [],
    queued: (): QueuedMessage[] => [],
  },
  {
    name: 'running',
    patch: { status: 'running' as const },
    items: (): Item[] => [],
    queued: (): QueuedMessage[] => [],
  },
  {
    name: 'waiting for a tool',
    patch: { status: 'running' as const, waitingOnTools: true, runningTools: ['call-1'] },
    items: (): Item[] => [
      {
        id: 'tool-1',
        threadId: 't-state',
        kind: 'tool',
        text: 'Running bash',
        state: 'running',
        tool: { name: 'bash', arguments: { command: 'cargo test' } },
      },
    ],
    queued: (): QueuedMessage[] => [],
  },
  {
    name: 'waiting for an answer',
    patch: { status: 'waiting' as const },
    items: (): Item[] => [
      {
        id: 'question-1',
        threadId: 't-state',
        kind: 'question',
        text: 'Which target?',
        state: 'pending',
        request: {
          id: 'req-q1',
          question: true,
          questions: [{ id: 'q1', question: 'Which target?', options: ['A', 'B'] }],
        },
      },
    ],
    queued: (): QueuedMessage[] => [],
  },
  {
    name: 'waiting for an approval',
    patch: { status: 'waiting' as const },
    items: (): Item[] => [
      {
        id: 'approval-1',
        threadId: 't-state',
        kind: 'approval',
        text: 'Allow bash?',
        state: 'pending',
        request: { id: 'req-a1', question: false },
      },
    ],
    queued: (): QueuedMessage[] => [],
  },
  {
    name: 'running with messages queued',
    patch: { status: 'running' as const },
    items: (): Item[] => [],
    queued: (): QueuedMessage[] => [
      {
        id: 'q-after',
        threadId: 't-state',
        prompt: 'Follow up after turn',
        skills: [],
        attachments: [],
        state: 'queued',
      },
    ],
  },
])(
  'cycles effort, favorite models, and context while $name without losing composer focus or text',
  async ({ patch, items, queued }) => {
    const modelA = `hosted/state-a-${run}`;
    const modelB = `hosted/state-b-${run}`;
    toggleFavoriteModel(modelA);
    toggleFavoriteModel(modelB);
    const pending: Array<{ resolve: () => void }> = [];
    const { actions } = await mountApp(
      { ...makeThread('t-state', modelA, 'low'), ...patch },
      async () => ({
        models: [
          { id: modelA, model: `state-a-${run}`, api: 'responses', efforts: ['low', 'high'] },
          { id: modelB, model: `state-b-${run}`, api: 'responses', efforts: ['low', 'high'] },
        ],
        errors: [],
      }),
      undefined,
      undefined,
      {
        items: items(),
        queued: queued(),
        onSetModel: async (_action, apply) => {
          const gate = deferred<void>();
          pending.push({
            resolve: () => {
              apply();
              gate.resolve();
            },
          });
          await gate.promise;
        },
      },
    );

    const input = composerInput();
    await typeInto(input, 'keep my draft', 4);
    expect(document.activeElement).toBe(input);

    // First press loads the cold catalog and applies effort: low -> high immediately on resolve.
    await act(async () => {
      const event = press('.', 'Period', false, input);
      expect(event.defaultPrevented).toBe(true);
    });
    await vi.waitFor(() => expect(actions).toHaveLength(1));
    expect(modelButton().textContent).toContain('high');
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('keep my draft');
    expect([input.selectionStart, input.selectionEnd]).toEqual([4, 4]);

    // While the first set_model is still pending, cycle favorite model (modelA -> modelB)
    // and context window (200K -> 1M): composer shows each choice immediately.
    await act(async () => {
      expect(press('?', 'Slash', true, input).defaultPrevented).toBe(true);
    });
    expect(modelButton().textContent).toContain(`state-b-${run}`);
    expect(modelButton().textContent).toContain('high');
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('keep my draft');
    expect([input.selectionStart, input.selectionEnd]).toEqual([4, 4]);

    await act(async () => {
      expect(press("'", 'Quote', false, input).defaultPrevented).toBe(true);
    });
    expect(modelButton().textContent).toContain('1M');
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('keep my draft');
    expect([input.selectionStart, input.selectionEnd]).toEqual([4, 4]);

    // Drain the queued set_model intents sequentially.
    while (pending.length) {
      const next = pending.shift()!;
      await act(async () => {
        next.resolve();
      });
    }
    expect(actions).toEqual([
      { action: 'set_model', id: 't-state', model: modelA, effort: 'high', contextWindow: null },
      { action: 'set_model', id: 't-state', model: modelB, effort: 'high', contextWindow: null },
      {
        action: 'set_model',
        id: 't-state',
        model: modelB,
        effort: 'high',
        contextWindow: 1_000_000,
      },
    ]);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('keep my draft');
  },
);

it('handles quick repeated cycle presses while running without dropping steps or flickering on turn updates', async () => {
  const modelA = `hosted/rapid-a-${run}`;
  const modelB = `hosted/rapid-b-${run}`;
  const modelC = `hosted/rapid-c-${run}`;
  toggleFavoriteModel(modelA);
  toggleFavoriteModel(modelB);
  toggleFavoriteModel(modelC);
  const gates: Array<{ resolve: () => void }> = [];
  const { actions } = await mountApp(
    { ...makeThread('t-rapid', modelA, 'low'), status: 'running' },
    async () => ({
      models: [
        {
          id: modelA,
          model: `rapid-a-${run}`,
          api: 'responses',
          efforts: ['low', 'medium', 'high', 'xhigh'],
        },
        {
          id: modelB,
          model: `rapid-b-${run}`,
          api: 'responses',
          efforts: ['low', 'medium', 'high', 'xhigh'],
        },
        {
          id: modelC,
          model: `rapid-c-${run}`,
          api: 'responses',
          efforts: ['low', 'medium', 'high', 'xhigh'],
        },
      ],
      errors: [],
    }),
    undefined,
    undefined,
    {
      onSetModel: async (_action, apply) => {
        const gate = deferred<void>();
        gates.push({
          resolve: () => {
            apply();
            gate.resolve();
          },
        });
        await gate.promise;
      },
    },
  );

  // Warm the catalog with one effort press (low -> medium) and settle it.
  const input = composerInput();
  await typeInto(input, 'still typing', 6);
  await act(async () => {
    press('.', 'Period', false, input);
  });
  await vi.waitFor(() => expect(gates).toHaveLength(1));
  await act(async () => {
    gates.shift()!.resolve();
  });
  expect(actions).toEqual([
    { action: 'set_model', id: 't-rapid', model: modelA, effort: 'medium', contextWindow: null },
  ]);

  // Held key repeat while running prevents typing into the composer without cycling again.
  await act(async () => {
    const repeated = new KeyboardEvent('keydown', {
      key: '.',
      code: 'Period',
      metaKey: true,
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(repeated);
    expect(repeated.defaultPrevented).toBe(true);
  });
  expect(actions).toHaveLength(1);

  // Three quick effort presses and two quick favorite-model presses in a single frame
  // (before React re-renders and while the host is slow to answer).
  await act(async () => {
    press('.', 'Period', false, input); // medium -> high
    press('.', 'Period', false, input); // high -> xhigh
    press('.', 'Period', false, input); // xhigh -> low
    press('?', 'Slash', true, input); // modelA -> modelB
    press('?', 'Slash', true, input); // modelB -> modelC
  });
  // Composer reflects the final choice immediately.
  expect(modelButton().textContent).toContain(`rapid-c-${run}`);
  expect(modelButton().textContent).toContain('low');
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe('still typing');
  expect([input.selectionStart, input.selectionEnd]).toEqual([6, 6]);

  // A running-turn row update carrying the stale host settings must not flicker the composer.
  await act(async () => {
    emitRow({
      ...makeThread('t-rapid', modelA, 'medium'),
      status: 'running',
      runningTools: ['bash-1'],
      waitingOnTools: true,
    });
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
  expect(modelButton().textContent).toContain(`rapid-c-${run}`);
  expect(modelButton().textContent).toContain('low');

  // Drain every queued set_model sequentially and verify zero steps were dropped or duplicated.
  for (let expected = 0; expected < 5; expected++) {
    await vi.waitFor(() => expect(gates.length).toBeGreaterThan(0));
    await act(async () => {
      gates.shift()!.resolve();
    });
  }
  expect(actions.slice(1)).toEqual([
    { action: 'set_model', id: 't-rapid', model: modelA, effort: 'high', contextWindow: null },
    { action: 'set_model', id: 't-rapid', model: modelA, effort: 'xhigh', contextWindow: null },
    { action: 'set_model', id: 't-rapid', model: modelA, effort: 'low', contextWindow: null },
    { action: 'set_model', id: 't-rapid', model: modelB, effort: 'low', contextWindow: null },
    { action: 'set_model', id: 't-rapid', model: modelC, effort: 'low', contextWindow: null },
  ]);
  expect(modelButton().textContent).toContain(`rapid-c-${run}`);
  expect(modelButton().textContent).toContain('low');
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe('still typing');
});

it('works immediately in a new provisional thread and keeps the choice when creation confirms', async () => {
  const modelA = `hosted/new-a-${run}`;
  const modelB = `hosted/new-b-${run}`;
  toggleFavoriteModel(modelA);
  toggleFavoriteModel(modelB);
  const createdGate = deferred<Thread>();
  let createdId = '';
  vi.mocked(workflow).mockImplementation(async (id: string, op: string) => {
    if (op === 'create') {
      createdId = id;
      return createdGate.promise;
    }
    return { prs: [] };
  });

  const { actions, addThread } = await mountApp(
    makeThread('t-existing', modelA, 'high'),
    async () => ({
      models: [
        { id: modelA, model: `new-a-${run}`, api: 'responses', efforts: ['low', 'high', 'max'] },
        { id: modelB, model: `new-b-${run}`, api: 'responses', efforts: ['low', 'high', 'max'] },
      ],
      errors: [],
    }),
    { defaultModel: modelA, defaultEffort: 'high' },
  );

  // Warm the catalog on the existing thread first, then create a new thread with Cmd+N.
  await act(async () => {
    press('.', 'Period');
  });
  await vi.waitFor(() => expect(actions).toHaveLength(1));

  await act(async () => {
    press('n', 'KeyN');
  });
  await vi.waitFor(() => expect(createdId).not.toBe(''));
  const input = composerInput();
  await typeInto(input, 'first message', 5);

  // Cycle effort and favorite model while the new thread is still provisional.
  await act(async () => {
    press('.', 'Period', false, input); // high -> max
    press('?', 'Slash', true, input); // modelA -> modelB
  });
  expect(modelButton().textContent).toContain(`new-b-${run}`);
  expect(modelButton().textContent).toContain('max');
  // Host has not confirmed the new thread yet, so set_model waits.
  expect(actions).toHaveLength(1);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe('first message');

  // Creation reply arrives with the initial defaults (before river-pilot-rows):
  // composer must keep the cycled choice and then send set_model to the host.
  const created: Thread = {
    ...makeThread(createdId, modelA, 'high'),
    rev: 1,
    title: 'New thread',
    untitled: true,
  };
  addThread(created);
  await act(async () => {
    createdGate.resolve(created);
  });
  expect(modelButton().textContent).toContain(`new-b-${run}`);
  expect(modelButton().textContent).toContain('max');
  await vi.waitFor(() => expect(actions).toHaveLength(3));
  expect(actions.slice(1)).toEqual([
    { action: 'set_model', id: createdId, model: modelA, effort: 'max', contextWindow: null },
    { action: 'set_model', id: createdId, model: modelB, effort: 'max', contextWindow: null },
  ]);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe('first message');
});

it('runs cycle commands from the command palette while a thread is running', async () => {
  const modelId = `hosted/palette-run-${run}`;
  const { actions } = await mountApp(
    { ...makeThread('t-cmd-run', modelId, 'low'), status: 'running' },
    async () => ({
      models: [
        { id: modelId, model: `palette-run-${run}`, api: 'responses', efforts: ['low', 'high'] },
      ],
      errors: [],
    }),
  );

  // Open the command palette (Cmd+K), filter to Cycle reasoning effort, and run it.
  await act(async () => {
    press('k', 'KeyK');
  });
  const search = document.querySelector<HTMLInputElement>('.commands input[role="combobox"]')!;
  expect(search).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
      search,
      'Cycle reasoning effort',
    );
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const option = [...document.querySelectorAll<HTMLElement>('.commands [role="option"]')].find(
    (row) => row.textContent?.includes('Cycle reasoning effort'),
  );
  expect(option).toBeDefined();
  expect(option!.getAttribute('aria-disabled')).not.toBe('true');
  await act(async () => {
    option!.click();
  });
  await vi.waitFor(() => expect(actions).toHaveLength(1));
  expect(actions[0]).toEqual({
    action: 'set_model',
    id: 't-cmd-run',
    model: modelId,
    effort: 'high',
    contextWindow: null,
  });
  expect(modelButton().textContent).toContain('high');
});
