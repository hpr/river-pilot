// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { backend } from '../src/api';
import { AddProvider, PresetGallery, type AddProviderProps } from '../src/AddProvider';
import type { ChatgptAccount } from '../src/ChatgptControls';
import {
  keyOwner,
  looksLikeKey,
  useFoundProviders,
  type FoundProvider,
} from '../src/providerDiscovery';
import type { ProviderConfig, ProviderPreset } from '../src/types';

vi.mock('../src/api', () => ({ act: vi.fn(), backend: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn(async () => {}) }));

const provider = (
  id: string,
  name: string,
  more: Partial<ProviderConfig> = {},
): ProviderConfig => ({
  id,
  name,
  preset: id,
  api: 'chat',
  baseUrl: `https://api.${id}.example/v1`,
  credential: `env:${id.toUpperCase()}_API_KEY`,
  ...more,
});
const preset = (
  id: string,
  name: string,
  connect: ProviderPreset['connect'],
  more: Partial<ProviderPreset> = {},
): ProviderPreset => ({
  id,
  name,
  description: `What ${name} is.`,
  connect,
  default: false,
  order: 0,
  providers: [provider(id, name)],
  ...more,
});
const served = (id: string, name: string, port: number) =>
  preset(id, name, 'local', {
    providers: [provider(id, name, { baseUrl: `http://localhost:${port}/v1`, credential: 'none' })],
  });

// Keys here start as no real provider's do, and are put together as the tests run.
const alphaKey = `al-key-${'7'.repeat(30)}`;
const strayKey = `zz-${'9'.repeat(30)}`;

const hosted = preset('hosted', 'Hosted', 'sign-in', {
  signIn: 'hosted',
  oauth: { name: 'Hosted', issuer: 'https://auth.example/hosted', clientId: 'river-pilot' },
  providers: [provider('hosted', 'Hosted', { credential: 'session:hosted' })],
});
const alpha = preset('alpha', 'Alpha', 'key', {
  keyPrefixes: ['al-', 'al-key-'],
  keyUrl: 'https://www.alpha.example/keys',
  recommendedModel: 'alpha-large',
});
const beta = preset('beta', 'Beta', 'key', { keyPrefixes: ['be-key-'] });
const gamma = preset('gamma', 'Gamma', 'key');
const delta = preset('delta', 'Delta', 'key', { keyInEnvironment: true });
const llama = served('llama', 'Llama', 11434);
const studio = served('studio', 'Studio', 1234);
const custom = preset('custom', 'Custom', 'custom', {
  providers: [
    provider('custom', 'Custom', { baseUrl: 'https://example.com/v1', credential: 'none' }),
  ],
});
const PRESETS = [hosted, alpha, beta, gamma, delta, llama, studio, custom];

type Answer = { models: string[] } | { error: string };
const refused = { error: 'request to models failed: connection refused' };
/** What the host answers a check with, as each test sets it: here no local server runs. */
let check: (provider: ProviderConfig) => Answer | Promise<Answer>;
const props = {
  add: vi.fn<AddProviderProps['add']>(),
  remove: vi.fn<AddProviderProps['remove']>(),
  show: vi.fn<AddProviderProps['show']>(),
  close: vi.fn(),
  fail: vi.fn(),
};
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  check = (asked) =>
    asked.baseUrl.startsWith('http://localhost') ? refused : { models: ['a', 'b', 'c'] };
  vi.mocked(backend).mockImplementation(async (method, params) => {
    if (method === 'check_provider')
      return check((params as { provider: ProviderConfig }).provider);
    return null;
  });
  props.add.mockResolvedValue(true);
  props.remove.mockResolvedValue(true);
  // jsdom lays nothing out.
  Element.prototype.scrollIntoView = vi.fn();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const settle = () =>
  act(async () => {
    for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });

/** The sheet over nothing, as Settings or the setup wizard would open it. */
async function open(over: Partial<AddProviderProps> = {}) {
  await act(async () =>
    root.render(
      <AddProvider
        presets={PRESETS}
        providers={[]}
        signIns={{}}
        chatgpt={{} as ChatgptAccount}
        canCheck
        models={undefined}
        {...props}
        {...over}
      />,
    ),
  );
  await settle();
}

const sheet = () => container.querySelector<HTMLDialogElement>('dialog.add-provider')!;
const said = () => sheet().textContent ?? '';
const labelled = (label: string) =>
  sheet().querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
const search = () => labelled('Search providers');
const button = (text: string) => {
  const found = [...sheet().querySelectorAll('button')].find((each) => each.textContent === text);
  if (!found) throw new Error(`no button ${text}`);
  return found;
};
const offered = (text: string) =>
  [...sheet().querySelectorAll('button')].some((each) => each.textContent === text);
const click = async (element: HTMLElement) => {
  await act(async () => element.click());
  await settle();
};
const optionName = (option: Element) =>
  option.querySelector('.add-provider-option-name')!.firstChild!.textContent;
