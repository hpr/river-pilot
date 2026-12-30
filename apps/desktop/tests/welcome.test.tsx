// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { SetupBack } from '../src/FirstRun';
import { SetupPresets } from '../src/HowItWorks';
import { DaemonCapabilities } from '../src/hooks';
import { Welcome, checkConnection, firstRunPatch } from '../src/Welcome';
import { resetLaunchOffersForTest } from '../src/launchOffer';
import { refreshSharing } from '../src/sharingOffers';
import type { ChatgptStatus } from '../src/ChatgptControls';
import { defaultConfig, type Config, type ProviderPreset, type SharingOffer } from '../src/types';

const native = vi.hoisted(() => ({
  status: null as unknown as ChatgptStatus,
  calls: [] as [string, Record<string, unknown> | undefined][],
  connect: (): Promise<unknown> => Promise.reject(new Error('Fixture provider: unreachable')),
  offer: (): Promise<unknown> => Promise.resolve({ shown: false }),
  sharing: (): Promise<SharingOffer[]> => Promise.resolve([]),
  save: vi.fn<() => Promise<unknown>>(),
  handlers: new Map<string, () => void>(),
  cancelFails: false,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (command: string, args?: Record<string, unknown>) => {
    native.calls.push([command, args]);
    if (command === 'sign_in_status') return { ...native.status };
    if (command === 'sign_in_begin') {
      native.status.pending = true;
      return null;
    }
    if (command === 'sign_in_cancel') {
      if (native.cancelFails) throw new Error('The sign-in could not be canceled.');
      native.status.pending = false;
      return null;
    }
    if (command === 'backend' && args?.method === 'welcome_connectivity') return native.connect();
    if (command === 'backend' && args?.method === 'provider_offer') return native.offer();
    if (command === 'backend' && args?.method === 'check_provider') return { models: ['local-a'] };
    if (command === 'backend' && args?.method === 'provider_sharing') {
      const offers = await native.sharing();
      return { accounts: offers.map((offer) => offer.account), offers };
    }
    if (command === 'backend' && args?.method === 'provider_sharing_set') return native.save();
    throw new Error(`unexpected command ${command}`);
  }),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (event: string, handler: () => void) => {
    native.handlers.set(event, handler);
    return () => native.handlers.delete(event);
  }),
}));

const hosted: ProviderPreset = {
  id: 'hosted',
  name: 'Hosted',
  description: 'A hosted service you sign in to.',
  connect: 'sign-in',
  signIn: 'hosted',
  oauth: { name: 'Hosted', issuer: 'https://auth.example/tenant', clientId: 'river-pilot' },
  default: false,
  firstRun: true,
  order: 1,
  providers: [
    {
      id: 'hosted',
      name: 'Hosted',
      api: 'responses',
      baseUrl: 'https://api.example/v1',
      auth: 'bearer',
      credential: 'session:hosted',
    },
  ],
};

const keyed: ProviderPreset = {
  id: 'keyed',
  name: 'Keyed',
  description: 'A provider you bring a key for.',
  connect: 'key',
  default: true,
  order: 2,
  providers: [
    {
      id: 'keyed',
      name: 'Keyed',
      api: 'responses',
      baseUrl: 'https://keyed.example/v1',
      auth: 'bearer',
      credential: 'env:KEYED_API_KEY',
    },
  ],
};

let container: HTMLDivElement;
let root: Root;
let props: {
  config: Config;
  presets: ProviderPreset[] | undefined;
  addProvider: Mock<() => void>;
  providers: Mock<() => void>;
  setUp: Mock<(patch: Record<string, unknown>) => Promise<void>>;
  startFirstThread: Mock<() => Promise<boolean>>;
  dismiss: Mock<() => Promise<void>>;
};

const settle = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  });

/** A provider "Add provider" adds, beside the ones there were. */
const another = { ...keyed.providers[0], id: 'keyed-2', name: 'Keyed 2' };

/** The way back the step offers the window, as its Back button would take it. */
let wayBack: (() => void) | undefined;
const goBack = () => act(async () => wayBack!());

/** What the window's daemon says it answers; an older one names no `provider_offer`. */
let capabilities = ['provider_offer'];

async function render() {
  await act(async () =>
    root.render(
      <DaemonCapabilities value={capabilities}>
        <SetupPresets value={props.presets}>
          <SetupBack value={(way) => (wayBack = way)}>
            <Welcome
              config={props.config}
              presets={props.presets}
              addProvider={props.addProvider}
              providers={props.providers}
              setUp={props.setUp}
              startFirstThread={props.startFirstThread}
              dismiss={props.dismiss}
            />
          </SetupBack>
        </SetupPresets>
      </DaemonCapabilities>,
    ),
  );
  await settle();
}

const panel = () => container.querySelector('[aria-label="Welcome setup"]');
// The step's own buttons: How it works' are asked for by their labels.
const buttons = () => [...container.querySelectorAll<HTMLButtonElement>('.first-run-start button')];
/** What a button says: a tile's name, without its provider's mark. */
const label = (element: Element) =>
  (element.querySelector(':scope > span:last-child') ?? element).textContent;
const button = (text: string) => {
  const found = buttons().find((element) => label(element) === text);
  if (!found) throw new Error(`no button ${text}: ${buttons().map(label)}`);
  return found;
};
const click = async (text: string) => {
  await act(async () => button(text).click());
  await settle();
};
const heading = () => container.querySelector('h2')?.textContent;
/** The providers the Connect step shows as connected, by name: each in a tile's place. */
const added = () =>
  [...container.querySelectorAll('.setup-tile-connected > span:not(.provider-icon)')].map(
    (item) => item.textContent,
  );
