// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openUrl } from '@tauri-apps/plugin-opener';
import { act as action, backend } from '../src/api';
import type { ChatgptAccount, ChatgptStatus } from '../src/ChatgptControls';
import { DaemonCapabilities, OpenSettings } from '../src/hooks';
import { problemOf, problemText } from '../src/providerCheck';
import { search } from '../src/AddProvider';
import { loadPresets, resetPresetCacheForTest } from '../src/ProviderSettings';
import { resetProviderLimitsForTest } from '../src/providerLimits';
import { resetProviderBillingForTests } from '../src/providerBilling';
import { Settings } from '../src/Settings';
import { SetupAddProvider } from '../src/SetupAddProvider';
import {
  defaultConfig,
  type Config,
  type ModelList,
  type ProviderConfig,
  type ProviderPreset,
  type Thread,
} from '../src/types';
import type { Updates } from '../src/UpdateControls';

const native = vi.hoisted(() => ({
  statuses: {} as Record<string, ChatgptStatus>,
  calls: [] as [string, Record<string, unknown> | undefined][],
  /** Holds a browser sign-in's start until it settles. */
  beginning: null as Promise<void> | null,
  /** Holds an account's status until it settles. */
  reading: null as Promise<void> | null,
  /** Holds a code sign-in's start until it settles. */
  coding: null as Promise<void> | null,
}));

vi.mock('../src/api', () => ({ act: vi.fn(), backend: vi.fn() }));
// This desktop has both vendor sign-ins' commands, and its accounts answer here.
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string, args?: Record<string, unknown>) => {
    native.calls.push([command, args]);
    if (command === 'vendor_sign_ins') return ['openai', 'anthropic'];
    const account = String(args?.account);
    const status = (native.statuses[account] ??= signedOut());
    if (command === 'sign_in_status') {
      await native.reading;
      return { ...status };
    }
    if (command === 'sign_in_begin') {
      await native.beginning;
      status.pending = true;
      return null;
    }
    if (command === 'sign_in_code_begin') {
      await native.coding;
      Object.assign(status, { pending: true, awaitingCode: true });
      return 'https://auth.example/code';
    }
    if (command === 'sign_in_cancel') {
      status.pending = false;
      return null;
    }
    throw new Error(`no host for ${command}`);
  }),
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn(async () => {}) }));
vi.mock('../src/WorkingFolder', () => ({ WorkingFolder: () => null }));
vi.mock('../src/EditorFontSetting', () => ({ EditorFontSetting: () => null }));
vi.mock('../src/WorktreeSettings', () => ({ WorktreeSettings: () => null }));
vi.mock('../src/PhoneSettings', () => ({ PhoneSettings: () => null }));
vi.mock('../src/HostsSettings', () => ({ HostsSettings: () => null }));

function signedOut(): ChatgptStatus {
  return {
    signedIn: false,
    ready: false,
    requiresReauth: false,
    email: null,
    plan: null,
    pending: false,
    error: null,
  };
}

const updates: Updates = {
  status: null,
  failure: { shown: null, dismiss: vi.fn() },
  goingBack: null,
  goBack: vi.fn(),
  cancelGoBack: vi.fn(),
  open: false,
  setOpen: vi.fn(),
  dismiss: vi.fn(),
  saving: false,
  phase: 'idle',
  progress: null,
  busy: false,
  changingChannel: false,
  checking: false,
  checked: false,
  error: '',
  check: vi.fn(),
  setChannel: vi.fn(),
  install: vi.fn(),
  restart: {
    sequence: null,
    failure: null,
    start: vi.fn(),
    cancel: vi.fn(),
    clearFailure: vi.fn(),
  },
};
const fail = vi.fn();
const close = vi.fn();
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
/** Every test's providers differ, so no model list one test loaded serves another. */
let run = 0;

const signIn = { name: 'Hosted', issuer: 'https://auth.example/hosted', clientId: 'river-pilot' };
const hosted = (id = 'hosted', account = 'hosted', name = 'Hosted'): ProviderConfig => ({
  id,
  name,
  preset: 'hosted',
  api: 'responses',
  baseUrl: 'https://hosted.example/v1',
  credential: `session:${account}`,
});
const keyed = (id: string, name: string, credential = `env:${id.toUpperCase()}_API_KEY`) => ({
  id,
  name,
  preset: id,
  api: 'chat' as const,
  baseUrl: `https://${id}.example/v1`,
  credential,
});
const preset = (
  id: string,
  connect: ProviderPreset['connect'],
  order: number,
  rest: Partial<ProviderPreset> = {},
): ProviderPreset => ({
  id,
  name: id[0].toUpperCase() + id.slice(1),
  description: `${id} for tests.`,
  connect,
  default: false,
  order,
  providers: [
    connect === 'sign-in'
      ? { ...hosted(id, id, rest.name ?? id[0].toUpperCase() + id.slice(1)), preset: id }
      : connect === 'key'
        ? keyed(id, rest.name ?? id[0].toUpperCase() + id.slice(1))
        : {
            ...keyed(id, id[0].toUpperCase() + id.slice(1), 'none'),
            baseUrl: connect === 'local' ? 'http://localhost:9999/v1' : 'https://example.com/v1',
          },
  ],
  ...rest,
});
const PRESETS: ProviderPreset[] = [
  preset('hosted', 'sign-in', 5, {
    name: 'Hosted',
    signIn: 'hosted',
    oauth: signIn,
    firstRun: true,
    providers: [hosted()],
  }),
  preset('lab', 'sign-in', 35, {
    signIn: 'lab',
    oauth: { ...signIn, name: 'Lab' },
    experimental: true,
    notice: 'Billed per token from your lab credit.',
    noticeUrl: 'https://lab.example/usage',
  }),
  preset('openai', 'key', 20, { name: 'OpenAI', keyUrl: 'https://keys.example/openai' }),
  preset('router', 'key', 60, { description: 'Gemini and many more, through one key.' }),
  preset('local', 'local', 200),
  preset('custom', 'custom', 1000, { description: 'Any OpenAI-compatible API.' }),
];

/** What the host answers: presets, model lists and checks, as each test sets them. */
let host: {
  presets: ProviderPreset[];
  models: ModelList;
  check(provider: ProviderConfig): { models: string[] } | { error: string };
};