const options = () => [...sheet().querySelectorAll<HTMLElement>('[role="option"]')];
const selected = () => optionName(sheet().querySelector('[role="option"][aria-selected="true"]')!);
const choose = (name: string) => click(options().find((option) => optionName(option) === name)!);
const headings = () =>
  [...sheet().querySelectorAll('.add-provider-section')].map((heading) => heading.textContent);
/** The providers the host was asked to check, in the order it was asked. */
const checked = () =>
  vi
    .mocked(backend)
    .mock.calls.filter(([method]) => method === 'check_provider')
    .map(([, params]) => (params as { provider: ProviderConfig }).provider);
/** A check as the sheet shows it: each step, how it stands, and what it says. */
const steps = () =>
  [...sheet().querySelectorAll<HTMLElement>('.add-provider-steps > li')].map((step) => [
    step.dataset.step,
    step.dataset.state,
    (step.querySelector('[role="alert"]') ?? step.querySelector(':scope > span:last-child'))!
      .textContent,
  ]);

function setValue(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
async function type(input: HTMLInputElement, value: string) {
  await act(async () => setValue(input, value));
  await settle();
}
/** Pastes as a browser does: the paste, then, unless it was taken, the text in the field. */
async function paste(input: HTMLInputElement, text: string) {
  let taken = false;
  await act(async () => {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { getData: () => text } });
    input.dispatchEvent(event);
    taken = event.defaultPrevented;
    if (!taken) setValue(input, input.value + text);
  });
  await settle();
  return taken;
}
/** Presses `key` in the picker's search, or in the step that shows; whether it was taken. */
async function press(key: string) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  await act(async () => {
    (search() ?? sheet()).dispatchEvent(event);
  });
  return event.defaultPrevented;
}
/** The next frame, when a step puts the focus on what is to fix. */
const frame = () =>
  act(async () => {
    await new Promise((resolve) => requestAnimationFrame(resolve));
  });

/** A promise and the function that settles it. */
function deferred<T>() {
  let settleWith!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    settleWith = resolve;
  });
  return { promise, settle: settleWith };
}

it('knows a pasted key by how it starts, never shows it, and checks it where it belongs', async () => {
  const logs = ['log', 'debug', 'info', 'warn', 'error'].map((level) =>
    vi.spyOn(console, level as 'log').mockImplementation(() => {}),
  );
  await open();
  // What is no key goes into the search as anything pasted does.
  expect(await paste(search(), 'gamma')).toBe(false);
  expect(search().value).toBe('gamma');
  await type(search(), '');
  expect(await paste(search(), ` ${alphaKey}\n`)).toBe(true);
  expect(search().value).toBe('');
  expect(said()).toContain('This looks like an Alpha key');
  // Only how it starts is shown, the longest start that marks it: never the key, in words or in an attribute.
  expect(sheet().querySelector('.add-provider-hint code')!.textContent).toBe(
    `al-key-${'•'.repeat(8)}`,
  );
  expect(sheet().outerHTML).not.toContain('7777');
  // Nothing has asked a provider about it yet.
  expect(checked().filter((asked) => asked.credential.startsWith('token:'))).toEqual([]);
  expect(selected()).toBe('Alpha');
  await click(button('Add Alpha'));
  // It is in the field of Alpha's own step, hidden as any key typed there, and checked at once.
  expect(sheet().querySelector('h2')!.textContent).toBe('Alpha');
  expect(checked().at(-1)).toEqual({ ...alpha.providers[0], credential: `token:${alphaKey}` });
  expect(props.add).toHaveBeenCalledExactlyOnceWith([
    { ...alpha.providers[0], credential: `token:${alphaKey}` },
  ]);
  expect(said()).toContain('Alpha is connected');
  expect(said()).not.toContain('7777');
  for (const log of logs) expect(JSON.stringify(log.mock.calls)).not.toContain('7777');
});

it('says a or an before a provider by how its name is said', async () => {
  const xai = preset('xai', 'xAI', 'key', { keyPrefixes: ['xk-'] });
  await open({ presets: [alpha, beta, xai] });
  await paste(search(), `be-key-${'5'.repeat(24)}`);
  expect(said()).toContain('This looks like a Beta key');
  await click(button('Clear'));
  await paste(search(), `xk-${'5'.repeat(24)}`);
  expect(said()).toContain('This looks like an xAI key');
});

