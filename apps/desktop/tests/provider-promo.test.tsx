// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { backend } from '../src/api';
import { Palette } from '../src/Palette';
import { PROMO_KEY, resetProviderPromoForTest } from '../src/ProviderPromo';
import { defaultConfig, type Config, type ProviderPreset } from '../src/types';

vi.mock('../src/api', () => ({ backend: vi.fn() }));

/** A preset as the host offers it, under a logo of its own unless it is given another's. */
const preset = (id: string, icon = `M0 0h1v1H0Z ${id}`, over: Partial<ProviderPreset> = {}) =>
  ({
    id,
    name: id,
    description: '',
    connect: 'key',
    icon,
    providers: [],
    ...over,
  }) as ProviderPreset;
/** The host's presets, in the order it offers them: one from first run, and a vendor's two ways. */
const presets = [
  preset('hosted', undefined, { firstRun: true }),
  preset('account', 'M1 1h1v1H1Z vendor'),
  preset('keyed', 'M1 1h1v1H1Z vendor'),
  preset('second'),
  preset('third'),
];

const addProvider = vi.fn();
const close = vi.fn();
let stored: Map<string, string>;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Element.prototype.scrollIntoView = vi.fn();
  stored = new Map();
  vi.stubGlobal('localStorage', {
    getItem: vi.fn((key: string) => stored.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => stored.set(key, value)),
  });
  resetProviderPromoForTest();
  vi.mocked(backend).mockImplementation(async (method: string) =>
    method === 'provider_presets'
      ? presets
      : {
          models: [
            { id: 'gpt-5.5', provider: 'openai', api: 'responses' },
            { id: 'claude-opus-5', provider: 'anthropic', api: 'messages' },
          ],
          errors: [],
        },
  );
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

/** The composer's model list (`quick`) or the full picker, on this computer or a linked host. */
async function open({
  quick = true,
  host,
  config = defaultConfig,
}: { quick?: boolean; host?: string; config?: Config } = {}) {
  await act(async () => root.unmount());
  root = createRoot(container);
  await act(async () => {
    root.render(
      <Palette
        config={config}
        host={host}
        current="gpt-5.5"
        currentEffort="high"
        currentWindow={400_000}
        recent={[]}
        anchor={quick ? new DOMRect() : undefined}
        choose={vi.fn()}
        addProvider={addProvider}
        close={close}
      />,
    );
  });
}

const promo = () => container.querySelector<HTMLElement>('.quick-promo');
const button = (label: string) =>
  [...promo()!.querySelectorAll('button')].find(
    (each) => (each.getAttribute('aria-label') ?? each.textContent?.trim()) === label,
  )!;

it('offers to add a provider in the composer’s model list until it is dismissed', async () => {
  await open();
  expect(promo()!.textContent).toBe('Add more providers');
  // It stays through any number of openings.
  await open();
  expect(promo()).not.toBeNull();
  await act(async () => button('Dismiss').click());
  expect(promo()).toBeNull();
  // The list itself stays open, and nothing else was asked for.
  expect(close).not.toHaveBeenCalled();
  expect(addProvider).not.toHaveBeenCalled();
  expect(stored.has(PROMO_KEY)).toBe(true);
  // Dismissed, it is gone from every later opening, of a restarted window too.
  resetProviderPromoForTest();
  await open();
  expect(promo()).toBeNull();
});

it('opens Add provider from the offer, which then counts as seen', async () => {
  await open();
  await act(async () =>
    [...promo()!.querySelectorAll('button')]
      .find((each) => each.textContent === 'Add more providers')!
      .click(),
  );
  expect(addProvider).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  await open();
  expect(promo()).toBeNull();
});

it('keeps the offer out of the way of a search, a linked host’s list, and the full picker', async () => {
  await open();
  const input = container.querySelector<HTMLInputElement>('.quick-model input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'opus');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(promo()).toBeNull();
  // Add provider adds to this computer, not to the host that runs the thread.
  await open({ host: 'vm' });
  expect(promo()).toBeNull();
  await open({ quick: false });
  expect(promo()).toBeNull();
  // None of that dismissed it.
  expect(stored.has(PROMO_KEY)).toBe(false);
  await open();
  expect(promo()).not.toBeNull();
});

it('still hides a dismissed offer where the window cannot keep that', async () => {
  vi.stubGlobal('localStorage', {
    getItem: vi.fn(() => null),
    setItem: vi.fn(() => {
      throw new Error('storage is full');
    }),
  });
  await open();
  await act(async () => button('Dismiss').click());
  expect(promo()).toBeNull();
  await open();
  expect(promo()).toBeNull();
});

/** The logos the line shows, by the path each draws. */
const pile = () =>
  [...promo()!.querySelectorAll('.quick-promo-pile .provider-icon path')].map((path) =>
    path.getAttribute('d'),
  );

it('shows the logos of the first two providers that are not connected yet', async () => {
  await open();
  // Never a first-run offer's, and a vendor's two ways are one logo.
  expect(pile()).toEqual([presets[1].icon, presets[3].icon]);
  // Connected one way, a vendor is not among them, nor is any other that is connected.
  const provider = (id: string) => ({ ...defaultConfig.providers[0], id, preset: id });
  await open({ config: { ...defaultConfig, providers: [provider('keyed'), provider('second')] } });
  expect(pile()).toEqual([presets[4].icon]);
});