beforeEach(() => {
  run++;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
  native.statuses = {};
  native.calls = [];
  native.beginning = null;
  native.reading = null;
  native.coding = null;
  host = {
    presets: PRESETS,
    models: { models: [], errors: [], unavailable: [] },
    check: () => ({ models: ['model-a', 'model-b'] }),
  };
  vi.mocked(backend).mockImplementation(async (method, params) => {
    if (method === 'provider_presets') return host.presets;
    if (method === 'models') return host.models;
    if (method === 'check_provider')
      return host.check((params as { provider: ProviderConfig }).provider);
    return { sounds: [] };
  });
  vi.mocked(action).mockResolvedValue(undefined);
  // jsdom lays nothing out, so a row's menu has no size to watch.
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  resetProviderLimitsForTest();
  resetProviderBillingForTests();
  container.remove();
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const settle = () =>
  act(async () => {
    for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });

const chatgptAccount = (status: ChatgptStatus | null = null): ChatgptAccount => ({
  status,
  phase: null,
  error: '',
  act: vi.fn(async () => true),
});

async function show(
  config: Partial<Config>,
  {
    capabilities = ['check_provider'],
    threads = [],
    chatgpt = chatgptAccount(),
    providerId,
  }: {
    capabilities?: string[];
    threads?: Thread[];
    chatgpt?: ChatgptAccount;
    providerId?: string;
  } = {},
) {
  vi.mocked(action).mockClear();
  await act(async () =>
    root.render(
      <DaemonCapabilities value={capabilities}>
        <Settings
          config={{ ...defaultConfig, ...config }}
          configPath="/fixture/config.toml"
          updates={updates}
          chatgpt={chatgpt}
          section={providerId ? { page: 'endpoints', providerId } : 'endpoints'}
          threads={threads}
          close={close}
          fail={fail}
        />
      </DaemonCapabilities>,
    ),
  );
  await settle();
}

/** Settings opened afresh on `config`, as after closing it. */
async function remount(config: Partial<Config>) {
  await act(async () => root.unmount());
  root = createRoot(container);
  await show(config);
}

/** A provider list of its own for this test, so no list another test loaded answers for it. */
const own = (providers: ProviderConfig[]) => [
  ...providers,
  keyed(`spare-${run}`, `Spare ${run}`, 'none'),
];

const buttons = (scope: ParentNode = container) => [...scope.querySelectorAll('button')];
function button(text: string, scope: ParentNode = container) {
  const found = buttons(scope).find((element) => element.textContent === text);
  if (!found)
    throw new Error(
      `no button ${text}: ${buttons(scope)
        .map((b) => b.textContent)
        .join(', ')}`,
    );
  return found;
}
const click = async (element: HTMLElement) => {
  await act(async () => element.click());
  await settle();
};
const labelled = (label: string) =>
  container.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
const row = (id: string) => container.querySelector<HTMLElement>(`[data-provider="${id}"]`)!;
const status = (id: string) => row(id).querySelector('.provider-status')!.textContent;
/** Opens a provider's page from the list, going back to the list from another's first. */
const openRow = async (id: string) => {
  const back = container.querySelector<HTMLElement>('[aria-label="Back to Providers"]');
  if (back) await click(back);
  await click(row(id).querySelector<HTMLElement>('.provider-summary')!);
};
/** Whether `id` shows as its page, in place of the list. */
const paged = (id: string) => !!row(id)?.classList.contains('provider-page');
async function removeProvider(id: string) {
  await openRow(id);
  await click(labelled(`Remove ${id}`));
}
const sheet = () => container.querySelector<HTMLDialogElement>('dialog.add-provider');
const options = () =>
  [...sheet()!.querySelectorAll('[role="option"]')].map(
    (option) => option.querySelector('.add-provider-option-name')!.firstChild!.textContent,
  );
const selected = () =>
  sheet()!.querySelector('[role="option"][aria-selected="true"] .add-provider-option-name')!
    .firstChild!.textContent;
const patches = () =>
  vi.mocked(action).mock.calls.map(([call]) => (call as { patch: Record<string, unknown> }).patch);

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function press(target: Element, key: string) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
  await settle();
}

it('opens the correct sign-in group for a billing link to its second provider', async () => {
  await show(
    {
      providers: own([
        hosted(),
        hosted('work', 'work'),
        { ...hosted('work-messages', 'work'), api: 'messages' },
      ]),
      signIns: { hosted: signIn, work: signIn },
    },
    { providerId: 'work-messages' },
  );
  // Its group's page shows, in place of the list.
  expect(paged('work')).toBe(true);
  expect(row('hosted')).toBeNull();
  expect(container.querySelector('.settings-head h3')!.textContent).toBe('Providers');
  expect(container.querySelector('.provider-page .provider-name')!.textContent).toContain('Hosted');
});

async function openSheet() {
  await click(button('Add provider'));
  expect(sheet()).not.toBeNull();
}

async function choose(name: string) {
  const option = [...sheet()!.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (element) =>
      element.querySelector('.add-provider-option-name')!.firstChild!.textContent === name,
  )!;
  await click(option);
}

it('lists each provider as one row that says how it stands, and opens on a page of its settings', async () => {
  const providers = own([
    hosted(),
    { ...keyed('router', 'Router', 'token'), tokenId: 'id-1' },
    keyed('openai', 'OpenAI'),
  ]);
  host.models = {
    models: [
      ...['a', 'b'].map((model) => ({
        id: `hosted/${model}`,
        provider: 'hosted',
        endpoint: 'hosted',
        group: 'hosted',
        api: 'responses' as const,
      })),
      ...['a', 'b', 'c'].map((model) => ({
        id: `router/${model}`,
        provider: 'router',
        endpoint: 'router',
        group: 'router',
        api: 'chat' as const,
      })),
    ],
    errors: [
      {
        endpoint: 'openai',
        group: 'openai',
        error:
          'listing models: OPENAI_API_KEY is not set in the environment that launched River Pilot',
      },
    ],
    unavailable: [],
  };
  native.statuses.hosted = {
    ...signedOut(),
    signedIn: true,
    ready: true,
    email: 'sam@example.com',
  };
  await show({ providers, signIns: { hosted: signIn } });
  expect(status('hosted')).toBe('sam@example.com');
  expect(row('hosted').querySelector('.provider-count')?.textContent).toBe('2 models');
  expect(status('router')).toBe('Connected');
  expect(status('openai')).toBe('OPENAI_API_KEY isn’t set');
  expect(row('openai').querySelector('[data-tone="error"]')).not.toBeNull();
  // The list says how many need the user, and no more: OpenAI's key is not set, and the
  // spare lists no model.
  expect(container.querySelector('.provider-liststate')!.textContent).toBe('2 need you');
  // A row that is fine says what it has; one that is not offers what fixes it.
  expect(row('router').querySelector('.provider-count')!.textContent).toBe('3 models');
  expect(button('Change key', row('openai'))).not.toBeNull();
  // A row shows no fields.
  expect(labelled('router name')).toBeNull();
  await openRow('router');
  expect(paged('router')).toBe(true);
  expect(container.querySelector('.settings-head h3')!.textContent).toBe('Providers');
  expect(container.querySelector('.provider-page .provider-name')!.textContent).toContain('Router');
  expect(labelled('router name').value).toBe('Router');
  // A stored key never shows, only that it is there.
  expect(row('router').textContent).toContain('Stored');
  expect(row('router').querySelector('input[type="password"]')).toBeNull();
  // The way back shows the list again, the row it left in it.
  await click(labelled('Back to Providers'));
  expect(paged('router')).toBe(false);
  expect(container.querySelector('.settings-head h3')!.textContent).toBe('Providers');
  // What fixes a row opens its page, where its key is.
  await click(button('Change key', row('openai')));
  expect(paged('openai')).toBe(true);
  expect(labelled('router name')).toBeNull();
  expect(row('openai').textContent).toContain('From the environment variable OPENAI_API_KEY');
  expect(row('openai').querySelector('[role="alert"]')!.textContent).toBe(
    'OPENAI_API_KEY isn’t set in the environment River Pilot started from. Paste the key instead, or set the variable and restart River Pilot.',
  );
});

it('lists just this provider’s models on its page, including grouped and legacy endpoints', async () => {
  const providers = own([
    hosted(),
    { ...hosted('messages'), api: 'messages' },
    keyed('other', 'Other'),
  ]);
  native.statuses.hosted = { ...signedOut(), signedIn: true, ready: true };
  host.models.models = [
    { id: 'hosted/shared', model: 'shared', provider: 'hosted', group: 'hosted', api: 'responses' },
    {
      id: 'messages/shared',
      model: 'shared',
      endpoint: 'messages',
      group: 'hosted',
      api: 'messages',
    },
    { id: 'hosted/legacy', model: 'legacy', endpoint: 'hosted', api: 'responses' },
    { id: 'messages/legacy', model: 'legacy', endpoint: 'messages', api: 'messages' },
    { id: 'other/shared', provider: 'other', api: 'chat' },
  ];
  await show({ providers, signIns: { hosted: signIn } });
  expect(row('hosted').querySelector('.provider-count')?.textContent).toBe('4 models');
  expect(container.querySelector('.provider-models')).toBeNull();
  vi.mocked(backend).mockClear();
  // The whole line opens its page, not only its name.
  await act(async () => {
    row('hosted')
      .querySelector('.provider-chevron')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  const listed = () =>
    [...container.querySelectorAll('.provider-models li code')].map((item) => item.textContent);
  expect(paged('hosted')).toBe(true);
  expect(listed().sort()).toEqual([
    'hosted/legacy',
    'hosted/shared',
    'messages/legacy',
    'messages/shared',
  ]);
  // Escape leaves the page for the list, and Settings stays open.
  await press(container, 'Escape');
  expect(paged('hosted')).toBe(false);
  expect(listed()).toEqual([]);
  expect(close).not.toHaveBeenCalled();
  await openRow('other');
  expect(listed()).toEqual(['other/shared']);
  expect(labelled('other name')).not.toBeNull();
  expect(vi.mocked(backend).mock.calls.some(([method]) => method === 'models')).toBe(false);
  expect(patches()).toEqual([]);
});

it('shows the current listing on its page, searchable, and flags results retained after a failure', async () => {
  const providers = own([keyed('google', 'Google')]);
  const model = (name: string) => ({
    id: `google/${name}`,
    model: name,
    provider: 'google',
    endpoint: 'google',
    api: 'interactions' as const,
  });
  const original = Array.from({ length: 24 }, (_, i) => model(`model-${i}`));
  host.models = { models: original, errors: [] };
  await show({ providers });
  await openRow('google');
  const models = () => row('google').querySelector<HTMLElement>('.provider-models')!;
  const listed = () => models().querySelectorAll('li');
  expect(status('google')).toContain('24 models');
  // A long list shows its first few, and the rest when asked.
  expect(listed()).toHaveLength(6);
  await click(button('Show all 24', models()));
  expect(listed()).toHaveLength(24);
  host.models = { models: [...original, model('gemini-4-neon')], errors: [] };
  await click(labelled('Refresh providers'));
  expect(status('google')).toContain('25 models');
  expect(listed()).toHaveLength(25);
  expect(models().querySelector('[title="google/gemini-4-neon"] code')!.textContent).toBe(
    'gemini-4-neon',
  );
  await type(labelled('Search Google models'), 'neon');
  expect([...listed()].map((item) => item.querySelector('code')!.textContent)).toEqual([
    'gemini-4-neon',
  ]);
  await type(labelled('Search Google models'), '');
  host.models = { models: [], errors: [{ endpoint: 'google', error: 'connection refused' }] };
  await click(labelled('Refresh providers'));
  expect(models().textContent).toContain('may be out of date');
  expect(listed()).toHaveLength(25);
  host.models = { models: [], errors: [] };
  await click(labelled('Refresh providers'));
  expect(status('google')).toBe('No models listed');
  expect(row('google').querySelector('.provider-models')).toBeNull();
  expect(patches()).toEqual([]);
});

it('shows the current plan once and lets the user refresh it without opening a second disclosure', async () => {
  native.statuses.hosted = { ...signedOut(), signedIn: true, ready: true };
  const fallback = vi.mocked(backend).getMockImplementation()!;
  let displayName = 'Starter';
  vi.mocked(backend).mockImplementation(async (method, params) =>
    method === 'refresh_provider_billing'
      ? {
          accounts: ['hosted'],
          billing: [
            {
              account: 'hosted',
              name: 'Hosted',
              signIn: 1,
              plan: { displayName, planId: 'free', priceKind: 'free' },
            },
          ],
        }
      : fallback(method, params),
  );
  await show({ providers: own([hosted()]), signIns: { hosted: signIn } });
  await openRow('hosted');
  const billing = row('hosted').querySelector<HTMLElement>(
    'section[aria-label="Hosted plan and billing"]',
  )!;
  expect(billing.closest('details')).toBeNull();
  expect(row('hosted').textContent?.match(/Starter/g)).toHaveLength(1);
  displayName = 'Updated plan';
  expect(buttons(billing)).toHaveLength(0);
  const refresh = container.querySelectorAll<HTMLButtonElement>(
    'button[aria-label="Refresh providers"]',
  );
  expect(refresh).toHaveLength(1);
  vi.mocked(backend).mockClear();
  await click(refresh[0]);
  expect(vi.mocked(backend).mock.calls.map(([method]) => method)).toEqual(
    expect.arrayContaining([
      'models',
      'refresh_provider_billing',
      'provider_limits',
      'refresh_provider_wallets',
    ]),
  );
  expect(billing.textContent).toContain(displayName);
  expect(billing.textContent).not.toContain('Starter');
});

it('keeps usage on its own row and page across refreshes, unsaved edits and account changes', async () => {
  const chat = { ...hosted('chatgpt', 'chatgpt', 'ChatGPT'), preset: 'chatgpt' };
  host.presets = [
    ...PRESETS,
    preset('chatgpt', 'sign-in', 10, { name: 'ChatGPT', signIn: 'chatgpt', providers: [chat] }),
  ];
  const ready = { ...signedOut(), signedIn: true, ready: true, email: 'fixture@example.invalid' };
  const chatgpt = chatgptAccount({ ...ready, plan: 'Pro' });
  native.statuses.hosted = { ...ready, email: 'team@example.invalid' };
  const fallback = vi.mocked(backend).getMockImplementation()!;
  vi.mocked(backend).mockImplementation(async (method, params) =>
    method === 'provider_limits'
      ? {
          accounts: ['hosted', 'chatgpt'],
          limits: [
            {
              account: 'hosted',
              name: 'Hosted',
              signIn: 1,
              checkedAt: '2026-12-03T14:05:00Z',
              windows: [{ id: 'daily', label: 'Daily', remainingPercent: 62 }],
            },
            {
              account: 'chatgpt',
              name: 'ChatGPT',
              signIn: 1,
              windows: [],
              credits: { balance: '7.25', unlimited: false, hasCredits: true },
            },
          ],
        }
      : fallback(method, params),
  );
  const config = {
    providers: own([
      hosted(),
      { ...hosted('second-api', 'hosted'), api: 'messages' },
      chat,
      keyed('router', 'Router'),
    ]),
    signIns: { hosted: signIn },
  };
  await show(config, { chatgpt });
  expect(row('chatgpt').textContent).toContain('7.25 credits left');
  expect(row('chatgpt').querySelector('[role="progressbar"]')).toBeNull();
  expect(container.querySelectorAll('.provider-limits-inline')).toHaveLength(2);
  expect(row('hosted').querySelector('.provider-limits-inline')?.textContent).toBe('Daily 62%');
  expect(row('hosted').textContent).toContain('team@example.invalid');
  expect(row('hosted').textContent).not.toContain('7.25');
  await openRow('router');
  const endpoint = labelled('router base URL');
  expect(endpoint.value).toBe('https://router.example/v1');
  await type(endpoint, 'https://staged.example/v1');
  // A page keeps Refresh, and what is being typed on it through one.
  await click(
    container.querySelector<HTMLButtonElement>('button[aria-label="Refresh providers"]')!,
  );
  expect(labelled('router base URL')).toBe(endpoint);
  expect(endpoint.value).toBe('https://staged.example/v1');
  expect(labelled('router name').value).toBe('Router');
  expect(row('router').querySelector('[aria-label="Replace router key"]')).not.toBeNull();
  expect(action).not.toHaveBeenCalled();
  // The list again: each account's own usage, read afresh.
  await click(labelled('Back to Providers'));
  expect(row('hosted').querySelector('.provider-limits-inline')?.textContent).toBe('Daily 62%');
  expect(row('hosted').textContent).not.toContain('7.25');
  expect(action).not.toHaveBeenCalled();
  await show(config, { chatgpt: { ...chatgpt, stale: true } });
  expect(row('chatgpt').querySelector('.provider-limits-inline')).toBeNull();
  expect(row('chatgpt').querySelector('a')).toBeNull();
  expect(container.textContent).not.toContain('7.25');
  await openRow('hosted');
  expect(labelled('hosted base URL')).toBeNull();
  expect(row('hosted').textContent).toContain('Messages');
  // Its page shows the limit in full, once: a meter, in place of the row's summary.
  expect(row('hosted').querySelector('.provider-limits-inline')).toBeNull();
  const meters = row('hosted').querySelectorAll('[role="progressbar"]');
  expect(meters).toHaveLength(1);
  expect(meters[0].getAttribute('aria-valuenow')).toBe('62');
  const footer = row('hosted').querySelector('.provider-details')!.lastElementChild!;
  expect(footer.getAttribute('datetime')).toBe('2026-12-03T14:05:00Z');
});

it('keeps Sign out with the account identity and opens help without closing Settings', async () => {
  const chat = { ...hosted('chatgpt', 'chatgpt', 'ChatGPT'), preset: 'chatgpt' };
  host.presets = [
    ...PRESETS,
    preset('chatgpt', 'sign-in', 10, { name: 'ChatGPT', signIn: 'chatgpt', providers: [chat] }),
  ];
  const chatgpt = chatgptAccount({
    ...signedOut(),
    signedIn: true,
    ready: true,
    plan: 'pro',
    email: 'test@example.invalid',
  });
  await show({ providers: own([chat]) }, { chatgpt });
  expect(buttons(row('chatgpt'))).toEqual([row('chatgpt').querySelector('.provider-summary')]);
  await click(button('How providers work'));
  const guide = container.querySelector('dialog[open]')!;
  expect(guide.querySelectorAll('code')).toHaveLength(3);
  await press(guide.querySelector('button')!, 'Escape');
  expect(container.querySelector('dialog')).toBeNull();
  expect(close).not.toHaveBeenCalled();
  await openRow('chatgpt');
  expect(row('chatgpt').querySelector('.reset-link')).toBeNull();
  // Its name and Remove are on its page, apart from its account.
  expect(labelled('chatgpt name').closest('section[aria-label="ChatGPT account"]')).toBeNull();
  expect(row('chatgpt').querySelector('[aria-label="Remove chatgpt"]')).not.toBeNull();
  const identity = row('chatgpt').querySelector<HTMLElement>(
    'section[aria-label="ChatGPT account"]',
  )!;
  expect(identity.querySelector('[role="status"]')?.textContent).toContain('test@example.invalid');
  await click(button('Sign out', identity));
  expect(chatgpt.act).toHaveBeenCalledWith('sign_out');
});

it('saves a provider’s edits as the whole provider list, keeping the others', async () => {
  await show({});
  await openRow('openai');
  await type(labelled('openai base URL'), 'https://openai.example/v1');
  await openRow('anthropic');
  await click(row('anthropic').querySelector<HTMLElement>('[aria-label="Replace anthropic key"]')!);
  await type(labelled('anthropic key'), 'env:MY_ANTHROPIC_KEY');
  expect(action).not.toHaveBeenCalled();
  await click(button('Done'));
  expect(action).toHaveBeenCalledExactlyOnceWith({
    action: 'set_config',
    patch: {
      providers: defaultConfig.providers.map((provider) =>
        provider.id === 'openai'
          ? { ...provider, baseUrl: 'https://openai.example/v1' }
          : provider.id === 'anthropic'
            ? { ...provider, credential: 'env:MY_ANTHROPIC_KEY', tokenId: undefined }
            : provider,
      ),
    },
  });
});

it('keeps a key field while a key is typed into it character by character', async () => {
  await show({});
  await openRow('anthropic');
  await click(row('anthropic').querySelector<HTMLElement>('[aria-label="Replace anthropic key"]')!);
  const field = labelled('anthropic key');
  let text = '';
  for (const character of 'sk-abc') {
    text += character;
    await type(field, text);
    expect(labelled('anthropic key')).toBe(field);
  }
  expect(action).not.toHaveBeenCalled();
  await click(button('Done'));
  expect(action).toHaveBeenCalledExactlyOnceWith({
    action: 'set_config',
    patch: {
      providers: defaultConfig.providers.map((provider) =>
        provider.id === 'anthropic'
          ? { ...provider, credential: 'token:sk-abc', tokenId: undefined }
          : provider,
      ),
    },
  });
});

it('shows a stored key as set and saves only a replacement', async () => {
  const secret = 'test-secret-123';
  const providers = [
    { ...defaultConfig.providers[0], credential: 'token', tokenId: 'id-1' },
    { ...defaultConfig.providers[1], credential: `token:${secret}` },
  ];
  await show({ providers });
  await openRow('openai');
  await openRow('anthropic');
  expect(container.innerHTML).not.toContain(secret);
  expect([...container.querySelectorAll('input')].map((input) => input.value)).not.toContain(
    'token',
  );
  await openRow('openai');
  expect(row('openai').textContent).toContain('Stored');
  await click(row('openai').querySelector<HTMLElement>('[aria-label="Replace openai key"]')!);
  const replacement = row('openai').querySelector<HTMLInputElement>('input[type="password"]')!;
  expect(replacement.value).toBe('');
  await type(replacement, 'sk-new-key');
  await click(button('Done'));
  expect(action).toHaveBeenCalledExactlyOnceWith({
    action: 'set_config',
    patch: {
      providers: [
        { ...providers[0], credential: 'token:sk-new-key', tokenId: undefined },
        providers[1],
      ],
    },
  });
});

it('shows a key-backed session as a stored key, not a missing sign-in', async () => {
  const provider = { ...keyed('openai', 'OpenAI'), credential: 'session:key-1234abcd-openai' };
  const providers = own([provider]);
  await show({ providers });
  await openRow('openai');
  expect(status('openai')).toBe('No models listed');
  expect(row('openai').textContent).toContain('Stored');
  expect(row('openai').textContent).not.toContain('Sign-in not set up');
  expect(row('openai').textContent).not.toContain('No sign-in named');
  await click(row('openai').querySelector<HTMLElement>('[aria-label="Replace openai key"]')!);
  const replacement = row('openai').querySelector<HTMLInputElement>('input[type="password"]')!;
  await type(replacement, 'sk-new-key');
  await click(button('Done'));
  expect(action).toHaveBeenCalledExactlyOnceWith({
    action: 'set_config',
    patch: {
      providers: providers.map((entry) =>
        entry.id === 'openai'
          ? { ...entry, credential: 'token:sk-new-key', tokenId: undefined }
          : entry,
      ),
    },
  });
});

it('saves a cleared provider name, which falls back to its id', async () => {
  await show({});
  await openRow('anthropic');
  const name = labelled('anthropic name');
  expect(name.placeholder).toBe('anthropic');
  const unnamed = defaultConfig.providers.map((provider) =>
    provider.id === 'anthropic' ? { ...provider, name: '' } : provider,
  );
  await type(name, 'A');
  await type(name, '');
  await click(button('Done'));
  expect(action).toHaveBeenLastCalledWith({ action: 'set_config', patch: { providers: unnamed } });
  // Opened afresh on the name it had, cleared and left, it saves on blur.
  await remount({});
  await openRow('anthropic');
  await type(labelled('anthropic name'), '');
  await act(async () =>
    labelled('anthropic name').dispatchEvent(new FocusEvent('focusout', { bubbles: true })),
  );
  expect(action).toHaveBeenCalledExactlyOnceWith({
    action: 'set_config',
    patch: { providers: unnamed },
  });
});

it('rechecks failures from a row, its page and the refresh button, clearing resolved issues', async () => {
  const providers = own([keyed('router', 'Router', 'token')]);
  const server = providers[1].id;
  host.models = {
    models: [{ id: 'router/fast', provider: 'router', endpoint: 'router', api: 'chat' }],
    unavailable: [],
    errors: [
      { endpoint: 'router', error: 'models: HTTP 401 Unauthorized' },
      { endpoint: server, error: 'Timed out listing Local’s models' },
    ],
  };
  await show({ providers });
  expect(row('router').querySelector('.provider-count')?.textContent).toBe('1 model');
  await click(button('Replace key', row('router')));
  expect(paged('router')).toBe(true);
  await click(labelled('Back to Providers'));
  const reads = () =>
    vi.mocked(backend).mock.calls.filter(([method]) => method === 'models').length;
  const initial = reads();
  await click(button('Check again', row(server)));
  expect(reads()).toBeGreaterThan(initial);
  const checked = reads();
  await openRow(server);
  await click(labelled('Refresh providers'));
  await click(labelled('Back to Providers'));
  expect(reads()).toBeGreaterThan(checked);
  host.models = {
    models: providers.map(({ id }) => ({
      id: `${id}/fast`,
      provider: id,
      endpoint: id,
      api: 'chat',
    })),
    errors: [],
    unavailable: [],
  };
  await click(labelled('Refresh providers'));
  for (const { id } of providers) expect(status(id)).toContain('Connected');
  expect(container.querySelector('.provider-liststate')?.textContent ?? '').not.toContain('need');
});

it('lists providers without a second model selector or rewriting a bare default', async () => {
  const providers = own([keyed('zulu', 'Zulu'), keyed('alpha', 'Alpha')]);
  host.models.models = ['alpha', 'zulu'].map((id) => ({
    id: `${id}/shared`,
    model: 'shared',
    provider: id,
    endpoint: id,
    group: id,
    api: 'chat',
  }));
  await show({ providers, defaultModel: 'shared' });
  expect(row('zulu')).not.toBeNull();
  expect(
    container.querySelector('.provider-list')!.parentElement!.querySelector('select'),
  ).toBeNull();
  expect(action).not.toHaveBeenCalled();
});

it('switches the default between providers using model stars', async () => {
  const providers = own([keyed('router', 'Router')]);
  host.models.models = providers.map(({ id }) => ({
    id: `${id}/fast`,
    provider: id,
    endpoint: id,
    api: 'chat',
    model: 'fast',
  }));
  const [router, spare] = host.models.models;
  await show({ providers, defaultModel: spare.id });
  await openRow('router');
  await click(container.querySelector<HTMLButtonElement>('.provider-start')!);
  expect(patches().at(-1)?.defaultModel).toBe(router.id);
  await show({ providers, defaultModel: router.id });
  await openRow('router');
  expect(row('router').querySelector('.provider-start')?.getAttribute('aria-pressed')).toBe('true');
  await openRow(providers[1].id);
  await click(container.querySelector<HTMLButtonElement>('.provider-start')!);
  expect(patches().at(-1)?.defaultModel).toBe(spare.id);
  await show({ providers, defaultModel: spare.id });
  await click(labelled('Back to Providers'));
  await openRow(providers[1].id);
  expect(container.querySelector('.provider-start')?.getAttribute('aria-pressed')).toBe('true');
});

it('removes unused providers immediately and asks before removing one that threads use', async () => {
  const thread = (id: string, model: string, rest: Partial<Thread> = {}) =>
    ({ id, model, placement: 'active', title: id, ...rest }) as Thread;
  await show(
    {},
    {
      threads: [
        thread('a', 'google/gemini-4'),
        thread('b', 'google/gemini-4-flash'),
        // Retired, deleted, or on another host: none of them uses this host's provider.
        thread('c', 'google/gemini-4', { placement: 'retired' }),
        thread('d', 'google/gemini-4', { deleted: true }),
        thread('e', 'google/gemini-4', { host: 'elsewhere' }),
        thread('f', 'openai/gpt-5.5', { host: 'elsewhere' }),
      ],
    },
  );
  const ids = (call: number) =>
    (patches()[call].providers as ProviderConfig[]).map((provider) => provider.id);
  await removeProvider('openai');
  expect(ids(0)).toEqual(['anthropic', 'google']);
  expect(row('google').querySelector('.provider-count')?.textContent).not.toContain('threads');
  // Its page says what uses it, beside Remove.
  await openRow('google');
  expect(row('google').querySelector('.provider-danger')!.textContent).toContain(
    '2 threads use Google.',
  );
  expect(
    [...row('google').querySelectorAll('.provider-threads li span')].map(
      (item) => item.textContent,
    ),
  ).toEqual(['a', 'b']);
  await click(row('google').querySelector<HTMLElement>('[aria-label="Remove google"]')!);
  expect(patches()).toHaveLength(1);
  const confirm = row('google').querySelector('.provider-confirm')!;
  // No other provider lists a model here, so there is nowhere to move them.
  expect(confirm.textContent).toContain('2 threads use Google. It will need another model');
  expect(confirm.querySelector('select')).toBeNull();
  expect(document.activeElement).toBe(button('Remove Google'));
  await click(button('Cancel', confirm));
  expect(row('google').querySelector('.provider-confirm')).toBeNull();
  await click(row('google').querySelector<HTMLElement>('[aria-label="Remove google"]')!);
  await click(button('Remove Google'));
  // Each change goes on from the one before, though the host has not shown it back.
  expect(ids(1)).toEqual(['anthropic']);
  // Gone, its page gives way to the list.
  expect(row('google')).toBeNull();
  expect(row('anthropic')).not.toBeNull();
});

it.each([false, true])(
  'keeps additions during delayed removal (navigate away: %s)',
  async (navigate) => {
    const providers = own([keyed('google', 'Google'), keyed('openai', 'OpenAI')]);
    host.models = {
      models: [
        {
          id: 'openai/gpt',
          model: 'gpt',
          provider: 'openai',
          endpoint: 'openai',
          group: 'openai',
          api: 'chat',
        },
      ],
      errors: [],
      unavailable: [],
      providers: providers.map(({ id }) => id),
    };
    const alternate = { ...host.models.models[0], id: 'openai/other', model: 'other' };
    host.models.models.push(alternate);
    const thread = { id: 'a', title: 'A', model: 'google/shared', placement: 'active' } as Thread;
    await show(
      { providers, defaultModel: 'google/shared' },
      { threads: [thread], capabilities: [] },
    );
    await removeProvider('google');
    const move = deferred<undefined>();
    vi.mocked(action).mockImplementationOnce(() => move.promise);
    await click(button('Remove Google'));
    expect(action).toHaveBeenCalledWith(expect.objectContaining({ action: 'set_model' }));
    await press(container.querySelector('dialog')!, 'Escape');
    expect(container.querySelector('.provider-confirm')).toBeNull();
    if (navigate) {
      await click(button('General'));
      expect(row('google')).toBeNull();
      await click(button('Providers'));
      await settle();
    } else {
      await click(labelled('Back to Providers'));
    }
    await openSheet();
    await choose('Router');
    await type(labelled('API key'), 'sk-router');
    await click(button('Connect', sheet()!));
    await click(button('Done', sheet()!));
    expect(row('router')).not.toBeNull();
    await openRow('openai');
    await click(
      container.querySelector<HTMLButtonElement>(`[title="${alternate.id}"] .provider-start`)!,
    );
    const before = patches();
    expect(before.at(-1)?.defaultModel).toBe(alternate.id);
    await act(async () => move.settle(undefined));
    expect(
      patches()
        .slice(before.length)
        .some((patch) => patch.defaultModel),
    ).toBe(false);
    if (navigate) {
      expect(patches()).toEqual(before);
      return;
    }
    const saved = patches().at(-1)!.providers as ProviderConfig[];
    expect(saved.map(({ id }) => id)).toEqual([
      ...providers.slice(1).map(({ id }) => id),
      'router',
    ]);
    expect(saved.at(-1)!.credential).toBe('token');
  },
);

it('moves a removed provider’s threads to models that stay, and removes nothing when one cannot move', async () => {
  const thread = (id: string, model: string, rest: Partial<Thread> = {}) =>
    ({ id, model, effort: 'high', placement: 'active', title: id, ...rest }) as Thread;
  const listed = (provider: string, model: string) => ({
    id: `${provider}/${model}`,
    model,
    provider,
    endpoint: provider,
    group: provider,
    api: 'chat' as const,
  });
  const providers = own([
    keyed('google', 'Google'),
    keyed('openai', 'OpenAI'),
    keyed('anthropic', 'Anthropic'),
  ]);
  host.models = {
    models: [
      listed('google', 'shared'),
      listed('google', 'only-here'),
      listed('openai', 'gpt'),
      listed('anthropic', 'shared'),
    ],
    errors: [],
    unavailable: [],
    providers: providers.map((provider) => provider.id),
  };
  const threads = [thread('a', 'google/shared'), thread('b', 'google/only-here')];
  await show({ providers, defaultModel: 'google/shared' }, { threads });
  await removeProvider('google');
  const confirm = () => row('google').querySelector<HTMLElement>('.provider-confirm')!;
  const target = (title: string) =>
    confirm().querySelector<HTMLSelectElement>(`[aria-label="Model for ${title}"]`)!;
  // Each thread goes to the same model on another provider, else to the first there is.
  expect(target('a').value).toBe('anthropic/shared');
  expect(target('b').value).toBe('openai/gpt');
  expect([...target('a').options].map((option) => option.value)).not.toContain('google/shared');
  expect(confirm().textContent).toContain('New threads start on anthropic/shared from now on.');
  // A thread that cannot move keeps the provider: nothing is removed.
  vi.mocked(action).mockImplementation(async (call) => {
    if ((call as { action: string }).action === 'set_model') throw new Error('thread is busy');
  });
  await click(button('Remove Google'));
  expect(fail).toHaveBeenCalledTimes(1);
  expect(confirm().querySelector('[role="alert"]')!.textContent).toContain('nothing was removed');
  expect(patches().filter(Boolean)).toEqual([]);
  vi.mocked(action).mockReset();
  vi.mocked(action).mockResolvedValue(undefined);
  await act(async () => {
    target('b').value = 'anthropic/shared';
    target('b').dispatchEvent(new Event('change', { bubbles: true }));
  });
  await show(
    { providers, defaultModel: 'google/shared' },
    { threads: [...threads, thread('c', 'google/shared'), thread('d', 'google/shared')] },
  );
  expect(target('c').value).toBe('anthropic/shared');
  await act(async () => {
    target('d').value = '';
    target('d').dispatchEvent(new Event('change', { bubbles: true }));
  });
  await click(button('Remove Google'));
  const calls = vi.mocked(action).mock.calls.map(([call]) => call);
  expect(calls.slice(0, 3)).toEqual([
    { action: 'set_model', id: 'a', model: 'anthropic/shared', effort: 'high' },
    { action: 'set_model', id: 'b', model: 'anthropic/shared', effort: 'high' },
    { action: 'set_model', id: 'c', model: 'anthropic/shared', effort: 'high' },
  ]);
  // Then new threads, then the provider itself.
  expect(calls.slice(3)).toEqual([
    { action: 'set_config', patch: { defaultModel: 'anthropic/shared' } },
    { action: 'set_config', patch: { providers: providers.slice(1) } },
  ]);
});

it('shows and removes one sign-in’s providers together', async () => {
  const second = 'hosted-1a2b3c4d5e6f4a1b8c2d3e4f5a6b7c8d';
  const [lead, openai, ...rest] = ['lead', 'openai', 'anthropic', 'google'].map((id) =>
    keyed(id, id),
  );
  const providers = [
    lead,
    hosted(),
    openai,
    { ...hosted('hosted-messages', 'hosted', 'Hosted · Messages'), api: 'messages' as const },
    {
      ...hosted('hosted-interactions', 'hosted', 'Hosted · Interactions'),
      api: 'interactions' as const,
    },
    hosted('hosted-2', second, 'Hosted 2'),
    { ...hosted('hosted-messages-2', second, 'Hosted · Messages 2'), api: 'messages' as const },
    ...rest,
  ];
  const config = {
    providers,
    signIns: { hosted: signIn, [second]: { ...signIn, name: 'Hosted 2' } },
  };
  await remount(config);
  const rows = [...container.querySelectorAll<HTMLElement>('[data-provider]')].map(
    (element) => element.dataset.provider,
  );
  expect(rows).toEqual(['lead', 'hosted', 'openai', 'hosted-2', 'anthropic', 'google']);
  expect(container.textContent).not.toContain('Hosted · Messages');
  await openRow('hosted');
  expect(row('hosted').textContent).toContain(
    'Its models read as hosted/model, through the Responses, Messages and Interactions APIs.',
  );
  // Its sign-in, once, without its name again.
  expect(row('hosted').querySelectorAll('section[aria-label="Hosted account"]')).toHaveLength(1);
  expect(row('hosted').querySelector('section[aria-label="Hosted account"] h3')).toBeNull();
  const ids = () => (patches()[0].providers as ProviderConfig[]).map((provider) => provider.id);
  await click(row('hosted').querySelector<HTMLElement>('[aria-label="Remove hosted"]')!);
  expect(ids()).toEqual(['lead', 'openai', 'hosted-2', 'hosted-messages-2', 'anthropic', 'google']);
});

it('offers a signed-out account’s sign-in on its row', async () => {
  await show({ providers: own([hosted()]), signIns: { hosted: signIn } });
  expect(status('hosted')).toBe('Not signed in');
  await click(button('Sign in', row('hosted')));
  expect(native.calls).toContainEqual(['sign_in_begin', { account: 'hosted' }]);
  expect(status('hosted')).toBe('Signing in…');
});

it('picks a preset from a list grouped by how one connects, searchable by keyboard', async () => {
  await show({ providers: own([hosted()]), signIns: { hosted: signIn } });
  await openSheet();
  const search = labelled('Search providers');
  expect(document.activeElement).toBe(search);
  expect(
    [...sheet()!.querySelectorAll('.add-provider-section')].map((heading) => heading.textContent),
  ).toEqual([
    // The fixture's local server answers, so it is found before anything is picked.
    'Found on this computer',
    'Sign in with an account',
    'Use an API key',
    'Run your own',
  ]);
  expect(options()).toEqual(['Hosted', 'Lab', 'OpenAI', 'Router', 'Local', 'Custom']);
  const badges = (name: string) =>
    [
      ...[...sheet()!.querySelectorAll('[role="option"]')]
        .find(
          (option) =>
            option.querySelector('.add-provider-option-name')!.firstChild!.textContent === name,
        )!
        .querySelectorAll('.settings-badge'),
    ].map((badge) => badge.textContent);
  expect(badges('Hosted')).toEqual(['Added']);
  expect(badges('Lab')).toEqual(['Experimental']);
  // The best match by name first; what a preset says of itself finds it too.
  await type(search, 'gemini');
  expect(options()).toEqual(['Router']);
  await type(search, 'o');
  expect(options()[0]).toBe('OpenAI');
  // A custom server is found by what it says it speaks, its name no longer saying so.
  expect(options()).toContain('Custom');
  await type(search, '');
  await press(search, 'ArrowDown');
  await press(search, 'ArrowDown');
  expect(selected()).toBe('OpenAI');
  await press(search, 'ArrowUp');
  expect(selected()).toBe('Lab');
  await press(search, 'End');
  expect(selected()).toBe('Custom');
  await type(search, 'nothing like it');
  expect(sheet()!.textContent).toContain('No provider matches “nothing like it”.');
  await click(button('Connect any OpenAI-compatible server', sheet()!));
  expect(labelled('Provider base URL')).not.toBeNull();
  // Escape goes back a step, clears a search, then closes, and never closes Settings.
  await press(labelled('Provider base URL'), 'Escape');
  expect(labelled('Search providers')).not.toBeNull();
  await type(labelled('Search providers'), 'open');
  await press(labelled('Search providers'), 'Escape');
  expect(labelled('Search providers').value).toBe('');
  await press(labelled('Search providers'), 'Escape');
  expect(sheet()).toBeNull();
  expect(close).not.toHaveBeenCalled();
});

it('checks a key before saving it, says why one fails, and saves one that lists models', async () => {
  const providers = own([]);
  host.check = (provider) =>
    provider.credential === 'token:sk-wrong'
      ? { error: 'models: HTTP 401 Unauthorized: Incorrect API key provided' }
      : { models: ['gpt-a', 'gpt-b', 'gpt-c'] };
  await show({ providers });
  await openSheet();
  await choose('OpenAI');
  expect(sheet()!.querySelector('a')!.textContent).toBe('Get one at keys.example');
  const connect = () => button('Connect', sheet()!);
  expect(connect().disabled).toBe(true);
  expect(document.activeElement).toBe(labelled('API key'));
  await type(labelled('API key'), 'sk-wrong');
  await click(connect());
  const checked = vi
    .mocked(backend)
    .mock.calls.filter(([method]) => method === 'check_provider')
    .map(([, params]) => (params as { provider: ProviderConfig }).provider);
  expect(checked).toEqual([
    // The sheet asked the local preset's server once as it opened; the key went to its own.
    PRESETS[4].providers[0],
    { ...PRESETS[2].providers[0], credential: 'token:sk-wrong' },
  ]);
  // Refused: said in words, the key field to fix, and nothing saved.
  expect(action).not.toHaveBeenCalled();
  expect(sheet()!.querySelector('[role="alert"]')!.textContent).toBe(
    'The key wasn’t accepted. Check that you copied all of it.',
  );
  expect(buttons(sheet()!).map((b) => b.textContent)).not.toContain('Save anyway');
  await type(labelled('API key'), 'sk-right');
  await act(async () =>
    sheet()!
      .querySelector('form')!
      .dispatchEvent(new Event('submit', { bubbles: true })),
  );
  await settle();
  expect(patches()).toEqual([
    {
      providers: [...providers, { ...PRESETS[2].providers[0], credential: 'token:sk-right' }],
    },
  ]);
  expect(sheet()!.textContent).toContain('OpenAI is connected');
  expect(sheet()!.textContent).toContain('3 models in the model picker.');
  await click(button('Done', sheet()!));
  expect(sheet()).toBeNull();
});

it('adds a provider without a check where the host cannot check one', async () => {
  const providers = own([]);
  await show({ providers }, { capabilities: [] });
  await openSheet();
  await choose('OpenAI');
  await type(labelled('API key'), 'sk-key');
  await click(button('Connect', sheet()!));
  expect(vi.mocked(backend).mock.calls.map(([method]) => method)).not.toContain('check_provider');
  expect(patches()).toEqual([
    { providers: [...providers, { ...PRESETS[2].providers[0], credential: 'token:sk-key' }] },
  ]);
  expect(sheet()!.textContent).toContain(
    'Its models show in the model picker once River Pilot has listed them.',
  );
  expect(fail).not.toHaveBeenCalled();
});

it('adds a key preset again under a name of its own, or from an environment variable', async () => {
  const openai = PRESETS[2].providers[0];
  const providers = own([openai]);
  await show({ providers });
  await openSheet();
  await choose('OpenAI');
  expect(labelled('Provider name').placeholder).toBe('OpenAI 2');
  await type(labelled('API key'), 'sk-second');
  await click(button('Connect', sheet()!));
  expect(patches()[0]).toEqual({
    providers: [
      ...providers,
      { ...openai, id: 'openai-2', name: 'OpenAI 2', credential: 'token:sk-second' },
    ],
  });
  await click(button('Done', sheet()!));
  await openSheet();
  await choose('OpenAI');
  await type(labelled('Provider name'), 'Work');
  await click(
    labelled('Read the key from an environment variable') ??
      sheet()!.querySelector<HTMLInputElement>('label.check input')!,
  );
  // The same variable as the OpenAI there is would add it twice.
  expect(sheet()!.textContent).toContain('is set up already, as OpenAI.');
  expect(button('Connect', sheet()!).disabled).toBe(true);
  await type(labelled('Key environment variable'), 'WORK_OPENAI_KEY');
  await click(button('Connect', sheet()!));
  expect(patches()[1]).toEqual({
    providers: [
      ...providers,
      { ...openai, id: 'openai-2', name: 'OpenAI 2', credential: 'token' },
      { ...openai, id: 'openai-3', name: 'Work', credential: 'env:WORK_OPENAI_KEY' },
    ],
  });
});

it('connects a custom server, saves one that does not answer only when asked, and never one twice', async () => {
  const providers = own([]);
  host.check = () => ({
    error:
      'request to models failed: error sending request for url (http://127.0.0.1:8000/v1/models)',
  });
  await show({ providers });
  await openSheet();
  await choose('Custom');
  expect(document.activeElement).toBe(labelled('Provider base URL'));
  expect(button('Connect', sheet()!).disabled).toBe(true);
  await type(labelled('Provider base URL'), 'not a url');
  expect(sheet()!.textContent).toContain('A base URL starts with http:// or https://.');
  await type(labelled('Provider base URL'), 'http://127.0.0.1:8000/v1');
  expect(labelled('Provider name').placeholder).toBe('127.0.0.1:8000');
  await click(button('Connect', sheet()!));
  expect(action).not.toHaveBeenCalled();
  expect(sheet()!.querySelector('[role="alert"]')!.textContent).toBe(
    'Couldn’t reach 127.0.0.1:8000. Check the address and your connection.',
  );
  await click(button('Save anyway', sheet()!));
  expect(patches()).toEqual([
    {
      providers: [
        ...providers,
        {
          ...PRESETS[5].providers[0],
          id: '127-0-0-1-8000',
          name: '127.0.0.1:8000',
          baseUrl: 'http://127.0.0.1:8000/v1',
        },
      ],
    },
  ]);
  expect(sheet()!.textContent).toContain('Added without checking it.');
  // A server set up already is not added again.
  await show({
    providers: [
      ...providers,
      { ...keyed('mine', 'Mine', 'none'), baseUrl: 'http://127.0.0.1:8000/v1/' },
    ],
  });
  await click(button('Done', sheet()!));
  await openSheet();
  await choose('Custom');
  await type(labelled('Provider base URL'), 'http://127.0.0.1:8000/v1');
  expect(sheet()!.textContent).toContain('127.0.0.1:8000 is set up already, as Mine.');
  expect(button('Connect', sheet()!).disabled).toBe(true);
});

it('says a local server is not running in its own words', async () => {
  host.check = () => ({ error: 'request to models failed: connection refused' });
  await show({ providers: own([]) });
  await openSheet();
  await choose('Local');
  expect(sheet()!.textContent).toContain(
    'River Pilot connects to Local at http://localhost:9999/v1.',
  );
  await click(button('Connect', sheet()!));
  expect(sheet()!.querySelector('[role="alert"]')!.textContent).toBe(
    'Couldn’t reach localhost:9999. Is Local running?',
  );
  // Only a custom server may be saved unchecked.
  expect(buttons(sheet()!).map((b) => b.textContent)).not.toContain('Save anyway');
  expect(action).not.toHaveBeenCalled();
});

const pilot = {
  ...PRESETS[0],
  billing: { accountUrl: 'https://hosted.example/account', product: 'river_pilot' },
};

it('starts the first River Pilot sign-in and takes it back when canceled', async () => {
  host.presets = [pilot];
  const providers = own([]);
  await show({ providers, signIns: {} });
  await openSheet();
  await choose('Hosted');
  // The account first, then its providers, then the browser.
  expect(patches()).toEqual([
    { signIns: { hosted: signIn } },
    { providers: [...providers, hosted()] },
  ]);
  // A host that echoes what it saved.
  await show({ providers: [...providers, hosted()], signIns: { hosted: signIn } });
  expect(native.calls).toContainEqual(['sign_in_begin', { account: 'hosted' }]);
  expect(sheet()!.textContent).toContain('Finish signing in in your browser.');
  vi.mocked(action).mockClear();
  await click(button('Cancel', sheet()!));
  expect(native.calls).toContainEqual(['sign_in_cancel', { account: 'hosted' }]);
  expect(patches()).toEqual([{ providers }]);
  expect(sheet()!.textContent).toContain('Sign-in canceled. Nothing was added.');
});

it('says a signed-in account is connected, with its models', async () => {
  const providers = own([]);
  native.statuses.hosted = {
    ...signedOut(),
    signedIn: true,
    ready: true,
    email: 'sam@example.com',
  };
  host.models = {
    models: [
      { id: 'hosted/a', provider: 'hosted', endpoint: 'hosted', group: 'hosted', api: 'responses' },
    ],
    errors: [],
  };
  await show({ providers, signIns: { hosted: signIn } });
  await openSheet();
  await choose('Hosted');
  await show({ providers: [...providers, hosted()], signIns: { hosted: signIn } });
  // Signed in already: no browser.
  expect(native.calls.map(([command]) => command)).not.toContain('sign_in_begin');
  expect(sheet()!.textContent).toContain('Hosted is connected');
  expect(sheet()!.textContent).toContain(
    'Signed in as sam@example.com · 1 model in the model picker',
  );
});

it('adds another account of a sign-in in use, named apart from the first', async () => {
  vi.spyOn(crypto, 'randomUUID').mockReturnValue('1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d');
  const providers = own([{ ...hosted(), name: 'Personal' }]);
  await show({ providers, signIns: { hosted: signIn } });
  await openSheet();
  await choose('Hosted');
  expect(action).not.toHaveBeenCalled();
  expect(sheet()!.textContent).toContain(
    'You have a Hosted account here already. This adds another beside it, named Hosted 2.',
  );
  await click(button('Sign in to another account', sheet()!));
  const account = 'hosted-1a2b3c4d5e6f4a1b8c2d3e4f5a6b7c8d';
  expect(patches()).toEqual([
    { signIns: { [account]: { ...signIn, name: 'Hosted 2' } } },
    {
      providers: [...providers, { ...hosted('hosted-2', account, 'Hosted 2') }],
    },
  ]);
});

it('opens the signed-in River Pilot account to switch without saving a second one', async () => {
  host.presets = [pilot];
  native.statuses.hosted = { ...signedOut(), signedIn: true, ready: true };
  const provider = { ...hosted('primary'), preset: undefined };
  await show({ providers: [provider], signIns: { hosted: signIn } });
  await openSheet();
  await choose('Hosted');
  expect(sheet()).toBeNull();
  expect(button('Sign out', row(provider.id)).disabled).toBe(false);
  expect(native.calls.map(([command]) => command)).not.toContain('sign_in_begin');
  expect(action).not.toHaveBeenCalled();
});

it('opens account settings from the setup picker after a canceled River Pilot sign-in', async () => {
  const open = vi.fn();
  const setUp = vi.fn();
  await act(async () =>
    root.render(
      <OpenSettings value={open}>
        <SetupAddProvider
          config={{ ...defaultConfig, providers: [hosted('primary')], signIns: { hosted: signIn } }}
          presets={[pilot]}
          chatgpt={chatgptAccount()}
          setUp={setUp}
          close={close}
          fail={fail}
        />
      </OpenSettings>,
    ),
  );
  await choose('Hosted');
  expect(close).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledExactlyOnceWith({ page: 'endpoints', providerId: 'primary' });
  expect(setUp).not.toHaveBeenCalled();
});

it('keeps both older River Pilot accounts removable and reuses the remaining one', async () => {
  host.presets = [pilot];
  const first = hosted('primary');
  const second = hosted('secondary', 'hosted-alt', 'Hosted 2');
  const signIns = { hosted: signIn, 'hosted-alt': { ...signIn, name: 'Hosted 2' } };
  await show({ providers: [first, second], signIns });
  await openSheet();
  await choose('Hosted');
  expect(sheet()).toBeNull();
  expect(action).not.toHaveBeenCalled();
  await click(labelled('Remove primary'));
  expect(patches()).toEqual([{ providers: [second] }]);
  await remount({ providers: [second], signIns });
  await openSheet();
  await choose('Hosted');
  expect(sheet()).toBeNull();
  expect(action).not.toHaveBeenCalled();
  await click(labelled('Remove secondary'));
  expect(patches()).toEqual([{ providers: [] }]);
});

it('still connects a local gateway beside a River Pilot account', async () => {
  const gateway = preset('gateway', 'local', 0);
  host.presets = [pilot, gateway];
  const providers = own([hosted()]);
  await show({ providers, signIns: { hosted: signIn } });
  await openSheet();
  await choose('Gateway');
  await click(button('Connect', sheet()!));
  expect(patches()).toEqual([{ providers: [...providers, ...gateway.providers] }]);
});

it('opens the one ChatGPT account there is rather than adding another', async () => {
  const chatgpt = {
    id: 'chatgpt',
    name: 'ChatGPT',
    preset: 'chatgpt',
    api: 'responses' as const,
    baseUrl: 'https://chatgpt.example/v1',
    credential: 'session:chatgpt',
  };
  host.presets = [
    ...PRESETS,
    preset('chatgpt', 'sign-in', 10, { name: 'ChatGPT', signIn: 'chatgpt', providers: [chatgpt] }),
  ];
  await show({ providers: own([chatgpt]) });
  await openSheet();
  await choose('ChatGPT');
  expect(sheet()).toBeNull();
  expect(paged('chatgpt')).toBe(true);
  expect(action).not.toHaveBeenCalled();
});

it('offers a ChatGPT provider’s sign-in only where the host has it', async () => {
  const chatgpt = {
    id: 'chatgpt',
    name: 'ChatGPT',
    preset: 'chatgpt',
    api: 'responses' as const,
    baseUrl: 'https://chatgpt.example/v1',
    credential: 'session:chatgpt',
  };
  const account = chatgptAccount(signedOut());
  // A build without ChatGPT's sign-in lists no ChatGPT preset.
  host.presets = [];
  await show({ providers: [chatgpt] }, { chatgpt: account });
  await openRow('chatgpt');
  expect(row('chatgpt').textContent).toContain(
    'This build of River Pilot has no ChatGPT sign-in. Remove this provider.',
  );
  expect(buttons(row('chatgpt')).map((b) => b.textContent)).not.toContain('Sign in with ChatGPT');
  host.presets = [
    preset('chatgpt', 'sign-in', 10, { name: 'ChatGPT', signIn: 'chatgpt', providers: [chatgpt] }),
  ];
  await act(async () => root.unmount());
  root = createRoot(container);
  await show({ providers: [chatgpt] }, { chatgpt: account });
  expect(status('chatgpt')).toBe('Not signed in');
  await click(button('Sign in', row('chatgpt')));
  expect(account.act).toHaveBeenCalledWith('begin');
  await openRow('chatgpt');
  expect(container.textContent).not.toContain('has no ChatGPT sign-in');
  // Open, the row has the account's own controls, and no second Sign in.
  expect(button('Sign in with ChatGPT', row('chatgpt'))).toBeDefined();
  expect(buttons(row('chatgpt')).map((b) => b.textContent)).not.toContain('Sign in');
});

it('sets up a provider’s missing sign-in from its preset, on the account it names', async () => {
  const second = 'hosted-1a2b3c4d5e6f4a1b8c2d3e4f5a6b7c8d';
  await show({
    providers: [
      hosted(),
      hosted('hosted-2', second, 'Hosted 2'),
      { ...hosted('other', 'other', 'Other'), preset: 'gone' },
    ],
    signIns: {},
  });
  for (const id of ['hosted', 'hosted-2', 'other']) expect(status(id)).toBe('Sign-in not set up');
  await openRow('other');
  // A provider whose preset this host lacks says how to set it up again.
  expect(row('other').textContent).toContain(
    'No sign-in named other is set up. Remove this provider and add it again.',
  );
  expect(buttons(row('other')).map((b) => b.textContent)).not.toContain('Set up sign-in');
  await openRow('hosted');
  await click(button('Set up sign-in', row('hosted')));
  await openRow('hosted-2');
  expect(row('hosted-2').textContent).toContain(`No sign-in named ${second} is set up.`);
  await click(button('Set up sign-in', row('hosted-2')));
  expect(patches()).toEqual([
    { signIns: { hosted: signIn } },
    { signIns: { [second]: { ...signIn, name: 'Hosted 2' } } },
  ]);
});

it('marks an experimental preset and says what to know before using it', async () => {
  const lab = PRESETS[1].providers[0];
  await show({ providers: [lab], signIns: { lab: { ...signIn, name: 'Lab' } } });
  expect(row('lab').querySelector('.settings-badge')!.textContent).toBe('Experimental');
  await openRow('lab');
  const notices = () => [...container.querySelectorAll('[data-notice="lab"]')];
  expect(notices()).toHaveLength(1);
  expect(notices()[0].textContent).toBe(
    'Experimental. Billed per token from your lab credit. lab.example/usage',
  );
});

// Skip the decorative initial when a preset has no logo.
const choiceLabel = (button: HTMLButtonElement) =>
  button.querySelector('.setup-tile > span:last-child')?.textContent ?? button.textContent;

it('lists no provider until one is set up, and adds the first from the empty list', async () => {
  await show({ providers: [] });
  expect(container.querySelector('[data-provider]')).toBeNull();
  // Setup's sign-in, a discovered server and a shortcut to the key form.
  const empty = container.querySelector<HTMLElement>('.provider-empty')!;
  expect(empty.querySelector('.add-provider-found-text strong')!.textContent).toBe(
    'Local is running',
  );
  expect(buttons(empty).map(choiceLabel)).toEqual([
    'Sign in to Hosted',
    'Connect',
    'ChatGPT',
    'More providers',
  ]);
  await click(button('More providers', empty));
  expect(options()).toContain('Router');
  await choose('Router');
  await type(labelled('API key'), 'sk-first');
  await click(button('Connect', sheet()!));
  expect(patches()).toEqual([
    { providers: [{ ...PRESETS[3].providers[0], credential: 'token:sk-first' }] },
  ]);
});

it('opens the advertised sign-in directly from the empty list', async () => {
  const offer = { title: 'Hosted models', text: 'Start here', badge: 'New', cta: 'Try Hosted' };
  host.presets = [
    { ...PRESETS[0], offer },
    preset('anthropic', 'key', 30),
    preset('google', 'key', 40),
    ...PRESETS.slice(1),
  ];
  await show({ providers: [] }, { capabilities: ['provider_offer'] });
  const empty = container.querySelector('.provider-empty')!;
  expect(buttons(empty).map(choiceLabel)).toEqual([
    'Try Hosted',
    'ChatGPT',
    'Claude',
    'Gemini',
    'More providers',
  ]);
  await click(button('Try Hosted', empty.querySelector('.setup-offer')!));
  expect(sheet()!.querySelector('h2')!.textContent).toBe('Hosted');
  expect(sheet()!.querySelector('[role="option"]')).toBeNull();
});

it('connects a server found running from the empty list in one click', async () => {
  await show({ providers: [] });
  await click(button('Connect', container.querySelector('.provider-empty')!));
  // The sheet opens on it, checked a moment ago, and saves it: no picker, no second check.
  expect(sheet()!.querySelector('[role="option"]')).toBeNull();
  expect(sheet()!.querySelector('.add-provider-done')!.textContent).toContain('Local is connected');
  expect(patches()).toEqual([{ providers: [PRESETS[4].providers[0]] }]);
  expect(
    vi.mocked(backend).mock.calls.filter(([method]) => method === 'check_provider'),
  ).toHaveLength(1);
  await click(button('Done', sheet()!));
  expect(sheet()).toBeNull();
});

it('offers nothing found where the host cannot check a provider, or has none of its own', async () => {
  await show({ providers: [] }, { capabilities: [] });
  expect(container.querySelector('.provider-empty .add-provider-found-row')).toBeNull();
  expect(vi.mocked(backend).mock.calls.some(([method]) => method === 'check_provider')).toBe(false);
  // A build without sign-ins still opens a vendor's key form directly.
  host.presets = PRESETS.filter((entry) => entry.connect !== 'sign-in');
  resetPresetCacheForTest();
  await remount({ providers: [] });
  const tiles = buttons(container.querySelector('.provider-empty .setup-tiles')!);
  expect(tiles.map(choiceLabel)).toEqual(['ChatGPT', 'More providers']);
  await click(tiles[0]);
  expect(sheet()!.querySelector('h2')!.textContent).toBe('ChatGPT');
  await type(labelled('API key'), 'sk-first');
  await click(button('Connect', sheet()!));
  expect(patches()).toEqual([
    { providers: [{ ...PRESETS[2].providers[0], credential: 'token:sk-first' }] },
  ]);
});

it('adds your own providers after a first-run sign-in, removing nothing', async () => {
  const providers = [hosted(), ...defaultConfig.providers];
  await show({ providers, signIns: { hosted: signIn } }, { capabilities: [] });
  await openSheet();
  await choose('Router');
  await type(labelled('API key'), 'sk-router');
  await click(button('Connect', sheet()!));
  expect(patches()).toEqual([
    { providers: [...providers, { ...PRESETS[3].providers[0], credential: 'token:sk-router' }] },
  ]);
});

it('sorts what a listing failed with into what the user can fix', () => {
  const cases: [string, ReturnType<typeof problemOf>][] = [
    ['models: HTTP 401 Unauthorized: Incorrect API key provided', 'key'],
    ['models: HTTP 403 Forbidden: no access', 'key'],
    ['models: HTTP 400 Bad Request: API key not valid. Please pass a valid API key.', 'key'],
    ['OPENAI_API_KEY is not set in the environment that launched River Pilot', 'env'],
    ['models: HTTP 404 Not Found: no such route', 'url'],
    ['decoding model list', 'url'],
    ['providers.x.baseUrl is not a URL', 'url'],
    ['request to models failed: error sending request for url (http://x/models)', 'network'],
    ['Timed out listing Local’s models', 'network'],
    ['Sign in to Hosted in Settings to use this provider', 'sign-in'],
    ['models: HTTP 500 Internal Server Error: boom', 'other'],
  ];
  for (const [error, problem] of cases) expect(problemOf(error), error).toBe(problem);
  expect(problemText('models: HTTP 404 Not Found', { name: 'X', baseUrl: 'https://x/v1' })).toBe(
    'There’s no model list at https://x/v1. Check the address.',
  );
});

it('ranks a search by name first, then by what a preset says', () => {
  const names = (query: string) =>
    search(PRESETS, query.toLowerCase().split(/\s+/)).map((preset) => preset.id);
  expect(names('lo')).toEqual(['local']);
  expect(names('compatible')).toEqual(['custom']);
  expect(names('api key')).toEqual(['openai', 'router']);
});

/** A promise and the function that settles it. */
function deferred<T = void>() {
  let settle!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return { promise, settle };
}

it('goes on from the list it saved last while the host has not shown it back', async () => {
  const providers = own([]);
  await show({ providers }, { capabilities: [] });
  const add = async (name: string, key: string) => {
    await openSheet();
    await choose(name);
    await type(labelled('API key'), key);
    await click(button('Connect', sheet()!));
    await click(button('Done', sheet()!));
  };
  const router = { ...PRESETS[3].providers[0], credential: 'token:sk-router' };
  const openai = { ...PRESETS[2].providers[0], credential: 'token:sk-openai' };
  // No echo yet: the second add keeps the first.
  await add('Router', 'sk-router');
  expect(row('router')).not.toBeNull();
  await add('OpenAI', 'sk-openai');
  // What it goes on from holds no key: a saved one is `token`, which the host keeps.
  expect(patches()).toEqual([
    { providers: [...providers, router] },
    { providers: [...providers, { ...router, credential: 'token' }, openai] },
  ]);
  // The first echo arrives late, after the second save: the list stays the latest.
  const shown = (list: ProviderConfig[]) =>
    list.map((provider) =>
      provider.credential.startsWith('token:')
        ? { ...provider, credential: 'token', tokenId: provider.id }
        : provider,
    );
  await show({ providers: shown([...providers, router]) }, { capabilities: [] });
  expect(row('openai')).not.toBeNull();
  await openRow('router');
  await click(row('router').querySelector<HTMLElement>('[aria-label="Remove router"]')!);
  expect(patches()).toEqual([{ providers: [...providers, { ...openai, credential: 'token' }] }]);
  // A list the host shows that none of these saves made wins.
  await show({ providers: [keyed('elsewhere', 'Elsewhere', 'none')] }, { capabilities: [] });
  expect(
    [...container.querySelectorAll<HTMLElement>('[data-provider]')].map(
      (row) => row.dataset.provider,
    ),
  ).toEqual(['elsewhere']);
});

it('drops a check that answers after the sheet has closed', async () => {
  const answer = deferred<{ models: string[] }>();
  vi.mocked(backend).mockImplementation(async (method) => {
    if (method === 'provider_presets') return host.presets;
    if (method === 'models') return host.models;
    if (method === 'check_provider') return answer.promise;
    return { sounds: [] };
  });
  await show({ providers: own([]) });
  await openSheet();
  await choose('OpenAI');
  await type(labelled('API key'), 'sk-late');
  await click(button('Connect', sheet()!));
  expect(sheet()!.textContent).toContain('Checking');
  await click(sheet()!.querySelector<HTMLElement>('[aria-label="Close"]')!);
  expect(sheet()).toBeNull();
  answer.settle({ models: ['late'] });
  await settle();
  expect(action).not.toHaveBeenCalled();
});

it('says a check the host could not make, and saves nothing unchecked', async () => {
  vi.mocked(backend).mockImplementation(async (method) => {
    if (method === 'provider_presets') return host.presets;
    if (method === 'models') return host.models;
    if (method === 'check_provider') throw new Error('link down');
    return { sounds: [] };
  });
  await show({ providers: own([]) });
  await openSheet();
  await choose('OpenAI');
  await type(labelled('API key'), 'sk-key');
  await click(button('Connect', sheet()!));
  expect(action).not.toHaveBeenCalled();
  expect(sheet()!.querySelector('[role="alert"]')!.textContent).toBe(
    'River Pilot couldn’t check this provider. Try again.',
  );
  expect(fail).toHaveBeenCalledWith(new Error('link down'));
  expect(button('Connect', sheet()!).disabled).toBe(false);
});

it('cancels a sign-in whose browser is still opening once it has opened, then takes it back', async () => {
  const opening = deferred();
  native.beginning = opening.promise;
  const providers = own([]);
  await show({ providers, signIns: { hosted: signIn } });
  await openSheet();
  await choose('Hosted');
  await show({ providers: [...providers, hosted()], signIns: { hosted: signIn } });
  expect(sheet()!.textContent).toContain('Opening your browser…');
  vi.mocked(action).mockClear();
  await click(button('Cancel', sheet()!));
  expect(sheet()!.textContent).toContain('Canceling the sign-in…');
  // Nothing taken back, and no cancel the account would refuse, while it starts.
  expect(action).not.toHaveBeenCalled();
  expect(native.calls.map(([command]) => command)).not.toContain('sign_in_cancel');
  opening.settle();
  await settle();
  const commands = native.calls.map(([command]) => command);
  expect(commands.indexOf('sign_in_cancel')).toBeGreaterThan(commands.indexOf('sign_in_begin'));
  expect(patches()).toEqual([{ providers }]);
  expect(sheet()!.textContent).toContain('Sign-in canceled. Nothing was added.');
});

it('takes back a sign-in when the sheet closes during it', async () => {
  const providers = own([]);
  await show({ providers, signIns: { hosted: signIn } });
  await openSheet();
  await choose('Hosted');
  await show({ providers: [...providers, hosted()], signIns: { hosted: signIn } });
  vi.mocked(action).mockClear();
  await click(sheet()!.querySelector<HTMLElement>('[aria-label="Close"]')!);
  expect(sheet()).toBeNull();
  expect(native.calls).toContainEqual(['sign_in_cancel', { account: 'hosted' }]);
  expect(patches()).toEqual([{ providers }]);
});

it('takes back an account saved as the sheet closed while it was being set up', async () => {
  const saving = deferred<undefined>();
  vi.mocked(action).mockImplementationOnce(() => saving.promise);
  const providers = own([]);
  await show({ providers, signIns: {} });
  await openSheet();
  await choose('Hosted');
  expect(sheet()!.textContent).toContain('Setting up Hosted…');
  await click(sheet()!.querySelector<HTMLElement>('[aria-label="Close"]')!);
  saving.settle(undefined);
  await settle();
  expect(native.calls.map(([command]) => command)).not.toContain('sign_in_begin');
  expect(patches()).toEqual([
    { signIns: { hosted: signIn } },
    { providers: [...providers, hosted()] },
    { providers },
  ]);
});

it('keeps Escape in the sheet wherever the focus is, step after step', async () => {
  await show({ providers: own([]) });
  await openSheet();
  await choose('Local');
  // A local server needs nothing typed: Connect has the focus.
  expect(document.activeElement).toBe(button('Connect', sheet()!));
  await press(document.activeElement!, 'Escape');
  // Back on the picker, its search has the focus.
  expect(document.activeElement).toBe(labelled('Search providers'));
  await choose('OpenAI');
  // With the focus lost, Escape still goes back a step and never closes Settings.
  await act(async () => (document.activeElement as HTMLElement).blur());
  await press(document.body, 'Escape');
  expect(labelled('Search providers')).not.toBeNull();
  await press(document.body, 'Escape');
  expect(sheet()).toBeNull();
  expect(close).not.toHaveBeenCalled();
  // With the sheet gone, Escape is Settings' again.
  await press(document.body, 'Escape');
  expect(close).toHaveBeenCalledOnce();
});

it('shows a key saved a moment ago as Stored, never in a field, before the host shows it back', async () => {
  const providers = own([]);
  await show({ providers }, { capabilities: [] });
  await openSheet();
  await choose('OpenAI');
  await type(labelled('API key'), 'sk-just-saved');
  await click(button('Connect', sheet()!));
  await click(button('Done', sheet()!));
  // Added, it shows in the list, marked; its page has its key.
  expect(paged('openai')).toBe(false);
  expect(row('openai').hasAttribute('data-added')).toBe(true);
  await openRow('openai');
  expect(row('openai').textContent).toContain('Stored');
  expect(container.innerHTML).not.toContain('sk-just-saved');
  for (const input of container.querySelectorAll('input'))
    expect(input.value).not.toContain('sk-just-saved');
});

it('keeps the latest list over echoes and answers that come back out of order', async () => {
  const providers = own([keyed('alpha', 'Alpha', 'none'), keyed('beta', 'Beta', 'none')]);
  await show({ providers }, { capabilities: [] });
  const shownIds = () =>
    [...container.querySelectorAll<HTMLElement>('[data-provider]')].map(
      (element) => element.dataset.provider,
    );
  // Two removals whose saves answer newest first.
  const first = deferred<undefined>();
  const second = deferred<undefined>();
  vi.mocked(action)
    .mockImplementationOnce(() => first.promise)
    .mockImplementationOnce(() => second.promise);
  await openRow('alpha');
  await click(row('alpha').querySelector<HTMLElement>('[aria-label="Remove alpha"]')!);
  await openRow('beta');
  await click(row('beta').querySelector<HTMLElement>('[aria-label="Remove beta"]')!);
  const withoutAlpha = providers.filter((provider) => provider.id !== 'alpha');
  const withoutBoth = withoutAlpha.filter((provider) => provider.id !== 'beta');
  expect(patches()).toEqual([{ providers: withoutAlpha }, { providers: withoutBoth }]);
  second.settle(undefined);
  await settle();
  first.settle(undefined);
  await settle();
  expect(shownIds()).toEqual(withoutBoth.map((provider) => provider.id));
  // The latest echo first, then a late one of the older save: the latest stays.
  await show({ providers: withoutBoth }, { capabilities: [] });
  await show({ providers: withoutAlpha }, { capabilities: [] });
  expect(shownIds()).toEqual(withoutBoth.map((provider) => provider.id));
});

it('starts no sign-in once canceled, even before the account’s state is known', async () => {
  const reading = deferred();
  const providers = own([]);
  await show({ providers, signIns: { hosted: signIn } });
  native.reading = reading.promise;
  // The account and its providers save; taking them back waits on the host.
  const removing = deferred<undefined>();
  vi.mocked(action)
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(undefined)
    .mockImplementationOnce(() => removing.promise);
  await openSheet();
  await choose('Hosted');
  expect(sheet()!.textContent).toContain('Opening your browser…');
  await click(button('Cancel', sheet()!));
  reading.settle();
  await settle();
  removing.settle(undefined);
  await settle();
  expect(native.calls.map(([command]) => command)).not.toContain('sign_in_begin');
  expect(sheet()!.textContent).toContain('Sign-in canceled. Nothing was added.');
});

it('cancels and takes back a sign-in when Settings goes away during it', async () => {
  const providers = own([]);
  await show({ providers, signIns: { hosted: signIn } });
  await openSheet();
  await choose('Hosted');
  await show({ providers: [...providers, hosted()], signIns: { hosted: signIn } });
  expect(native.calls).toContainEqual(['sign_in_begin', { account: 'hosted' }]);
  vi.mocked(action).mockClear();
  await act(async () => root.unmount());
  await settle();
  expect(native.calls).toContainEqual(['sign_in_cancel', { account: 'hosted' }]);
  expect(patches()).toEqual([{ providers }]);
  root = createRoot(container);
});

it('takes back an account still being saved when Settings goes away', async () => {
  const saving = deferred<undefined>();
  vi.mocked(action).mockImplementationOnce(() => saving.promise);
  const providers = own([]);
  await show({ providers, signIns: {} });
  await openSheet();
  await choose('Hosted');
  await act(async () => root.unmount());
  saving.settle(undefined);
  await settle();
  expect(native.calls.map(([command]) => command)).not.toContain('sign_in_begin');
  expect(patches()).toEqual([
    { signIns: { hosted: signIn } },
    { providers: [...providers, hosted()] },
    { providers },
  ]);
  root = createRoot(container);
});

it('takes back nothing once signed in, however the sheet goes', async () => {
  native.statuses.hosted = { ...signedOut(), signedIn: true, ready: true };
  const providers = own([]);
  await show({ providers, signIns: { hosted: signIn } });
  await openSheet();
  await choose('Hosted');
  await show({ providers: [...providers, hosted()], signIns: { hosted: signIn } });
  expect(sheet()!.textContent).toContain('Hosted is connected');
  vi.mocked(action).mockClear();
  await act(async () => root.unmount());
  await settle();
  expect(action).not.toHaveBeenCalled();
  expect(native.calls.map(([command]) => command)).not.toContain('sign_in_cancel');
  root = createRoot(container);
});

it('knows its own save in an echo that comes before the answer, with two saves in flight', async () => {
  const providers = own([keyed('alpha', 'Alpha', 'none'), keyed('beta', 'Beta', 'none')]);
  await show({ providers }, { capabilities: [] });
  const shownIds = () =>
    [...container.querySelectorAll<HTMLElement>('[data-provider]')].map(
      (element) => element.dataset.provider,
    );
  const first = deferred<undefined>();
  const second = deferred<undefined>();
  vi.mocked(action)
    .mockImplementationOnce(() => first.promise)
    .mockImplementationOnce(() => second.promise);
  await openRow('alpha');
  await click(row('alpha').querySelector<HTMLElement>('[aria-label="Remove alpha"]')!);
  await openRow('beta');
  await click(row('beta').querySelector<HTMLElement>('[aria-label="Remove beta"]')!);
  const withoutAlpha = providers.filter((provider) => provider.id !== 'alpha');
  const withoutBoth = withoutAlpha.filter((provider) => provider.id !== 'beta');
  // The host shows each change before it answers, the later one first.
  await show({ providers: withoutBoth }, { capabilities: [] });
  await show({ providers: withoutAlpha }, { capabilities: [] });
  second.settle(undefined);
  await settle();
  expect(shownIds()).toEqual(withoutBoth.map((provider) => provider.id));
  first.settle(undefined);
  await settle();
  expect(shownIds()).toEqual(withoutBoth.map((provider) => provider.id));
  // What goes on from here starts from the latest.
  vi.mocked(action).mockClear();
  await openRow(`spare-${run}`);
  await click(
    row(`spare-${run}`).querySelector<HTMLElement>(`[aria-label="Remove spare-${run}"]`)!,
  );
  expect(patches()).toEqual([{ providers: [] }]);
});

it('lets a change made elsewhere win over a save that answers after it', async () => {
  const providers = own([keyed('alpha', 'Alpha', 'none')]);
  await show({ providers }, { capabilities: [] });
  const answer = deferred<undefined>();
  vi.mocked(action).mockImplementationOnce(() => answer.promise);
  await openRow('alpha');
  await click(row('alpha').querySelector<HTMLElement>('[aria-label="Remove alpha"]')!);
  const withoutAlpha = providers.filter((provider) => provider.id !== 'alpha');
  // The host shows the save, then a change made elsewhere, then answers the save.
  await show({ providers: withoutAlpha }, { capabilities: [] });
  const elsewhere = [keyed('elsewhere', 'Elsewhere', 'none')];
  await show({ providers: elsewhere }, { capabilities: [] });
  answer.settle(undefined);
  await settle();
  expect(
    [...container.querySelectorAll<HTMLElement>('[data-provider]')].map(
      (element) => element.dataset.provider,
    ),
  ).toEqual(['elsewhere']);
});

it('waits for a code sign-in under way before canceling, and opens no page after', async () => {
  const coding = deferred();
  native.statuses.hosted = { ...signedOut(), codeSignIn: true };
  const providers = own([]);
  await show({ providers, signIns: { hosted: signIn } });
  await openSheet();
  await choose('Hosted');
  await show({ providers: [...providers, hosted()], signIns: { hosted: signIn } });
  // Started from the browser's sign-in, the code sign-in is offered too.
  native.statuses.hosted.pending = false;
  await show({ providers: [...providers, hosted()], signIns: { hosted: signIn } });
  native.coding = coding.promise;
  await click(button('Sign in with a code', sheet()!));
  await click(button('Cancel', sheet()!));
  expect(native.calls.map(([command]) => command)).not.toContain('sign_in_cancel');
  coding.settle();
  await settle();
  const commands = native.calls.map(([command]) => command);
  expect(commands.indexOf('sign_in_cancel')).toBeGreaterThan(
    commands.indexOf('sign_in_code_begin'),
  );
  expect(openUrl).not.toHaveBeenCalledWith('https://auth.example/code');
  expect(sheet()!.textContent).toContain('Sign-in canceled. Nothing was added.');
});

it('marks a signed-in ChatGPT account whose ready flag is false as Account not ready, not connected', async () => {
  const chatgpt = {
    id: 'chatgpt',
    name: 'ChatGPT',
    preset: 'chatgpt',
    api: 'responses' as const,
    baseUrl: 'https://chatgpt.example/v1',
    credential: 'session:chatgpt',
  };
  host.presets = [
    ...PRESETS,
    preset('chatgpt', 'sign-in', 10, { name: 'ChatGPT', signIn: 'chatgpt', providers: [chatgpt] }),
  ];
  host.models = {
    models: [{ id: 'chatgpt/gpt-5.5', model: 'gpt-5.5', endpoint: 'chatgpt', api: 'responses' }],
    errors: [],
  };
  const revoked = chatgptAccount({
    signedIn: true,
    ready: false,
    requiresReauth: false,
    email: 'tester@example.com',
    plan: 'plus',
    pending: false,
    error: 'Could not remove the saved ChatGPT session. Try signing out again.',
  });
  await show({ providers: [chatgpt] }, { chatgpt: revoked });
  expect(status('chatgpt')).toBe('Account not ready');
  expect(row('chatgpt').querySelector('.provider-status')?.getAttribute('data-tone')).toBe('warn');
  // Collapsed action offers Sign out (not Sign in again, which would fail while revoked).
  await click(button('Sign out', row('chatgpt')));
  expect(revoked.act).toHaveBeenCalledWith('sign_out');
  // Expanding renders AccountControls' single error alert — never a duplicate model-list error.
  await openRow('chatgpt');
  expect(row('chatgpt').querySelectorAll('[role="alert"]')).toHaveLength(1);
});

it('offers Try again inside an expanded ChatGPT row when session refresh failed', async () => {
  const chatgpt = {
    id: 'chatgpt',
    name: 'ChatGPT',
    preset: 'chatgpt',
    api: 'responses' as const,
    baseUrl: 'https://chatgpt.example/v1',
    credential: 'session:chatgpt',
  };
  host.presets = [
    ...PRESETS,
    preset('chatgpt', 'sign-in', 10, { name: 'ChatGPT', signIn: 'chatgpt', providers: [chatgpt] }),
  ];
  const expired = chatgptAccount({
    signedIn: true,
    ready: false,
    requiresReauth: true,
    canRetry: true,
    email: 'tester@example.com',
    plan: 'plus',
    pending: false,
    error: 'Your ChatGPT session could not be refreshed. Sign in to ChatGPT again.',
  });
  await show({ providers: [chatgpt] }, { chatgpt: expired });
  expect(status('chatgpt')).toBe('Sign in again');
  await openRow('chatgpt');
  expect(row('chatgpt').textContent).toContain('tester@example.com · Plus · Session expired');
  expect(row('chatgpt').querySelector('[role="alert"]')?.textContent).toBe(
    'Your ChatGPT session expired. Try again or sign in again.',
  );
  await click(button('Try again', row('chatgpt')));
  expect(expired.act).toHaveBeenCalledWith('retry');
});

it('says that the account is blocked, and why another sign-in failed, when adding it', async () => {
  const chatgpt = {
    id: 'chatgpt',
    name: 'ChatGPT',
    preset: 'chatgpt',
    api: 'responses' as const,
    baseUrl: 'https://chatgpt.example/v1',
    credential: 'session:chatgpt',
  };
  host.presets = [
    ...PRESETS,
    preset('chatgpt', 'sign-in', 10, { name: 'ChatGPT', signIn: 'chatgpt', providers: [chatgpt] }),
  ];
  const blocked = chatgptAccount({
    signedIn: true,
    ready: false,
    requiresReauth: true,
    appealUrl: 'https://svc.example/appeal',
    attemptError: 'The sign-in timed out.',
    email: null,
    plan: null,
    pending: false,
    error: 'The sign-in timed out.',
  });
  const providers = own([]);
  await show({ providers }, { chatgpt: blocked });
  await openSheet();
  await choose('ChatGPT');
  await show({ providers: [...providers, chatgpt] }, { chatgpt: blocked });
  expect(sheet()!.textContent).toContain('Your ChatGPT account is blocked.');
  expect(sheet()!.textContent).toContain('The sign-in timed out.');
  // Nothing has gone wrong since: only the block shows.
  const only = chatgptAccount({ ...blocked.status!, attemptError: undefined, error: 'Blocked.' });
  await show({ providers: [...providers, chatgpt] }, { chatgpt: only });
  expect(sheet()!.textContent).toContain('Your ChatGPT account is blocked.');
  expect(sheet()!.textContent).not.toContain('Couldn’t sign in');
});

it('marks a blocked account’s row blocked, with no sign-in offered beside it', async () => {
  const chatgpt = {
    id: 'chatgpt',
    name: 'ChatGPT',
    preset: 'chatgpt',
    api: 'responses' as const,
    baseUrl: 'https://chatgpt.example/v1',
    credential: 'session:chatgpt',
  };
  host.presets = [
    ...PRESETS,
    preset('chatgpt', 'sign-in', 10, { name: 'ChatGPT', signIn: 'chatgpt', providers: [chatgpt] }),
  ];
  const blocked = chatgptAccount({
    signedIn: true,
    ready: false,
    requiresReauth: true,
    appealUrl: 'https://svc.example/appeal',
    email: null,
    plan: null,
    pending: false,
    error: 'Your ChatGPT account is blocked.',
  });
  await show({ providers: [chatgpt] }, { chatgpt: blocked });
  expect(status('chatgpt')).toBe('Account blocked');
  expect(row('chatgpt').textContent).not.toContain('Sign in');
});

it('offers Finish sign-out before signing in when adding ChatGPT after a failed sign-out', async () => {
  const chatgpt = {
    id: 'chatgpt',
    name: 'ChatGPT',
    preset: 'chatgpt',
    api: 'responses' as const,
    baseUrl: 'https://chatgpt.example/v1',
    credential: 'session:chatgpt',
  };
  host.presets = [
    ...PRESETS,
    preset('chatgpt', 'sign-in', 10, { name: 'ChatGPT', signIn: 'chatgpt', providers: [chatgpt] }),
  ];
  const revoked = chatgptAccount({
    signedIn: true,
    ready: false,
    requiresReauth: false,
    email: 'tester@example.com',
    plan: 'plus',
    pending: false,
    error: 'Could not remove the saved ChatGPT session. Try signing out again.',
  });
  const providers = own([]);
  await show({ providers }, { chatgpt: revoked });
  await openSheet();
  await choose('ChatGPT');
  await show({ providers: [...providers, chatgpt] }, { chatgpt: revoked });
  // Must not call `begin` against a revoked session; offers Finish sign-out first.
  expect(revoked.act).not.toHaveBeenCalled();
  expect(sheet()!.textContent).toContain('Previous sign-out didn’t finish.');
  await click(button('Finish sign-out', sheet()!));
  expect(vi.mocked(revoked.act).mock.calls).toEqual([['sign_out'], ['begin']]);
});

it('updates sign-in rows in place without unmounting when presets or sign-in config arrive', async () => {
  const chatgpt = {
    id: 'chatgpt',
    name: 'ChatGPT',
    preset: 'chatgpt',
    api: 'responses' as const,
    baseUrl: 'https://chatgpt.example/v1',
    credential: 'session:chatgpt',
  };
  const chatgptPreset = preset('chatgpt', 'sign-in', 10, {
    name: 'ChatGPT',
    signIn: 'chatgpt',
    providers: [chatgpt],
  });
  // Seed the preset cache without ChatGPT so the initial render starts in the
  // unavailable branch, then resolve host presets with ChatGPT asynchronously.
  await loadPresets(async () => PRESETS);
  host.presets = PRESETS;
  const presetsReady = deferred<ProviderPreset[]>();
  const baseBackend = vi.mocked(backend).getMockImplementation()!;
  vi.mocked(backend).mockImplementation(async (method, params) => {
    if (method === 'provider_presets') return presetsReady.promise;
    return baseBackend(method, params);
  });
  await show(
    { providers: [chatgpt, hosted()], signIns: {} },
    { chatgpt: chatgptAccount(signedOut()) },
  );
  expect(status('chatgpt')).toBe('This build of River Pilot can’t sign in to it');
  expect(status('hosted')).toBe('Sign-in not set up');
  // Gated OAuth rows must not query sign_in_status while their sign-in is missing.
  expect(native.calls).not.toContainEqual(['sign_in_status', { account: 'hosted' }]);
  const chatgptRowBefore = row('chatgpt');
  const chatgptSummaryBefore = chatgptRowBefore.querySelector<HTMLElement>('.provider-summary')!;
  const hostedRowBefore = row('hosted');
  const hostedSummaryBefore = hostedRowBefore.querySelector<HTMLElement>('.provider-summary')!;
  chatgptSummaryBefore.focus();
  expect(document.activeElement).toBe(chatgptSummaryBefore);

  // Resolving presets activates ChatGPT's AccountRow in place without replacing the DOM node.
  presetsReady.settle([...PRESETS, chatgptPreset]);
  await settle();
  expect(row('chatgpt')).toBe(chatgptRowBefore);
  expect(row('chatgpt').querySelector('.provider-summary')).toBe(chatgptSummaryBefore);
  expect(document.activeElement).toBe(chatgptSummaryBefore);
  expect(status('chatgpt')).toBe('Not signed in');
  expect(button('Sign in', row('chatgpt'))).toBeDefined();

  // Adding the OAuth sign-in activates OAuthRow in place without replacing its DOM node either.
  hostedSummaryBefore.focus();
  vi.mocked(backend).mockImplementation(baseBackend);
  host.presets = [...PRESETS, chatgptPreset];
  await show(
    { providers: [chatgpt, hosted()], signIns: { hosted: signIn } },
    { chatgpt: chatgptAccount(signedOut()) },
  );
  expect(native.calls).toContainEqual(['sign_in_status', { account: 'hosted' }]);
  expect(row('hosted')).toBe(hostedRowBefore);
  expect(row('hosted').querySelector('.provider-summary')).toBe(hostedSummaryBefore);
  expect(document.activeElement).toBe(hostedSummaryBefore);
  expect(status('hosted')).toBe('Not signed in');
});

it('opens the Add provider sheet once when Settings targets endpoints with addProvider', async () => {
  await act(async () =>
    root.render(
      <DaemonCapabilities value={['check_provider']}>
        <Settings
          config={{ ...defaultConfig, providers: own([]) }}
          configPath="/fixture/config.toml"
          updates={updates}
          chatgpt={chatgptAccount()}
          section={{ page: 'endpoints', addProvider: true }}
          threads={[]}
          close={close}
          fail={fail}
        />
      </DaemonCapabilities>,
    ),
  );
  await settle();
  expect(sheet()).not.toBeNull();
  expect(labelled('Search providers')).not.toBeNull();
  await click(sheet()!.querySelector<HTMLElement>('[aria-label="Close"]')!);
  expect(sheet()).toBeNull();
  // Switching to another Settings page and back to Providers does not reopen the sheet.
  await click(button('General', container.querySelector('.settings-nav')!));
  await click(button('Providers', container.querySelector('.settings-nav')!));
  await settle();
  expect(sheet()).toBeNull();
  // A fresh addProvider target while Settings is open opens the sheet again.
  await act(async () =>
    root.render(
      <DaemonCapabilities value={['check_provider']}>
        <Settings
          config={{ ...defaultConfig, providers: own([]) }}
          configPath="/fixture/config.toml"
          updates={updates}
          chatgpt={chatgptAccount()}
          section={{ page: 'endpoints', addProvider: true }}
          threads={[]}
          close={close}
          fail={fail}
        />
      </DaemonCapabilities>,
    ),
  );
  await settle();
  expect(sheet()).not.toBeNull();
});

it('cancels a pending addProvider sheet open when the user searches Settings before presets load', async () => {
  resetPresetCacheForTest();
  const presetsReady = deferred<ProviderPreset[]>();
  const baseBackend = vi.mocked(backend).getMockImplementation()!;
  vi.mocked(backend).mockImplementation(async (method, params) => {
    if (method === 'provider_presets') return presetsReady.promise;
    return baseBackend(method, params);
  });
  await act(async () =>
    root.render(
      <DaemonCapabilities value={['check_provider']}>
        <Settings
          config={{ ...defaultConfig, providers: own([]) }}
          configPath="/fixture/config.toml"
          updates={updates}
          chatgpt={chatgptAccount()}
          section={{ page: 'endpoints', addProvider: true }}
          threads={[]}
          close={close}
          fail={fail}
        />
      </DaemonCapabilities>,
    ),
  );
  expect(sheet()).toBeNull();
  const search = container.querySelector<HTMLInputElement>('.settings-search input')!;
  await type(search, 'theme');
  presetsReady.settle(PRESETS);
  await settle();
  expect(sheet()).toBeNull();
});