it('carries a pasted key nobody claims into the key preset picked next', async () => {
  await open();
  expect(await paste(search(), strayKey)).toBe(true);
  expect(said()).toContain(
    'That looks like a key, but River Pilot can’t tell whose. Pick its provider and it goes in for you.',
  );
  expect(sheet().outerHTML).not.toContain('9999');
  expect(offered('Add Alpha')).toBe(false);
  // Escape lets go of the key before it closes the sheet; Clear does too.
  await press('Escape');
  expect(said()).not.toContain('That looks like a key');
  expect(props.close).not.toHaveBeenCalled();
  await paste(search(), strayKey);
  await click(button('Clear'));
  expect(said()).not.toContain('That looks like a key');
  expect(document.activeElement).toBe(search());
  await choose('Gamma');
  expect(labelled('API key').value).toBe('');
  await click(sheet().querySelector<HTMLElement>('[aria-label="Back"]')!);
  // Held, it goes with a key preset and is checked there at once.
  const answer = deferred<Answer>();
  check = (asked) => (asked.preset === 'gamma' ? answer.promise : refused);
  await paste(search(), strayKey);
  await choose('Gamma');
  expect(labelled('API key').value).toBe(strayKey);
  expect(labelled('API key').type).toBe('password');
  expect(said()).not.toContain('9999');
  expect(checked().at(-1)).toEqual({ ...gamma.providers[0], credential: `token:${strayKey}` });
  expect(button('Checking…').disabled).toBe(true);
  answer.settle({ models: ['g'] });
  await settle();
  expect(said()).toContain('Gamma is connected');
});

it('leaves a held key behind when what is picked takes none', async () => {
  await open();
  await paste(search(), strayKey);
  await choose('Custom');
  expect(labelled('API key').value).toBe('');
  expect(props.add).not.toHaveBeenCalled();
});

it('offers the provider a refused key belongs to, and goes on there with the key', async () => {
  check = (asked) =>
    asked.preset === 'alpha'
      ? { models: ['alpha-large'] }
      : { error: 'models: HTTP 401 Unauthorized: no such key' };
  await open();
  await choose('Gamma');
  // A key that is nobody's is refused in the usual words, with nowhere else to send it.
  await type(labelled('API key'), strayKey);
  await click(button('Connect'));
  expect(sheet().querySelector('[role="alert"]')!.textContent).toBe(
    'The key wasn’t accepted. Check that you copied all of it.',
  );
  expect(sheet().querySelector('.add-provider-hint')).toBeNull();
  await type(labelled('API key'), alphaKey);
  // Not until it is refused: Gamma may take keys that start like another's.
  expect(sheet().querySelector('.add-provider-hint')).toBeNull();
  await click(button('Connect'));
  expect(labelled('API key').getAttribute('aria-invalid')).toBe('true');
  expect(sheet().querySelector('.add-provider-hint')!.textContent).toContain(
    'This looks like an Alpha key',
  );
  expect(sheet().querySelector('.add-provider-hint')!.textContent).toContain(
    'It starts with al-key-.',
  );
  expect(props.add).not.toHaveBeenCalled();
  await click(button('Add Alpha instead'));
  expect(checked().at(-1)).toEqual({ ...alpha.providers[0], credential: `token:${alphaKey}` });
  expect(props.add).toHaveBeenCalledExactlyOnceWith([
    { ...alpha.providers[0], credential: `token:${alphaKey}` },
  ]);
  expect(said()).toContain('Alpha is connected');
});

it('finds a local server that answers, and connects it without asking it again', async () => {
  check = (asked) => (asked.id === 'llama' ? { models: ['one', 'two', 'three'] } : refused);
  await open();
  expect(headings()[0]).toBe('Found on this computer');
  const row = sheet().querySelector('.add-provider-found-row')!;
  expect(row.querySelector('.add-provider-found-text')!.textContent).toBe(
    'Llama is running3 models at localhost:11434',
  );
  expect(row.querySelector('button')!.textContent).toBe('Connect');
  // A server that is not running is the usual case: no row, and nothing reported.
  expect(
    [...sheet().querySelectorAll('.add-provider-found-row strong')].map((each) => each.textContent),
  ).toEqual(['Llama is running', 'Delta key in your environment']);
  expect(props.fail).not.toHaveBeenCalled();
  // Each was asked once, however often the sheet is drawn again.
  expect(checked()).toEqual([llama.providers[0], studio.providers[0]]);
  await open({ presets: [...PRESETS] });
  // A search is for what was not found: the rows give way to what matches.
  await type(search(), 'llama');
  expect(headings()).toEqual([]);
  await type(search(), '');
  await click(sheet().querySelector<HTMLElement>('.add-provider-found-row button')!);
  expect(checked()).toHaveLength(2);
  expect(props.add).toHaveBeenCalledExactlyOnceWith(llama.providers);
  expect(said()).toContain('Llama is connected');
  expect(said()).toContain('3 models in the model picker.');
  await click(button('Done'));
  expect(props.show).toHaveBeenCalledExactlyOnceWith('llama', 'added');
});

it('asks no local server that is set up already, and none where the host cannot check', async () => {
  check = () => ({ models: ['one'] });
  await open({
    providers: [{ ...llama.providers[0], id: 'mine', baseUrl: 'http://LOCALHOST:11434/v1/' }],
  });
  expect(checked()).toEqual([studio.providers[0]]);
  expect(sheet().querySelector('.add-provider-found-row')!.textContent).toContain(
    'Studio is running',
  );
  await act(async () => root.unmount());
  vi.mocked(backend).mockClear();
  root = createRoot(container);
  await open({ presets: [llama, studio], canCheck: false });
  expect(backend).not.toHaveBeenCalled();
  expect(headings()).toEqual(['Run your own']);
});

