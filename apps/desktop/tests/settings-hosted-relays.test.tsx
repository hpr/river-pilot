// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { listen } from '@tauri-apps/api/event';
import { act as action, backend } from '../src/api';
import { hostedStatus, phonesConnections } from '../src/lab/fixtures/phones';
import { Settings } from '../src/Settings';
import { defaultConfig, type ConnectionsConfig, type PhoneStatus } from '../src/types';
import type { Updates } from '../src/UpdateControls';

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
vi.mock('../src/api', () => ({ act: vi.fn(), backend: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => undefined) }));

/** A build that has relays of its own: what it says of them, `chosen` or not. */
const offers = (chosen: boolean): PhoneStatus => ({
  ...hostedStatus,
  connections: phonesConnections,
  hosted: { ...hostedStatus.hosted!, chosen },
});
let status: PhoneStatus;
let emitPhones: (status: PhoneStatus) => Promise<void>;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.mocked(listen).mockImplementation(async (name, handler) => {
    if (name === 'river-pilot-phones')
      emitPhones = (payload) => act(async () => handler({ event: name, id: 0, payload } as never));
    return () => {};
  });
  vi.mocked(backend).mockImplementation(async (method) =>
    method === 'phones' ? status : { models: [], errors: [], sounds: [], addresses: [] },
  );
  // A save stays under way unless a test lets it end: what shows then is the edit.
  vi.mocked(action).mockReturnValue(new Promise<void>(() => {}));
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

/** Settings → Phones, with the daemon's word on what is saved. */
const show = (hostedRelays?: boolean, connections: ConnectionsConfig = phonesConnections) =>
  act(async () =>
    root.render(
      <Settings
        config={{ ...defaultConfig, connections, hostedRelays }}
        configPath="/fixture/config.toml"
        updates={{ status: null, failure: { shown: null } } as unknown as Updates}
        chatgpt={{ status: null, phase: null, error: '', act: vi.fn() }}
        section={{ page: 'phones' }}
        close={vi.fn()}
        fail={vi.fn()}
      />,
    ),
  );
const options = () => [
  ...container.querySelectorAll<HTMLLabelElement>('.phone-relays label.phone-choice'),
];
const chosen = () =>
  options()
    .filter((option) => option.querySelector('input')!.checked)
    .map((option) => option.textContent);
const pick = (label: string) =>
  act(async () =>
    options()
      .find((option) => option.textContent === label)!
      .click(),
  );
const field = () => container.querySelector<HTMLInputElement>('input[aria-label="Relay URL"]');
const enter = (text: string) =>
  act(async () => {
    field()!.value = text;
    field()!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  });
const text = () => container.querySelector('.phone-relays p')!.textContent;
/** What was asked of the daemon, each as its whole patch. */
const patches = () =>
  vi.mocked(action).mock.calls.map(([asked]) => (asked as { patch: unknown }).patch);
const OURS = 'River Pilot’s relays';
const PUBLIC = 'Public relays (n0.computer)';
const OWN = 'Your own relay…';
const NONE = 'None: same network or VPN only';

it('asks for River Pilot’s relays by name and nothing else, and shows them at once', async () => {
  status = offers(false);
  await show(false);
  expect(chosen()).toEqual([PUBLIC]);
  await pick(OURS);
  expect(patches()).toEqual([{ connections: { relays: 'hosted' } }]);
  expect(chosen()).toEqual([OURS]);
});

it('shows them as chosen when the config says so, and the public ones in a build without them', async () => {
  status = offers(true);
  await show(true);
  expect(chosen()).toEqual([OURS]);
  expect(text()).toMatch(/^To use River Pilot’s relays, this computer registers/);
  for (const hosted of [null, undefined]) {
    await emitPhones({ ...status, hosted });
    expect(options().map((option) => option.textContent)).toEqual([PUBLIC, OWN, NONE]);
    expect(chosen()).toEqual([PUBLIC]);
    expect(text()).toMatch(/^n0.computer runs these relays/);
  }
});

it.each([
  [PUBLIC, 'public'],
  [NONE, 'none'],
] as const)(
  'leaves them for another option at once, and stays there: %s',
  async (label, relays) => {
    let saved!: () => void;
    vi.mocked(action).mockReturnValueOnce(new Promise<void>((resolve) => (saved = resolve)));
    status = offers(true);
    await show(true);
    await pick(label);
    expect(patches()).toEqual([{ connections: { relays } }]);
    expect(chosen()).toEqual([label]);
    // The config follows; the phones' status is still the one from before.
    await show(false, { ...phonesConnections, relays });
    await act(async () => saved());
    expect(chosen()).toEqual([label]);
  },
);

it('takes only their addresses, entered as the user’s own, as choosing them, and saves a list with others', async () => {
  status = offers(false);
  await show(false);
  await pick(OWN);
  const [one, two] = status.hosted!.relays;
  // Written without its last slash, it is still the same relay.
  await enter(`${one.replace(/\/$/, '')}, ${two}`);
  expect(patches()).toEqual([{ connections: { relays: 'hosted' } }]);
  expect(chosen()).toEqual([OURS]);
  expect(field()).toBeNull();

  await pick(OWN);
  expect(field()!.value).toBe('');
  const relays = [one, 'https://relay.example.com'];
  await enter(relays.join(' '));
  expect(patches().at(-1)).toEqual({ connections: { relays } });
  expect(chosen()).toEqual([OWN]);
  expect(text()).toContain('To use River Pilot’s relays in this list, this computer registers');
});

it('leaves a list with only their addresses as it is until someone changes it', async () => {
  status = offers(false);
  const relays = status.hosted!.relays.slice(0, 1);
  await show(false, { ...phonesConnections, relays });
  expect(chosen()).toEqual([OWN]);
  await enter(field()!.value);
  expect(patches()).toEqual([]);
  await pick(PUBLIC);
  expect(patches()).toEqual([{ connections: { relays: 'public' } }]);
});

it('shows them as chosen before the daemon has answered, and takes another choice then', async () => {
  vi.mocked(backend).mockImplementation((method) =>
    method === 'phones'
      ? new Promise(() => {})
      : Promise.resolve({ models: [], errors: [], sounds: [], addresses: [] }),
  );
  await show(true);
  expect(chosen()).toEqual([OURS]);
  await pick(PUBLIC);
  expect(patches()).toEqual([{ connections: { relays: 'public' } }]);
  expect(chosen()).toEqual([PUBLIC]);
});