/** The step's tiles still to press: a provider each, then the rest. */
const tiles = () => [...container.querySelectorAll<HTMLButtonElement>('button.setup-tile')];
const commands = (name: string) => native.calls.filter(([command]) => command === name);

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  native.status = {
    signedIn: false,
    ready: false,
    requiresReauth: false,
    email: null,
    plan: null,
    pending: false,
    error: null,
  };
  native.cancelFails = false;
  native.connect = () => Promise.reject(new Error('Fixture provider: unreachable'));
  native.offer = () => Promise.resolve({ shown: false });
  native.sharing = async () => [];
  native.save.mockReset();
  await refreshSharing();
  native.calls = [];
  resetLaunchOffersForTest();
  native.handlers.clear();
  props = {
    config: { ...defaultConfig, providers: [...keyed.providers], signIns: {} },
    presets: [keyed, hosted],
    addProvider: vi.fn<() => void>(),
    providers: vi.fn<() => void>(),
    setUp: vi.fn<(patch: Record<string, unknown>) => Promise<void>>(async () => {}),
    startFirstThread: vi.fn<() => Promise<boolean>>(async () => true),
    dismiss: vi.fn(async () => {}),
  };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('first-run welcome', () => {
  it('offers each first-run sign-in, as the main button, above your own providers', async () => {
    props.config = { ...props.config, providers: [] };
    await render();
    expect(heading()).toBe('Connect a provider');
    expect(container.querySelector('.first-run-what')?.textContent).toBe(
      'Use Hosted to connect to models, your own providers, or both.',
    );
    expect(buttons().map(label)).toEqual(['Sign in to Hosted', 'Add a provider', 'Set up later']);
    // The sign-in is the step's main button, one's own providers a tile under it, and putting
    // it off a quiet word; none takes the focus.
    expect(buttons().map((element) => element.className)).toEqual([
      'primary',
      'setup-tile setup-tile-more',
      'link',
    ]);
    // More than the sign-in above, whether or not it is taken: under a rule that says so, and
    // named for those who cannot see it.
    const own = container.querySelector('.setup-providers')!;
    expect(own.getAttribute('aria-label')).toBe('Your own providers');
    expect(own.firstElementChild?.getAttribute('role')).toBe('separator');
    expect(own.firstElementChild?.textContent).toBe('More');
    for (const element of buttons()) expect(element.hasAttribute('autofocus')).toBe(false);
    expect(document.activeElement).toBe(document.body);
    expect(container.textContent).not.toContain('Check connection');
    // The choice has nothing to explain: no check's failure is shown on it.
    expect(container.querySelector('details, pre, .setup-said')).toBeNull();
  });

  it('promotes an offer its service vouches for only while the service says it is on', async () => {
    const offer = {
      badge: 'Launch offer',
      title: 'Free tokens',
      text: 'Sign in with a Hosted account and use its models at no cost.',
      serves: 'open models',
      url: 'https://auth.example/offer',
    };
    const offered = () =>
      container.querySelector('.first-run-start .setup-offer')?.getAttribute('aria-label');
    // Switched off at the service: no card, and the sign-in waits in the row as any other.
    props.presets = [keyed, { ...hosted, offer }];
    await render();
    expect(offered()).toBeUndefined();
    expect(buttons().map(label)).toEqual([
      'Sign in to Hosted',
      'More providers',
      'Continue',
      'Set up later',
    ]);
    expect(container.querySelector('.first-run-what')?.textContent).toBe(
      'Use Hosted to connect to models, your own providers, or both.',
    );
    expect(
      native.calls.filter(
        ([command, args]) => command === 'backend' && args?.method === 'provider_offer',
      ),
    ).toEqual([['backend', { method: 'provider_offer', params: { preset: 'hosted' } }]]);

    // A daemon that cannot say, as one without `provider_offer`, shows none either.
    act(() => root.unmount());
    root = createRoot(container);
    resetLaunchOffersForTest();
    native.offer = () => Promise.reject(new Error('Unknown backend operation: provider_offer'));
    await render();
    expect(offered()).toBeUndefined();

    // On at the service: its card, as an offer of the preset's own shows.
    act(() => root.unmount());
    root = createRoot(container);
    resetLaunchOffersForTest();
    native.offer = () => Promise.resolve({ shown: true });
    await render();
    expect(offered()).toBe('Free tokens');
    expect(container.querySelector('.first-run-what')?.textContent).toBe(
      'Use Hosted to connect to open models, your own providers, or both.',
    );
  });

  it.each([
    { models: ['a/x', 'b/y'], title: 'Free One', subline: '+ Two', free: ['Free One', 'Free Two'] },
    { models: ['a/x', 'c/other'], title: 'Free One', free: ['Free One'] },
    { models: ['b/y'], title: 'Free access', free: ['Free Two'] },
    { models: undefined, title: 'Free access', free: [] },
  ])(
    'lists only the models in the live offer, a line each: $models',
    async ({ models, title, subline, free }) => {
      const offer = {
        badge: 'Launch offer',
        title: 'Free access',
        text: 'Sign up.',
        url: 'https://auth.example/offer',
        modelNames: [
          { id: 'a/x', name: 'One' },
          { id: 'b/y', name: 'Two' },
        ],
      };
      props.presets = [keyed, { ...hosted, offer }];
      native.offer = async () => ({ shown: true, models });
      await render();
      const card = container.querySelector('.first-run-start .setup-offer')!;
      // The service decides which are free; the preset only names them.
      expect(
        [...card.querySelectorAll('.setup-offer-free li')].map((each) => each.textContent),
      ).toEqual(free);
      // They stand where the headline would; with none to list, the headline does.
      expect(card.querySelector('.setup-offer-title')?.textContent).toBe(
        free.length ? undefined : title,
      );
      expect(card.getAttribute('aria-label')).toBe(subline ? `${title} ${subline}` : title);
      expect(card.querySelector('.setup-offer-text')?.textContent).toBe('Sign up.');
      // The slide's picture keeps its display type.
      expect(container.querySelector('.how-promo-headline')?.textContent).toBe(title);
      expect(container.querySelector('.how-promo-subline')?.textContent).toBe(subline);
    },
  );

  it('lists the free models of an offer that is the preset’s own, and no other', async () => {
    const offer = {
      badge: 'Launch offer',
      title: 'Free tokens',
      text: 'Sign up.',
      models: [{ name: 'Open', free: true }, { name: 'Paid' }],
    };
    props.presets = [keyed, { ...hosted, offer }];
    await render();
    const card = container.querySelector('.first-run-start .setup-offer')!;
    expect(
      [...card.querySelectorAll('.setup-offer-free li')].map((each) => each.textContent),
    ).toEqual(['Free Open']);
    expect(card.getAttribute('aria-label')).toBe('Free tokens');
  });

  it('keeps the sign-in in its own card, without the offer, while the offer is off', async () => {
    const offer = {
      badge: 'Launch offer',
      title: 'Free tokens',
      text: 'Sign in with a Hosted account and use its models at no cost.',
      cta: 'Continue with Hosted',
      url: 'https://auth.example/offer',
      ground: ['#0a1433', '#183584'],
      models: [{ name: 'Open', free: true }],
      off: { title: 'Open models, on Hosted', text: 'Sign in to use the models Hosted serves.' },
    };
    const card = () => container.querySelector('.first-run-start .setup-offer');
    const plain = () => {
      expect(card()?.getAttribute('aria-label')).toBe('Open models, on Hosted');
      expect(card()?.querySelector('.setup-offer-text')?.textContent).toBe(offer.off.text);
      expect(card()?.hasAttribute('data-branded')).toBe(true);
      expect(card()?.querySelector('.setup-offer-badge')).toBeNull();
      expect(card()?.textContent).not.toContain('Free');
      expect([...card()!.querySelectorAll('button')].map((each) => each.textContent)).toEqual([
        'Continue with Hosted',
      ]);
      // Its sign-in is in the card, not under it as well.
      expect(buttons().map(label)).toEqual([
        'Continue with Hosted',
        'More providers',
        'Continue',
        'Set up later',
      ]);
    };
    // While the service has not said: the card without the offer.
    let answer!: (said: unknown) => void;
    native.offer = () => new Promise((resolve) => (answer = resolve));
    props.presets = [keyed, { ...hosted, offer }];
    await render();
    plain();
    // Off: still without it.
    await act(async () => answer({ shown: false }));
    await settle();
    plain();

    // On: the offer, in the same card.
    act(() => root.unmount());
    root = createRoot(container);
    resetLaunchOffersForTest();
    native.offer = () => Promise.resolve({ shown: true });
    await render();
    expect(card()?.getAttribute('aria-label')).toBe('Free tokens');
    expect(card()?.querySelector('.setup-offer-badge')?.textContent).toBe('Launch offer');
    expect(card()?.querySelector('ul')).toBeNull();
  });

  it('promotes what signing up gives in a card of its own, the sign-in in it', async () => {
    await render();
    expect(container.querySelector('.setup-offer')).toBeNull();
    const offer = {
      badge: 'Launch offer',
      title: 'Free tokens',
      text: 'Sign in with a Hosted account and use its models at no cost.',
    };
    props.presets = [keyed, { ...hosted, offer }];
    await render();
    const card = container.querySelector('.setup-offer')!;
    expect(card.getAttribute('aria-label')).toBe(offer.title);
    expect(card.querySelector('.setup-offer-badge')?.textContent).toBe(offer.badge);
    expect(card.querySelector('.setup-offer-title')?.textContent).toBe(offer.title);
    expect(card.querySelector('.setup-offer-text')?.textContent).toBe(offer.text);
    expect(container.querySelector('.first-run-what')?.textContent).toBe(
      'Use Hosted to connect to models, your own providers, or both.',
    );
    expect([...card.querySelectorAll('button')].map((each) => each.textContent)).toEqual([
      'Sign in to Hosted',
    ]);
    expect(card.querySelector('button')!.className).toBe('primary');
    // One's own providers come under it, as much a part of the step, then going on.
    expect(card.nextElementSibling?.className).toBe('setup-providers');
    expect(added()).toEqual(['Keyed']);
    expect([...container.querySelectorAll('.row button')].map((each) => each.textContent)).toEqual([
      'Continue',
      'Set up later',
    ]);
    // Its own call to action, where it gives one, and what it connects to.
    props.presets = [
      keyed,
      { ...hosted, offer: { ...offer, cta: 'Sign up / Sign in', serves: 'open models' } },
    ];
    await render();
    expect(container.querySelector('.first-run-what')?.textContent).toBe(
      'Use Hosted to connect to open models, your own providers, or both.',
    );
    expect(
      [...container.querySelectorAll('.setup-offer button')].map((each) => each.textContent),
    ).toEqual(['Sign up / Sign in']);
    props.presets = [keyed, { ...hosted, offer }];
    await render();
    await click('Sign in to Hosted');
    expect(props.setUp).toHaveBeenCalled();
  });

  it('promotes no offer from a daemon too old to ask its service, whose presets name none to ask', async () => {
    // An older daemon's preset: its offer as it was before `url` and `off`.
    const offer = {
      badge: 'Launch offer',
      title: 'Free tokens',
      text: 'Sign in with a Hosted account and use its models at no cost.',
    };
    capabilities = [];
    try {
      props.presets = [keyed, { ...hosted, offer }];
      await render();
      expect(container.querySelector('.setup-offer-badge')).toBeNull();
      expect(container.textContent).not.toContain(offer.text);
      expect(
        native.calls.filter(
          ([command, args]) => command === 'backend' && args?.method === 'provider_offer',
        ),
      ).toEqual([]);
    } finally {
      capabilities = ['provider_offer'];
    }
  });

  it('offers Back from the provider check but not the initial choice', async () => {
    await render();
    expect(wayBack).toBeUndefined();
    await click('More providers');
    // Looking at what there is chooses nothing.
    expect(heading()).toBe('Connect a provider');
    // A provider added there is listed, and the step waits: another can be added.
    let answer: (value: { provider: string }) => void = () => {};
    native.connect = () => new Promise((resolve) => (answer = resolve));
    props.config = { ...props.config, providers: [...props.config.providers, another] };
    await render();
    expect(heading()).toBe('Connect a provider');
    expect(added()).toEqual(['Keyed', 'Keyed 2']);
    // Going on checks them, and Back from the check is back to the choice.
    await click('Continue');
    expect(heading()).toBe('Getting you online…');
    // The check runs on its own: there is nothing to press while it does.
    expect(buttons()).toEqual([]);
    await goBack();
    expect(heading()).toBe('Connect a provider');
    expect(wayBack).toBeUndefined();
    answer({ provider: 'keyed' });
  });

  it('opens ChatGPT on the choice between its ways to connect, and on the one way where there is one', async () => {
    const way = (id: string, name: string, order: number): ProviderPreset => ({
      ...keyed,
      id,
      name,
      order,
      providers: [{ ...keyed.providers[0], id, name, baseUrl: `https://${id}.example/v1` }],
    });
    const chatgpt = way('chatgpt', 'ChatGPT', 10);
    const openai = way('openai', 'OpenAI', 20);
    props.config = { ...props.config, providers: [] };
    props.presets = [hosted, openai, chatgpt];
    await render();
    // One button for both: its account to sign in to and its key to bring.
    expect(tiles().map(label)).toEqual(['ChatGPT', 'More providers']);
    await click('ChatGPT');
    expect(props.addProvider).toHaveBeenLastCalledWith({
      first: { name: 'ChatGPT', about: expect.any(String), ways: [chatgpt, openai] },
    });
    // A host that offers one of them opens on it, under the button's name still.
    props.presets = [hosted, openai];
    await render();
    await click('ChatGPT');
    expect(props.addProvider).toHaveBeenLastCalledWith({
      first: { name: 'ChatGPT', about: expect.any(String), ways: [openai] },
    });
    // Either way added, the button stands connected, under its own name: the other way is in
    // the list More providers opens.
    props.presets = [hosted, openai, chatgpt];
    props.config = { ...props.config, providers: [{ ...openai.providers[0], preset: 'openai' }] };
    await render();
    expect(added()).toEqual(['ChatGPT']);
    expect(tiles().map(label)).toEqual(['More providers']);
  });

  it('gives ChatGPT, Claude and Gemini a button each where the host offers them, and the rest to More providers', async () => {
    const logo = (id: string, name: string, order: number): ProviderPreset => ({
      ...keyed,
      id,
      name,
      order,
      icon: `M${order} 0h1v1h-1Z`,
      providers: [{ ...keyed.providers[0], id, name, baseUrl: `https://${id}.example/v1` }],
    });
    const anthropic = logo('anthropic', 'Anthropic', 30);
    props.config = { ...props.config, providers: [] };
    // In whatever order the host lists them, and with others it lists besides.
    props.presets = [hosted, logo('google', 'Google', 40), keyed, anthropic];
    await render();
    const marks = (within: Element) =>
      [...within.querySelectorAll('.provider-icon path')].map((path) => path.getAttribute('d'));
    // No button for ChatGPT, whose presets this host does not offer, nor for any other: each
    // under what its models are known as, in the step's own order.
    expect(tiles().map(label)).toEqual(['Claude', 'Gemini', 'More providers']);
    // Claude under its own mark, not its company's; Gemini under its provider's logo; and
    // the rest under a plus.
    const [claude, gemini] = tiles().slice(0, 2).map(marks);
    expect(claude).toHaveLength(1);
    expect(claude[0]).not.toBe('M30 0h1v1h-1Z');
    expect(gemini).toEqual(['M40 0h1v1h-1Z']);
    expect(tiles().at(-1)!.querySelector('.setup-tile-plus')).not.toBeNull();
    // A button opens Add provider on its provider, under the button's name and mark; More
    // providers, on the whole list.
    await click('Claude');
    expect(props.addProvider).toHaveBeenLastCalledWith({
      first: { name: 'Claude', icon: claude[0], ways: [anthropic] },
    });
    await click('More providers');
    expect(props.addProvider).toHaveBeenLastCalledWith({});
    // One added stands connected where its button was, under the button's name.
    props.config = {
      ...props.config,
      providers: [{ ...anthropic.providers[0], preset: 'anthropic' }],
    };
    await render();
    expect(heading()).toBe('Connect a provider');
    expect(added()).toEqual(['Claude']);
    expect(tiles().map(label)).toEqual(['Gemini', 'More providers']);
  });

  it('offers a running server and an environment key without adding either automatically', async () => {
    const local: ProviderPreset = {
      ...keyed,
      id: 'local',
      name: 'Local',
      connect: 'local',
      providers: [
        { id: 'local', api: 'chat', baseUrl: 'http://localhost:9999/v1', credential: 'none' },
      ],
    };
    const env = { ...keyed, keyInEnvironment: true };
    props.config = { ...props.config, providers: [] };
    props.presets = [hosted, env, local];
    capabilities.push('check_provider');
    try {
      await render();
      const found = container.querySelectorAll<HTMLButtonElement>('.setup-found button');
      expect(found).toHaveLength(2);
      expect(props.addProvider).not.toHaveBeenCalled();
      expect(
        commands('backend').filter(([, args]) => args?.method === 'check_provider'),
      ).toHaveLength(1);
      await act(async () => found[0].click());
      expect(props.addProvider).toHaveBeenLastCalledWith({
        first: { kind: 'local', preset: local, models: 1 },
      });
      await act(async () => found[1].click());
      expect(props.addProvider).toHaveBeenLastCalledWith({
        first: { kind: 'env', preset: env, env: 'KEYED_API_KEY' },
      });
    } finally {
      capabilities.pop();
    }
  });

  it('lists no first-run sign-in among your own providers, and does not go on with one alone', async () => {
    // A sign-in begun and left: its providers are there, its account is not.
    props.config = {
      ...props.config,
      providers: hosted.providers.map((provider) => ({ ...provider, preset: 'hosted' })),
    };
    await render();
    expect(heading()).toBe('Connect a provider');
    expect(added()).toEqual([]);
    // Its way in is still the sign-in above; with nothing that answers, the step can be put off.
    expect(buttons().map(label)).toEqual(['Sign in to Hosted', 'Add a provider', 'Set up later']);
  });

  it('offers only your own providers while no first-run preset is known', async () => {
    props.presets = undefined;
    props.config = { ...props.config, providers: [] };
    await render();
    expect(container.querySelector('.first-run-what')?.textContent).toBe(
      'Connect to models with your own providers.',
    );
    expect(buttons().map(label)).toEqual(['Add a provider', 'Set up later']);
  });

  it('opens Add provider for your own providers, lists what is added, and goes on only when asked', async () => {
    await render();
    const offered = buttons().map(label);
    await click('More providers');
    expect(props.addProvider).toHaveBeenCalledTimes(1);
    expect(props.providers).not.toHaveBeenCalled();
    expect(props.setUp).not.toHaveBeenCalled();
    // Opened and closed again with nothing added: the choice stands, and nothing has failed.
    expect(heading()).toBe('Connect a provider');
    expect(buttons().map(label)).toEqual(offered);
    native.connect = async () => ({ provider: 'keyed' });
    props.config = { ...props.config, providers: [...props.config.providers, another] };
    await render();
    // It answers, and the step still waits: a second, a third can be added first.
    expect(heading()).toBe('Connect a provider');
    expect(added()).toEqual(['Keyed', 'Keyed 2']);
    await click('More providers');
    expect(props.addProvider).toHaveBeenCalledTimes(2);
    props.config = {
      ...props.config,
      providers: [...props.config.providers, { ...another, id: 'keyed-3', name: 'Keyed 3' }],
    };
    await render();
    expect(heading()).toBe('Connect a provider');
    expect(added()).toEqual(['Keyed', 'Keyed 2', 'Keyed 3']);
    await click('Continue');
    expect(heading()).toBe('Choose a theme');
    await click('Continue');
    expect(heading()).toBe('You’re ready');
    expect(props.dismiss).not.toHaveBeenCalled();
    await click('Continue');
    expect(props.startFirstThread).toHaveBeenCalledExactlyOnceWith();
    expect(props.dismiss).toHaveBeenCalledTimes(1);
  });

  const sharing: SharingOffer = {
    account: 'hosted',
    name: 'Hosted',
    signIn: 4,
    subject: 'subject',
    epoch: 'fresh',
    offered: true,
    enabled: false,
    asked: false,
    version: 3,
    revision: 0,
    title: 'Share your conversations',
    disclosure: 'The full disclosure.',
    policyUrl: 'https://policy.example/sharing',
  };
  const checkbox = () => container.querySelector<HTMLInputElement>('.sharing-switch input')!;
  async function signIn() {
    await render();
    await click('Sign in to Hosted');
    const probe = vi.fn(async () => ({ provider: 'hosted' }));
    native.connect = probe;
    Object.assign(native.status, { signedIn: true, ready: true, pending: false });
    await act(async () => native.handlers.get('river-pilot-sign-in')?.());
    await settle();
    return probe;
  }

  it('shows the provider summary and lets people read the full notice without opting in', async () => {
    native.sharing = async () => [
      { ...sharing, disclosure: 'Short summary.\n\nDetails.\n\nRetention.' },
    ];
    await signIn();
    expect(container.querySelector('.sharing-switch .first-run-what')?.textContent).toBe(
      'Short summary.',
    );
    const details = container.querySelector<HTMLDetailsElement>('.sharing-switch details')!;
    expect(details.open).toBe(false);
    await act(async () => details.querySelector('summary')!.click());
    expect(details.open).toBe(true);
    expect(details.textContent).toContain('Details.\n\nRetention.');
    expect(details.querySelector('a')?.href).toBe(sharing.policyUrl);
    expect(checkbox().checked).toBe(false);
    expect(native.save).not.toHaveBeenCalled();
  });

  it('waits for the signed-in account and a confirmed choice before checking inference', async () => {
    let read!: (offers: SharingOffer[]) => void;
    // Asked more than once, as the step the sign-in comes back to asks too: one answer for all.
    const offers = new Promise<SharingOffer[]>((resolve) => (read = resolve));
    native.sharing = () => offers;
    const probe = await signIn();
    expect(probe).not.toHaveBeenCalled();
    expect(heading()).not.toBe('You’re ready');
    await act(async () => read([sharing]));
    expect(heading()).toBe(`Help improve ${sharing.name}`);
    expect(checkbox().checked).toBe(false);
    expect(container.textContent).toContain(sharing.title);
    expect(container.textContent).toContain(sharing.disclosure);
    expect(container.querySelector('a')?.href).toBe(sharing.policyUrl);
    expect(native.save).not.toHaveBeenCalled();
    let saved!: (answer: unknown) => void;
    native.save.mockReturnValue(new Promise((resolve) => (saved = resolve)));
    await act(async () => checkbox().click());
    expect(checkbox().disabled).toBe(true);
    expect(button('Set up later').disabled).toBe(true);
    expect(probe).not.toHaveBeenCalled();
    expect(
      commands('backend').filter(([, args]) => args?.method === 'provider_sharing_set'),
    ).toEqual([
      [
        'backend',
        {
          method: 'provider_sharing_set',
          params: {
            account: 'hosted',
            enabled: true,
            signIn: 4,
            version: 3,
            epoch: 'fresh',
            subject: 'subject',
          },
        },
      ],
    ]);
    await act(async () =>
      saved({ offer: { ...sharing, enabled: true, revision: 1 }, changed: false }),
    );
    expect(probe).toHaveBeenCalledTimes(1);
    // Signed in and answered, the step is the choice again: more to connect, and a way on.
    expect(heading()).toBe('Connect a provider');
    expect(container.querySelector('.setup-signed-in')?.textContent).toContain('Signed in');
    await click('Continue');
    expect(heading()).toBe('Choose a theme');
    await click('Continue');
    expect(heading()).toBe('You’re ready');
    await click('Continue');
    expect(props.startFirstThread).toHaveBeenCalledTimes(1);
    expect(props.dismiss).toHaveBeenCalledTimes(1);
  });

  it.each([
    { alongside: 'no other provider', others: [] },
    { alongside: 'another working provider', others: keyed.providers },
    {
      alongside: 'another account that requires sharing',
      others: [{ ...hosted.providers[0], id: 'other', credential: 'session:other' }],
    },
  ])('asks for the default account on reopen alongside $alongside', async ({ others }) => {
    props.config = {
      ...props.config,
      defaultModel: 'hosted/model',
      providers: [...others, ...hosted.providers],
    };
    native.sharing = async () => [{ ...sharing, account: 'other', title: 'Other offer' }, sharing];
    const probe = vi.fn(async () => ({ provider: 'hosted' }));
    native.connect = probe;
    await render();
    expect(checkbox().checked).toBe(false);
    expect(container.textContent).toContain(sharing.title);
    expect(probe).not.toHaveBeenCalled();
    expect(props.startFirstThread).not.toHaveBeenCalled();
  });

  it('shows the offer for a session added alongside a keyed provider', async () => {
    await render();
    await click('More providers');
    props.config = { ...props.config, providers: [...keyed.providers, ...hosted.providers] };
    native.sharing = async () => [sharing];
    const probe = vi.fn(async () => ({ provider: 'keyed' }));
    native.connect = probe;
    await render();
    expect(checkbox().checked).toBe(false);
    expect(probe).not.toHaveBeenCalled();
  });

  it('lets the user leave sharing off without sending anything', async () => {
    native.sharing = async () => [{ ...sharing, required: true }];
    const probe = await signIn();
    expect(container.textContent).toContain('Settings → Privacy');
    await click('Set up later');
    expect(heading()).toBe('Choose a theme');
    expect(props.dismiss).not.toHaveBeenCalled();
    await click('Continue');
    expect(native.save).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    expect(props.startFirstThread).not.toHaveBeenCalled();
    expect(props.dismiss).toHaveBeenCalledTimes(1);
  });

  // A host from before `required` leaves it out, which reads as sharing that is required.
  it.each([false, undefined])(
    'asks nothing of an account whose plan offers no sharing, though it says so (required: %s)',
    async (required) => {
      const notice = 'Example doesn’t record your conversations on this plan.';
      native.sharing = async () => [
        { ...sharing, offered: false, enabled: false, required, title: '', disclosure: '', notice },
      ];
      const probe = await signIn();
      expect(container.querySelector('.sharing-switch, input[type="checkbox"]')).toBeNull();
      expect(container.textContent).not.toContain('Help improve');
      expect(container.textContent).not.toContain(notice);
      // Nothing holds setup: the connection is checked, and it goes on.
      expect(probe).toHaveBeenCalledTimes(1);
      expect(heading()).toBe('Connect a provider');
      await click('Continue');
      expect(heading()).toBe('Choose a theme');
      expect(native.save).not.toHaveBeenCalled();
    },
  );

  it('keeps the choice open after a failed save and checks only after a retry', async () => {
    native.sharing = async () => [sharing];
    native.save
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ offer: { ...sharing, enabled: true }, changed: false });
    const probe = await signIn();
    await act(async () => checkbox().click());
    expect(checkbox().checked).toBe(false);
    expect(probe).not.toHaveBeenCalled();
    await act(async () => checkbox().click());
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it.each([{ enabled: true }, { required: false }])('does not ask again for %o', async (state) => {
    native.sharing = async () => [{ ...sharing, ...state }];
    const probe = await signIn();
    expect(probe).toHaveBeenCalledTimes(1);
    // Nothing to ask: straight back on the choice, signed in.
    expect(heading()).toBe('Connect a provider');
    await click('Continue');
    expect(heading()).toBe('Choose a theme');
    await click('Continue');
    expect(heading()).toBe('You’re ready');
    expect(native.save).not.toHaveBeenCalled();
  });

  it('allows a first thread after a failed check without claiming the connection works', async () => {
    native.connect = () =>
      Promise.reject(new Error('No provider is ready. hosted: not_live (after 4 attempts)'));
    await render();
    await click('Sign in to Hosted');
    Object.assign(native.status, { signedIn: true, ready: true, pending: false });
    await act(async () => native.handlers.get('river-pilot-sign-in')?.());
    await settle();
    // Signed in is something to go on with, though nothing answers yet.
    expect(heading()).toBe('Connect a provider');
    await click('Continue');
    expect(heading()).toBe('Choose a theme');
    await click('Continue');
    expect(heading()).toBe('Start a thread');
    // Why the check failed is not shown: a thread says itself what is wrong.
    expect(container.querySelector('details, pre, .setup-said')).toBeNull();
    expect(container.textContent).not.toContain('not_live');
    expect(container.textContent).not.toContain('couldn’t connect');
    expect(buttons().map(label)).toEqual(['Continue']);
    // A provider added that does not answer goes on as well.
    await act(async () => root.unmount());
    root = createRoot(container);
    props.config = { ...props.config, providers: [...props.config.providers, another] };
    await render();
    await click('More providers');
    props.config = {
      ...props.config,
      providers: [...props.config.providers, { ...another, id: 'keyed-3' }],
    };
    await render();
    await click('Continue');
    expect(heading()).toBe('Choose a theme');
    await click('Continue');
    expect(heading()).toBe('Start a thread');
  });

  it('sets a first-run sign-in up, opens the browser once, and comes back to the choice signed in', async () => {
    await render();
    await click('Sign in to Hosted');
    expect(props.setUp).toHaveBeenCalledTimes(1);
    expect(props.setUp.mock.calls[0][0]).toEqual({
      signIns: { hosted: hosted.oauth },
      providers: [...hosted.providers, ...keyed.providers],
    });
    expect(commands('sign_in_begin')).toEqual([['sign_in_begin', { account: 'hosted' }]]);
    expect(heading()).toBe('Check your browser.');
    expect(buttons().map(label)).toEqual(['Cancel']);
    // The browser answers; the account is ready and a provider now answers.
    Object.assign(native.status, { signedIn: true, ready: true, pending: false });
    native.connect = async () => ({ provider: 'hosted' });
    await act(async () => native.handlers.get('river-pilot-sign-in')?.());
    await settle();
    expect(commands('sign_in_begin')).toHaveLength(1);
    // Signing in is not the end of the step: it is the choice again, the account signed in
    // where its button was, and one's own providers more to connect beside it.
    expect(heading()).toBe('Connect a provider');
    expect(container.querySelector('.setup-signed-in')?.textContent).toContain('Signed in');
    expect(buttons().map(label)).not.toContain('Sign in to Hosted');
    expect(container.querySelector('.setup-providers [role="separator"]')?.textContent).toBe(
      'More',
    );
    await click('More providers');
    expect(props.addProvider).toHaveBeenLastCalledWith({});
    await click('Continue');
    expect(heading()).toBe('Choose a theme');
    await click('Continue');
    expect(heading()).toBe('You’re ready');
    await click('Continue');
    expect(props.startFirstThread).toHaveBeenCalledExactlyOnceWith();
    expect(props.dismiss).toHaveBeenCalledTimes(1);
  });

  it('uses the remaining River Pilot account after the original was removed', async () => {
    props.presets = [
      {
        ...hosted,
        billing: { accountUrl: 'https://hosted.example/account', product: 'river_pilot' },
      },
    ];
    props.config = {
      ...props.config,
      providers: [{ ...hosted.providers[0], preset: hosted.id, credential: 'session:hosted-alt' }],
      signIns: { 'hosted-alt': hosted.oauth! },
    };
    await render();
    await click('Sign in to Hosted');
    expect(props.setUp).not.toHaveBeenCalled();
    expect(commands('sign_in_begin')).toEqual([['sign_in_begin', { account: 'hosted-alt' }]]);
  });

  it('keeps a failed sign-in on its own step, with a retry and a way back', async () => {
    await render();
    await click('Sign in to Hosted');
    Object.assign(native.status, { pending: false, error: 'The sign-in was refused.' });
    await act(async () => native.handlers.get('river-pilot-sign-in')?.());
    await settle();
    expect(heading()).toBe('Let’s try again.');
    expect(container.querySelector('.setup-said')?.textContent).toBe('The sign-in was refused.');
    expect(container.querySelector('details, pre')).toBeNull();
    expect(buttons().map(label)).toEqual(['Sign in to Hosted']);
    await goBack();
    expect(heading()).toBe('Connect a provider');
  });

  it('rejoins a sign-in already under way without starting another when it fails', async () => {
    native.status.pending = true;
    await render();
    await click('Sign in to Hosted');
    expect(heading()).toBe('Check your browser.');
    Object.assign(native.status, { pending: false, error: 'The sign-in was canceled.' });
    await act(async () => native.handlers.get('river-pilot-sign-in')?.());
    await settle();
    expect(commands('sign_in_begin')).toEqual([]);
    expect(heading()).toBe('Let’s try again.');
    await click('Sign in to Hosted');
    expect(commands('sign_in_begin')).toHaveLength(1);
  });

  it('goes back to the choice when a pending sign-in is canceled', async () => {
    await render();
    await click('Sign in to Hosted');
    await click('Cancel');
    expect(commands('sign_in_cancel')).toHaveLength(1);
    expect(heading()).toBe('Connect a provider');
  });

  it('stays on a pending sign-in, and says why, when canceling it fails', async () => {
    native.cancelFails = true;
    await render();
    await click('Sign in to Hosted');
    await click('Cancel');
    expect(commands('sign_in_cancel')).toHaveLength(1);
    expect(heading()).toBe('Check your browser.');
    expect(container.querySelector('.setup-said')?.textContent).toBe(
      'Error: The sign-in could not be canceled.',
    );
    expect(buttons().map(label)).toEqual(['Cancel']);
  });

  it('is busy while a sign-in is pending, even after the connection check failed', async () => {
    await render();
    expect(panel()?.getAttribute('aria-busy')).toBe('false');
    await click('Sign in to Hosted');
    // The background check has already failed; the browser step is still
    // under way.
    expect(heading()).toBe('Check your browser.');
    expect(panel()?.getAttribute('aria-busy')).toBe('true');
    Object.assign(native.status, { pending: false, error: 'The sign-in was refused.' });
    await act(async () => native.handlers.get('river-pilot-sign-in')?.());
    await settle();
    expect(heading()).toBe('Let’s try again.');
    expect(panel()?.getAttribute('aria-busy')).toBe('false');
  });

  it('saves only providers that are set up when a first-run sign-in is chosen', async () => {
    // A fresh install whose environment sets no key: the host lists none,
    // and signing in saves the sign-in's providers alone.
    props.config = { ...defaultConfig, providers: [], signIns: {} };
    await render();
    await click('Sign in to Hosted');
    expect(props.setUp.mock.calls[0][0]).toEqual({
      signIns: { hosted: hosted.oauth },
      providers: hosted.providers,
    });
    expect(firstRunPatch(hosted, props.config)).toEqual({
      signIns: { hosted: hosted.oauth },
      providers: hosted.providers,
    });
  });

  it('looks at the providers on a fresh install without leaving the choice, and can put it off', async () => {
    props.config = { ...defaultConfig, providers: [], signIns: {} };
    native.connect = () =>
      Promise.reject(new Error('No provider is ready. default: No model provider is configured'));
    await render();
    await click('Add a provider');
    expect(props.addProvider).toHaveBeenCalledTimes(1);
    expect(props.providers).not.toHaveBeenCalled();
    expect(props.setUp).not.toHaveBeenCalled();
    // Nothing added: nothing has failed, and nothing of the check's own is shown.
    expect(heading()).toBe('Connect a provider');
    expect(container.querySelector('details, pre')).toBeNull();
    expect(container.textContent).not.toContain('No model provider');
    // Setup still ends when asked, to add a provider later.
    await click('Set up later');
    expect(heading()).toBe('Choose a theme');
    expect(props.dismiss).not.toHaveBeenCalled();
    await click('Continue');
    expect(props.dismiss).toHaveBeenCalledTimes(1);
  });

  it('adds nothing a first-run sign-in already has', () => {
    const config = {
      ...defaultConfig,
      providers: [...hosted.providers, ...keyed.providers],
      signIns: { hosted: hosted.oauth! },
    };
    expect(firstRunPatch(hosted, config)).toEqual({});
    expect(firstRunPatch(hosted, { ...config, signIns: {} })).toEqual({
      signIns: { hosted: hosted.oauth },
    });
  });

  it('bounds a stalled request and permits a subsequent successful check', async () => {
    vi.useFakeTimers();
    const pending = checkConnection(() => new Promise(() => {}), 100);
    const failed = expect(pending).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(100);
    await failed;
    await expect(checkConnection(async () => ({ provider: 'fixture' }))).resolves.toEqual({
      provider: 'fixture',
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves provider failures for diagnostics and clears the deadline', async () => {
    vi.useFakeTimers();
    const failure = new Error('Provider refused inference');
    await expect(checkConnection(() => Promise.reject(failure))).rejects.toBe(failure);
    expect(vi.getTimerCount()).toBe(0);
  });
});