it('offers a key in the environment, and sends nothing until it is used', async () => {
  await open();
  expect(headings()[0]).toBe('Found on this computer');
  const row = sheet().querySelector('.add-provider-found-row')!;
  expect(row.querySelector('.add-provider-found-text')!.textContent).toBe(
    'Delta key in your environmentDELTA_API_KEY · read each time, never copied',
  );
  expect(row.querySelector('button')!.textContent).toBe('Use it');
  expect(row.querySelector('code')!.textContent).toBe('DELTA_API_KEY');
  // Only the local servers were asked anything.
  expect(checked()).toEqual([llama.providers[0], studio.providers[0]]);
  await click(row.querySelector('button')!);
  expect(sheet().querySelector('h2')!.textContent).toBe('Delta');
  expect(checked().at(-1)).toEqual(delta.providers[0]);
  expect(props.add).toHaveBeenCalledExactlyOnceWith(delta.providers);
  expect(said()).toContain('Delta is connected');
});

it('offers no key in the environment that a provider reads already, and saves none unasked', async () => {
  await open({ providers: delta.providers });
  expect(sheet().querySelector('.add-provider-found-row')).toBeNull();
  // The same preset reading another variable leaves this one to offer.
  await open({ providers: [{ ...delta.providers[0], credential: 'env:OTHER_KEY' }] });
  expect(sheet().querySelector('.add-provider-found-row')!.textContent).toContain('Delta key');
  // A host that cannot check a provider still says what it has; Connect is the user's to press.
  await act(async () => root.unmount());
  vi.mocked(backend).mockClear();
  root = createRoot(container);
  await open({ canCheck: false });
  await click(sheet().querySelector<HTMLElement>('.add-provider-found-row button')!);
  expect(said()).toContain(
    'Reads the key from DELTA_API_KEY in the environment River Pilot started from.',
  );
  expect(backend).not.toHaveBeenCalled();
  expect(props.add).not.toHaveBeenCalled();
  await click(button('Connect'));
  expect(props.add).toHaveBeenCalledExactlyOnceWith(delta.providers);
});

it('shows a check as steps: the first turning while the host is asked, then each as it passed', async () => {
  const answer = deferred<Answer>();
  const saving = deferred<boolean>();
  check = (asked) => (asked.preset === 'alpha' ? answer.promise : refused);
  props.add.mockReturnValue(saving.promise);
  await open();
  await choose('Alpha');
  expect(sheet().querySelector('.add-provider-steps')).toBeNull();
  await type(labelled('API key'), alphaKey);
  await click(button('Connect'));
  expect(steps()).toEqual([
    ['reach', 'running', 'Reach api.alpha.example'],
    ['key', 'waiting', 'Check the key'],
    ['models', 'waiting', 'List its models'],
  ]);
  expect(sheet().querySelector('[data-state="running"] [role="status"]')).not.toBeNull();
  answer.settle({ models: ['a', 'b', 'c'] });
  await settle();
  expect(steps()).toEqual([
    ['reach', 'passed', 'Reached api.alpha.example'],
    ['key', 'passed', 'Key accepted'],
    ['models', 'passed', '3 models listed'],
  ]);
  saving.settle(true);
  await settle();
  expect(said()).toContain('Alpha is connected');
});

it('marks the step a failed check stopped at, in plain words, with what the host said under it', async () => {
  let error = '';
  check = () => ({ error });
  const fails = async (said: string) => {
    error = said;
    await click(button('Connect'));
    // What the host said stays under Details, as it came.
    expect(sheet().querySelector('.add-provider-steps details pre')!.textContent).toBe(said);
    expect(props.add).not.toHaveBeenCalled();
    return steps();
  };
  await open();
  await choose('Alpha');
  await type(labelled('API key'), alphaKey);
  expect(await fails('request to models failed: connection refused')).toEqual([
    ['reach', 'failed', 'Couldn’t reach api.alpha.example. Check the address and your connection.'],
    ['key', 'waiting', 'Check the key'],
    ['models', 'waiting', 'List its models'],
  ]);
  expect(await fails('models: HTTP 404 Not Found: no such route')).toEqual([
    [
      'reach',
      'failed',
      'There’s no model list at https://api.alpha.example/v1. Check the address.',
    ],
    ['key', 'waiting', 'Check the key'],
    ['models', 'waiting', 'List its models'],
  ]);
  // A server that answered was reached, whatever it answered.
  expect(await fails('models: HTTP 401 Unauthorized: bad key')).toEqual([
    ['reach', 'passed', 'Reached api.alpha.example'],
    ['key', 'failed', 'The key wasn’t accepted. Check that you copied all of it.'],
    ['models', 'waiting', 'List its models'],
  ]);
  // The focus goes to what is to fix: the key.
  await frame();
  expect(document.activeElement).toBe(labelled('API key'));
  // It answered, but nothing says the key was accepted: that step stays open.
  expect(await fails('models: HTTP 500 Internal Server Error: boom')).toEqual([
    ['reach', 'passed', 'Reached api.alpha.example'],
    ['key', 'waiting', 'Check the key'],
    ['models', 'failed', 'Couldn’t list Alpha’s models.'],
  ]);
  // A variable that is not set stopped it before any server was asked.
  // Alpha's is not in the environment, so reading it there is asked for under Advanced.
  await click(sheet().querySelector<HTMLElement>('.add-provider-advanced input[type="checkbox"]')!);
  expect(
    await fails('ALPHA_API_KEY is not set in the environment that launched River Pilot'),
  ).toEqual([
    ['reach', 'waiting', 'Reach api.alpha.example'],
    [
      'key',
      'failed',
      'ALPHA_API_KEY isn’t set in the environment River Pilot started from. Paste the key instead, or set the variable and restart River Pilot.',
    ],
    ['models', 'waiting', 'List its models'],
  ]);
});

it('has a step for the key only where a key goes with the check', async () => {
  const answer = deferred<Answer>();
  check = () => answer.promise;
  await open({ presets: [studio, custom] });
  await choose('Studio');
  await click(button('Connect'));
  expect(steps().map(([step]) => step)).toEqual(['reach', 'models']);
  expect(steps()[0][2]).toBe('Reach localhost:1234');
  // Escape stops waiting, and the steps go with the check.
  await press('Escape');
  expect(sheet().querySelector('.add-provider-steps')).toBeNull();
  await click(sheet().querySelector<HTMLElement>('[aria-label="Back"]')!);
  await choose('Custom');
  await type(labelled('Provider base URL'), 'https://models.example.org/v1');
  await click(button('Connect'));
  expect(steps().map(([step]) => step)).toEqual(['reach', 'models']);
  await press('Escape');
  await type(labelled('API key'), strayKey);
  await click(button('Connect'));
  expect(steps().map(([step]) => step)).toEqual(['reach', 'key', 'models']);
  // A server that wants a key it was not given says so on a step of its own.
  await press('Escape');
  await type(labelled('API key'), '');
  check = () => ({ error: 'models: HTTP 401 Unauthorized: key required' });
  await click(button('Connect'));
  expect(steps().map(([step, state]) => [step, state])).toEqual([
    ['reach', 'passed'],
    ['key', 'failed'],
    ['models', 'waiting'],
  ]);
  expect(offered('Save anyway')).toBe(true);
});

it('checks a key as it is pasted into its field, and one typed only when asked', async () => {
  await open();
  await choose('Alpha');
  // Where to get one, and nothing of an environment that holds none.
  expect(sheet().querySelector('.add-provider-key-help')!.textContent).toBe(
    'No key yet? Get one at alpha.example',
  );
  expect(sheet().querySelector('.add-provider-or')).toBeNull();
  await type(labelled('API key'), alphaKey);
  expect(checked().filter((asked) => asked.preset === 'alpha')).toEqual([]);
  expect(props.add).not.toHaveBeenCalled();
  await type(labelled('API key'), '');
  expect(await paste(labelled('API key'), alphaKey)).toBe(false);
  expect(checked().at(-1)).toEqual({ ...alpha.providers[0], credential: `token:${alphaKey}` });
  expect(props.add).toHaveBeenCalledOnce();
  expect(said()).toContain('Alpha is connected');
});

it('saves no pasted key unchecked: where the host cannot check, Connect is asked for', async () => {
  await open({ canCheck: false });
  await paste(search(), alphaKey);
  await click(button('Add Alpha'));
  expect(labelled('API key').value).toBe(alphaKey);
  expect(props.add).not.toHaveBeenCalled();
  await paste(labelled('API key'), 'more');
  expect(props.add).not.toHaveBeenCalled();
  await click(button('Connect'));
  expect(props.add).toHaveBeenCalledOnce();
});

it('offers the recommended model for new threads once added, and changes it on Done', async () => {
  check = () => ({ models: ['alpha-small', 'alpha-large'] });
  const set = vi.fn<(model: string) => Promise<boolean>>();
  const defaultModel = { current: 'old/model-x', set };
  await open({ defaultModel, providers: alpha.providers });
  await choose('Alpha');
  await type(labelled('API key'), alphaKey);
  await click(button('Connect'));
  expect(said()).toContain('Alpha 2 is connected');
  const radios = () => [...sheet().querySelectorAll<HTMLInputElement>('input[type="radio"]')];
  expect(radios().map((radio) => [radio.closest('label')!.textContent, radio.checked])).toEqual([
    ['Keep new threads on old/model-x', true],
    [
      'Start new threads on alpha-large' +
        'Recommended by Alpha. Threads you have keep their model.',
      false,
    ],
  ]);
  // It could not be changed: said here, and the sheet stays.
  set.mockResolvedValueOnce(false);
  await click(radios()[1]);
  await click(button('Done'));
  // The model is the new provider's own, by the id it was saved under.
  expect(set).toHaveBeenCalledExactlyOnceWith('alpha-2/alpha-large');
  expect(sheet().querySelector('[role="alert"]')!.textContent).toBe(
    'Couldn’t change the model new threads start on. Try again, or keep the one they have.',
  );
  expect(props.show).not.toHaveBeenCalled();
  expect(props.fail).not.toHaveBeenCalled();
  // A change that throws is the host's failure to report, and reads the same here.
  const broken = new Error('link down');
  set.mockRejectedValueOnce(broken);
  await click(button('Done'));
  expect(props.fail).toHaveBeenCalledExactlyOnceWith(broken);
  expect(props.show).not.toHaveBeenCalled();
  set.mockResolvedValueOnce(true);
  await click(button('Done'));
  expect(set).toHaveBeenCalledTimes(3);
  expect(props.show).toHaveBeenCalledExactlyOnceWith('alpha-2', 'added');
});

it('keeps new threads as they are unless the other choice is made', async () => {
  check = () => ({ models: ['alpha-large'] });
  const set = vi.fn(async () => true);
  await open({ defaultModel: { current: 'old/model-x', set } });
  await paste(search(), alphaKey);
  await click(button('Add Alpha'));
  expect(sheet().querySelectorAll('input[type="radio"]')).toHaveLength(2);
  await click(button('Done'));
  expect(set).not.toHaveBeenCalled();
  expect(props.show).toHaveBeenCalledExactlyOnceWith('alpha', 'added');
});

it('offers no model for new threads without one to keep, one listed, or one recommended', async () => {
  const set = vi.fn(async () => true);
  const add = async (over: Partial<AddProviderProps>, name: string) => {
    await act(async () => root.unmount());
    root = createRoot(container);
    await open(over);
    await choose(name);
    await type(labelled('API key'), alphaKey);
    await click(button('Connect'));
    expect(said()).toContain(`${name} is connected`);
    return sheet().querySelectorAll('input[type="radio"]').length;
  };
  check = () => ({ models: ['alpha-large'] });
  // New threads start on nothing yet: there is nothing to keep, so nothing to ask.
  expect(await add({ defaultModel: { current: '', set } }, 'Alpha')).toBe(0);
  expect(await add({}, 'Alpha')).toBe(0);
  expect(await add({ defaultModel: { current: 'old/model-x', set } }, 'Beta')).toBe(0);
  check = () => ({ models: ['alpha-small'] });
  expect(await add({ defaultModel: { current: 'old/model-x', set } }, 'Alpha')).toBe(0);
  // Where the host checks nothing, no list says the model is there.
  expect(
    await add({ defaultModel: { current: 'old/model-x', set }, canCheck: false }, 'Alpha'),
  ).toBe(0);
});

it('moves through rows and tiles in reading order, and along a grid with Left and Right', async () => {
  await open({ presets: PRESETS.filter((each) => each !== delta) });
  const names = () => options().map(optionName);
  expect(names()).toEqual(['Hosted', 'Alpha', 'Beta', 'Gamma', 'Llama', 'Studio', 'Custom']);
  // An account is a row that says what it is; a key or a server is a tile in a grid of three.
  const grid = (name: string) =>
    options().find((option) => optionName(option) === name)!.parentElement!.className;
  expect(grid('Hosted')).toBe('add-provider-rows');
  expect(grid('Alpha')).toBe('add-provider-tiles');
  expect(grid('Custom')).toBe('add-provider-tiles');
  // A tile's description is its tooltip, and what assistive technology reads of it.
  const tile = options()[1];
  expect(tile.title).toBe('What Alpha is.');
  expect(document.getElementById(tile.getAttribute('aria-describedby')!)!.textContent).toBe(
    'What Alpha is.',
  );
  expect(options()[0].textContent).toContain('What Hosted is.');
  expect(selected()).toBe('Hosted');
  // A row has no grid to move along: Left and Right are not taken.
  expect(await press('ArrowRight')).toBe(false);
  expect(selected()).toBe('Hosted');
  expect(await press('ArrowDown')).toBe(true);
  expect(selected()).toBe('Alpha');
  expect(await press('ArrowLeft')).toBe(false);
  expect(selected()).toBe('Alpha');
  expect(await press('ArrowRight')).toBe(true);
  expect(await press('ArrowRight')).toBe(true);
  expect(selected()).toBe('Gamma');
  // Right stops at the end of its grid; Down goes on in reading order.
  expect(await press('ArrowRight')).toBe(false);
  expect(selected()).toBe('Gamma');
  await press('ArrowDown');
  expect(selected()).toBe('Llama');
  await press('ArrowRight');
  await press('ArrowRight');
  expect(selected()).toBe('Custom');
  await press('ArrowLeft');
  expect(selected()).toBe('Studio');
  await press('ArrowUp');
  expect(selected()).toBe('Llama');
  await press('Home');
  expect(selected()).toBe('Hosted');
  // With a search typed, Left and Right move its caret, and what matches is a list of rows.
  await type(search(), 'a');
  expect(grid(selected()!)).toBe('add-provider-rows');
  await press('ArrowDown');
  const before = selected();
  expect(await press('ArrowRight')).toBe(false);
  expect(await press('ArrowLeft')).toBe(false);
  expect(selected()).toBe(before);
  await press('Enter');
  expect(sheet().querySelector('h2')!.textContent).toBe(before);
});

it('lists discovered providers first, then sign-ins, keys and servers', async () => {
  await open({});
  expect(headings()).toEqual([
    'Found on this computer',
    'Sign in with an account',
    'Use an API key',
    'Run your own',
  ]);
  await open({ presets: PRESETS.filter((each) => each !== delta) });
  expect(headings()).toEqual(['Sign in with an account', 'Use an API key', 'Run your own']);
});

it('opens on one vendor’s ways to connect, a button each, and comes back to them', async () => {
  await open({ first: { name: 'Alpha', about: 'Either way in.', ways: [hosted, alpha] } });
  const ways = () => [...sheet().querySelectorAll<HTMLButtonElement>('.add-provider-way')];
  expect(sheet().querySelector('h2')!.textContent).toBe('Alpha');
  // What they connect, said over the choice.
  expect(sheet().querySelector('.add-provider-ways p')!.textContent).toBe('Either way in.');
  // Its ways and no other: each named for what choosing it does, "or" between the two.
  expect(options()).toEqual([]);
  expect(ways().map((way) => way.textContent)).toEqual([
    'Sign in with Hosted',
    'Connect with an API key',
  ]);
  expect(sheet().querySelectorAll('.add-provider-or')).toHaveLength(1);
  // The one chosen opens under the vendor's name still, and Back from it is back to the choice.
  await click(ways()[1]);
  expect(labelled('API key')).not.toBeNull();
  expect(sheet().querySelector('h2')!.textContent).toBe('Alpha');
  await press('Escape');
  expect(ways()).toHaveLength(2);
  expect(props.close).not.toHaveBeenCalled();
  // From the choice, Escape closes the sheet.
  await press('Escape');
  expect(props.close).toHaveBeenCalledTimes(1);
});

it('opens on a provider chosen before it opened, in place of its list', async () => {
  await open({ first: alpha });
  expect(options()).toEqual([]);
  expect(sheet().querySelector('h2')!.textContent).toBe('Alpha');
  expect(labelled('API key')).not.toBeNull();
  // Nothing is asked of its server until a key is given.
  expect(checked().map((asked) => asked.id)).not.toContain('alpha');
  // The sheet opened on it: there is no list it came from, so no way back, and Escape closes.
  expect(sheet().querySelector('.add-provider-back')).toBeNull();
  await press('Escape');
  expect(props.close).toHaveBeenCalledTimes(1);
});

it('offers the key the environment holds as an option of its own, taken in a click', async () => {
  check = () => ({ models: ['delta-one'] });
  await open({ first: delta });
  // First on the step, over the field a key is pasted into.
  const option = button('Use DELTA_API_KEY from your environment');
  expect(
    option.compareDocumentPosition(labelled('API key')) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(sheet().querySelectorAll('.add-provider-or')).toHaveLength(1);
  await click(option);
  // Checked and saved as it stands: there is nothing more to press.
  expect(checked().at(-1)).toEqual(delta.providers[0]);
  expect(props.add).toHaveBeenCalledExactlyOnceWith(delta.providers);
  expect(said()).toContain('Delta is connected');
});

it('opens a vendor’s one way under the vendor’s name and logo, with nowhere to go back to', async () => {
  check = () => ({ models: ['alpha-small'] });
  await open({ first: { name: 'Alphabet', icon: 'M1 1h2v2H1Z', ways: [alpha] } });
  // Titled by the name alone: what it says under it is how the name is added.
  expect(sheet().querySelector('h2')!.textContent).toBe('Alphabet');
  expect(said()).toContain(`Add ${alpha.description}`);
  expect(sheet().querySelector('.add-provider-head .provider-icon path')!.getAttribute('d')).toBe(
    'M1 1h2v2H1Z',
  );
  expect(sheet().querySelector('.add-provider-back')).toBeNull();
  await type(labelled('API key'), alphaKey);
  await click(button('Connect'));
  expect(said()).toContain('Alphabet is connected');
  // Another to add is any of them: the whole list, under their own names.
  await click(button('Add another'));
  expect(options().length).toBeGreaterThan(0);
  await choose('Beta');
  expect(sheet().querySelector('h2')!.textContent).toBe('Beta');
  // Chosen from the list, a step has the list to go back to.
  expect(sheet().querySelector('.add-provider-back')).not.toBeNull();
});

it('goes back to the list from a provider just added, to add another', async () => {
  check = () => ({ models: ['alpha-small', 'alpha-large'] });
  const set = vi.fn(async () => true);
  await open({ first: alpha, defaultModel: { current: 'old/model-x', set } });
  await type(labelled('API key'), alphaKey);
  await click(button('Connect'));
  expect(said()).toContain('Alpha is connected');
  expect(props.add).toHaveBeenCalledTimes(1);
  // The choice made on the way is kept: new threads start on its model.
  await click(sheet().querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]);
  await click(button('Add another'));
  expect(set).toHaveBeenCalledExactlyOnceWith('alpha/alpha-large');
  // The list again, the sheet still open, and nothing taken back.
  expect(options().length).toBeGreaterThan(0);
  expect(props.show).not.toHaveBeenCalled();
  expect(props.close).not.toHaveBeenCalled();
  expect(props.remove).not.toHaveBeenCalled();
  await choose('Beta');
  expect(sheet().querySelector('h2')!.textContent).toBe('Beta');
});

it('draws the gallery as the picker’s sections, with nothing in it to choose', async () => {
  await act(async () => root.render(<PresetGallery presets={PRESETS} />));
  const sections = [...container.querySelectorAll('.add-provider-group')].map((group) => [
    group.querySelector('.add-provider-section')!.textContent,
    group.lastElementChild!.className,
    [...group.querySelectorAll('.add-provider-option-name')].map((name) => name.textContent),
  ]);
  expect(sections).toEqual([
    ['Sign in with an account', 'add-provider-rows', ['Hosted']],
    ['Use an API key', 'add-provider-tiles', ['Alpha', 'Beta', 'Gamma', 'Delta']],
    ['Run your own', 'add-provider-tiles', ['Llama', 'Studio', 'Custom']],
  ]);
  expect(container.querySelector('button, input, [role="option"]')).toBeNull();
});

it('tells a key by its shape, and whose it is by how it starts', () => {
  expect(looksLikeKey('k'.repeat(20))).toBe(true);
  expect(looksLikeKey('k'.repeat(19))).toBe(false);
  expect(looksLikeKey(`${'k'.repeat(12)} ${'k'.repeat(12)}`)).toBe(false);
  // An address is one long token too, and is no key.
  expect(looksLikeKey('https://models.example.org/v1')).toBe(false);
  expect(keyOwner(PRESETS, alphaKey)).toBe(alpha);
  expect(keyOwner(PRESETS, `be-key-${'1'.repeat(20)}`)).toBe(beta);
  expect(keyOwner(PRESETS, strayKey)).toBeUndefined();
  // Claimed by two, it is nobody's to say.
  const rival = preset('rival', 'Rival', 'key', { keyPrefixes: ['al-key-'] });
  expect(keyOwner([...PRESETS, rival], alphaKey)).toBeUndefined();
  // A host that says nothing of keys claims none.
  expect(keyOwner([gamma, delta, hosted], alphaKey)).toBeUndefined();
  expect(keyOwner([preset('empty', 'Empty', 'key', { keyPrefixes: [''] })], alphaKey)).toBe(
    undefined,
  );
});

it('finds providers once a mount, and drops what answers after it has gone', async () => {
  const answers: Record<string, ReturnType<typeof deferred<Answer>>> = {
    llama: deferred<Answer>(),
    studio: deferred<Answer>(),
  };
  check = (asked) => answers[asked.id].promise;
  let seen: FoundProvider[] = [];
  let draws = 0;
  function Probe({
    presets,
    canCheck,
  }: {
    presets: ProviderPreset[] | undefined;
    canCheck: boolean;
  }) {
    seen = useFoundProviders(presets, [], canCheck);
    draws++;
    return null;
  }
  const draw = (presets: ProviderPreset[] | undefined, canCheck = true) =>
    act(async () => root.render(<Probe presets={presets} canCheck={canCheck} />));
  // Nothing to ask of before the host has said what it offers.
  await draw(undefined);
  expect(checked()).toEqual([]);
  await draw([...PRESETS]);
  await draw([...PRESETS]);
  expect(checked()).toEqual([llama.providers[0], studio.providers[0]]);
  // What needs no request is known at once: the key the host says is in its environment.
  expect(seen).toEqual([{ preset: delta, kind: 'env', env: 'DELTA_API_KEY' }]);
  answers.llama.settle({ models: ['one', 'two'] });
  await settle();
  expect(seen).toEqual([
    { preset: llama, kind: 'local', models: 2 },
    { preset: delta, kind: 'env', env: 'DELTA_API_KEY' },
  ]);
  await act(async () => root.unmount());
  const drawn = draws;
  answers.studio.settle({ models: ['late'] });
  await settle();
  expect(draws).toBe(drawn);
  root = createRoot(container);
  vi.mocked(backend).mockClear();
  await draw([...PRESETS], false);
  expect(backend).not.toHaveBeenCalled();
  expect(seen).toEqual([{ preset: delta, kind: 'env', env: 'DELTA_API_KEY' }]);
});
