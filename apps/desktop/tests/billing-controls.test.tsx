// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { listen } from '@tauri-apps/api/event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backend } from '../src/api';
import { parseDollars } from '../src/BillingControls';
import { openWebUrl } from '../src/openLink';
import { ProviderBillingCard } from '../src/ProviderBillingCard';
import {
  refreshProviderBilling,
  resetProviderBillingForTests,
  useAccountBilling,
} from '../src/providerBilling';
import type {
  BillingAutoReload,
  BillingRefundSummary,
  BillingSpendLimit,
  ProviderBillingSnapshot,
} from '../src/types';

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock('../src/api', () => ({ backend: vi.fn() }));
vi.mock('../src/openLink', async (original) => ({
  ...(await original<typeof import('../src/openLink')>()),
  openWebUrl: vi.fn(async () => {}),
}));

const usd = (dollars: number) => Math.round(dollars * 1_000_000);
const limit = (monthly: number | null, spent = 0): BillingSpendLimit => ({
  monthlyLimitMicroUsd: monthly === null ? null : usd(monthly),
  monthSpentMicroUsd: usd(spent),
  remainingMicroUsd: monthly === null ? null : usd(monthly - spent),
  resetsAtMs: Date.UTC(2032, 5, 1),
});
const reload = (change: Partial<BillingAutoReload> = {}): BillingAutoReload => ({
  eligible: true,
  enabled: false,
  revision: 41,
  thresholdMicroUsd: null,
  reloadAmountMicroUsd: null,
  card: { brand: 'visa', last4: '4242', expMonth: 8, expYear: 2032 },
  pausedReason: null,
  consecutiveFailures: 0,
  nextAttemptAtMs: null,
  inFlightReload: false,
  limits: { minThresholdMicroUsd: usd(1), minReloadMicroUsd: usd(10), maxReloadMicroUsd: usd(500) },
  ...change,
});
const reloadOn = (change: Partial<BillingAutoReload> = {}) =>
  reload({
    enabled: true,
    thresholdMicroUsd: usd(10),
    reloadAmountMicroUsd: usd(25),
    ...change,
  });
const refund = (change: Partial<BillingRefundSummary> = {}): BillingRefundSummary => ({
  enabled: true,
  eligible: true,
  refundableMicroUsd: usd(15),
  minRefundMicroUsd: usd(1),
  openRequest: null,
  latestResult: null,
  ...change,
});
const account = (change: Partial<ProviderBillingSnapshot> = {}): ProviderBillingSnapshot => ({
  account: 'hosted',
  name: 'Hosted',
  signIn: 7,
  checkoutEnabled: true,
  paygEligible: true,
  minTopupUsd: 10,
  plan: {
    planId: 'free',
    displayName: 'Starter',
    priceKind: 'free',
    includedCreditsMicroUsd: 0,
    allowPaygOverage: true,
    checkoutEnabled: false,
  },
  subscription: null,
  credits: {
    balanceMicroUsd: usd(20),
    purchasedBalanceMicroUsd: usd(15),
    hasPurchasedCredits: true,
    overagePaused: false,
  },
  availablePlans: [],
  canCheckoutSubscription: true,
  canCheckoutTopup: true,
  canOpenPortal: true,
  hasBillingHistory: true,
  billingControlsEnabled: true,
  supportUrl: 'https://example.com/support',
  spendLimit: limit(100, 25),
  autoReload: reload(),
  refundSummary: refund(),
  ...change,
});
const neverBought = {
  balanceMicroUsd: usd(5),
  purchasedBalanceMicroUsd: 0,
  hasPurchasedCredits: false,
  overagePaused: false,
};
const BLOCKED = { enforced: true, allowed: false };
/** What a failed turning off says first. */
const STILL_ON = 'Couldn’t turn off automatic reload, so it’s still on.';
const MAYBE_ON = 'Automatic reload may still be on.';
const NOT_SOLD = 'Buying credits is only available in the United States for now.';

const READS = ['provider_billing', 'refresh_provider_billing'];

let host: HTMLDivElement;
let root: Root;
/** What the service says now, and the changes it was sent. */
let service: ProviderBillingSnapshot;
let refuse: string | null;
/** Whether what `refuse` says is no answer to a change of automatic reload, not a refusal. */
let noAnswer: boolean;
/** The revision the next changes are answered with, or none, as an older daemon answers. */
let answered: number | null;
/** Whether reading the account fails. */
let skipped: boolean;
/** Whether its models are rate limited: the host then reads it only when its owner asks. */
let backedOff: boolean;
/** Whether the host is one from before it could be asked. */
let older: boolean;
/** Whether the next read is cut off before it is answered. */
let cutOff: boolean;
/** What the next change, and each read made from now on, waits for before it is answered. */
const held: Record<'change' | 'read', Promise<void> | null> = { change: null, read: null };
const changes = () => vi.mocked(backend).mock.calls.filter(([method]) => !READS.includes(method));

function Card() {
  const billing = useAccountBilling('hosted');
  return billing ? <ProviderBillingCard billing={billing} /> : null;
}
async function show(change: Partial<ProviderBillingSnapshot> = {}) {
  service = account(change);
  await act(async () => root.render(<Card />));
}
const section = (label: string) => host.querySelector<HTMLElement>(`[aria-label="${label}"]`);
const button = (name: string) =>
  [...host.querySelectorAll('button')].find(
    (item) => (item.getAttribute('aria-label') ?? item.textContent) === name,
  );
const press = (name: string) =>
  act(async () => {
    expect(button(name)!.disabled, `${name} cannot be pressed`).toBe(false);
    button(name)!.click();
  });
const reloadSwitch = () =>
  section('Automatic reload')?.querySelector<HTMLInputElement>('.check input');
const field = (label: string) => {
  const id = [...host.querySelectorAll('label')].find((item) => item.textContent === label)!;
  return document.getElementById(id.htmlFor) as HTMLInputElement;
};
const type = (label: string, value: string) =>
  act(async () => {
    const input = field(label);
    const kind = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(kind.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
const alert = () => host.querySelector('.wallet-inline-error')?.textContent;
const reread = () => act(async () => refreshProviderBilling());
/** Starts reading the account, and does not wait for it. */
const reread0 = () => act(async () => void refreshProviderBilling());
const notices = () =>
  [...host.querySelectorAll('.billing-attention strong')].map((item) => item.textContent);
/** Holds what is made from now on, until the returned function lets just that go. */
function hold(kind: 'change' | 'read') {
  let release = () => {};
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  held[kind] = wait;
  return () =>
    act(async () => {
      if (held[kind] === wait) held[kind] = null;
      release();
    });
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  resetProviderBillingForTests();
  refuse = answered = null;
  skipped = backedOff = older = cutOff = noAnswer = false;
  held.change = held.read = null;
  vi.mocked(backend).mockReset();
  vi.mocked(openWebUrl).mockClear();
  vi.mocked(backend).mockImplementation(async (method) => {
    if (READS.includes(method)) {
      const asked = method === 'refresh_provider_billing';
      if (asked && older) throw new Error(`Unknown backend operation: ${method}`);
      const answer = service;
      const transient = skipped || (backedOff && !asked);
      const cut = cutOff;
      cutOff = false;
      await held.read;
      if (cut) throw new Error('connection closed');
      return transient
        ? { accounts: ['hosted'], billing: [], transient: { hosted: answer.signIn } }
        : { accounts: ['hosted'], billing: [answer] };
    }
    const revision = answered;
    await held.change;
    const turns = method === 'provider_billing_set_auto_reload';
    if (refuse && turns && !noAnswer) return { refused: refuse };
    if (refuse) throw new Error(refuse);
    return method === 'provider_billing_auto_reload_setup'
      ? { url: 'https://checkout.example.com/setup/1' }
      : { ...(revision !== null && { revision }) };
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  resetProviderBillingForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  ['25', usd(25)],
  [' 7.4 ', usd(7.4)],
  ['0.29', 290_000],
  ['7.401', null],
  ['-5', null],
  ['1e3', null],
  ['', null],
])('reads %j as whole cents', (text, amount) => expect(parseDollars(text)).toBe(amount));

describe('what is offered', () => {
  it('shows only the bought part of the balance in dollars', async () => {
    await show();
    expect(section('Prepaid credits')!.textContent).toContain('$15.00');
    expect(host.textContent).not.toContain('$20');
    expect(host.textContent).not.toContain('can’t be shown');
  });

  it('shows no amount to someone who never bought any, though their account is on hold', async () => {
    await show({ credits: { ...neverBought, overagePaused: true } });
    expect(section('Prepaid credits')!.textContent).toContain('Overage paused');
    expect(section('Prepaid credits')!.textContent).not.toContain('$');
  });

  const unknown = { balanceMicroUsd: usd(15), overagePaused: false };
  it.each<[string, Partial<ProviderBillingSnapshot>]>([
    ['they can buy more', { credits: unknown, hasBillingHistory: undefined }],
    [
      'they bought some before',
      {
        credits: { ...unknown, hasPurchasedCredits: true },
        paygEligible: false,
        hasBillingHistory: undefined,
      },
    ],
    ['they paid before', { credits: unknown, paygEligible: false }],
  ])('says so when how much was bought is not known, and %s', async (_, change) => {
    await show(change);
    const shown = section('Prepaid credits')!.textContent;
    expect(shown).toContain('Your prepaid balance can’t be shown right now.');
    expect(shown).not.toContain('$');
  });

  it.each([
    ['there is none', { balanceMicroUsd: 0 }],
    ['they never bought any', { balanceMicroUsd: usd(5), hasPurchasedCredits: false }],
  ])('says nothing of a balance it cannot tell when %s', async (_, credits) => {
    await show({ credits: { overagePaused: false, ...credits } });
    expect(section('Prepaid credits')!.textContent).not.toContain('can’t be shown');
  });

  it('links to support where billing is paused', async () => {
    await show({
      subscription: {
        id: 'sub_1',
        planId: 'pro',
        rail: 'stripe',
        status: 'paused',
        currentPeriodEndMs: null,
        graceUntilMs: null,
        cancelAtPeriodEnd: false,
        products: [],
        planDisplayName: 'Pro',
      },
      credits: { ...account().credits, overagePaused: true },
    });
    const warning = host.querySelector('.billing-warning')!;
    expect(warning.textContent).toBe(
      'Billing is paused on this account. Contact support to restore access.',
    );
    expect(warning.querySelector('a')!.getAttribute('href')).toBe('https://example.com/support');
  });

  it('keeps the balance of someone who cannot buy more', async () => {
    await show({ canCheckoutTopup: false });
    expect(section('Prepaid credits')!.textContent).toContain('$15.00');
    expect(button('Add credits…')).toBeUndefined();
  });

  it('keeps a limit that is set for someone who never bought any', async () => {
    await show({ credits: neverBought });
    expect(section('Monthly spend limit')!.textContent).toContain('$100/month');
  });

  it('offers only to add credits to someone who never bought any', async () => {
    await show({ credits: neverBought, hasBillingHistory: false, spendLimit: limit(null) });
    expect(button('Add credits…')!.disabled).toBe(false);
    expect(section('Prepaid credits')!.textContent).not.toContain('$');
    expect(section('Automatic reload')).toBeNull();
    expect(section('Monthly spend limit')).toBeNull();
    expect(button('Manage billing…')).toBeUndefined();
  });

  it('keeps every control for someone who bought credits and spent them all', async () => {
    await show({
      credits: { ...neverBought, balanceMicroUsd: 0, hasPurchasedCredits: true },
      refundSummary: refund({ eligible: false, refundableMicroUsd: 0 }),
    });
    expect(section('Prepaid credits')!.textContent).toContain('$0.00');
    expect(section('Automatic reload')).not.toBeNull();
    expect(section('Monthly spend limit')).not.toBeNull();
    expect(button('Manage billing…')).toBeDefined();
    expect(button('Request a refund')).toBeUndefined();
  });

  it.each([false, undefined, 'true'])(
    'has nothing to change while it is closed (%j)',
    async (open) => {
      await show({ billingControlsEnabled: open as boolean });
      expect(section('Prepaid credits')!.textContent).toContain('$15.00');
      expect(section('Monthly spend limit')).toBeNull();
    },
  );

  it('has nothing to change from a daemon or service without these', async () => {
    await show({
      credits: { balanceMicroUsd: usd(20), overagePaused: false },
      hasBillingHistory: undefined,
      spendLimit: undefined,
      autoReload: undefined,
      refundSummary: undefined,
    });
    expect(section('Automatic reload')).toBeNull();
    expect(section('Monthly spend limit')).toBeNull();
    expect(button('Add credits…')!.disabled).toBe(false);
    expect(button('Manage billing…')).toBeDefined();
  });

  it('always lets someone turn off automatic reload they are no longer offered', async () => {
    await show({ autoReload: reloadOn({ eligible: false }), credits: neverBought });
    expect(reloadSwitch()!.disabled).toBe(false);
    await act(async () => reloadSwitch()!.click());
    expect(changes()).toEqual([
      ['provider_billing_set_auto_reload', { account: 'hosted', signIn: 7, enabled: false }],
    ]);
  });
});

// What the daemon sends when it can read only that automatic reload is on.
it('keeps the off switch when nothing else about automatic reload can be read', async () => {
  await show({
    autoReload: reloadOn({
      eligible: false,
      thresholdMicroUsd: null,
      reloadAmountMicroUsd: null,
      card: null,
      limits: null,
    }),
  });
  expect(section('Automatic reload')!.textContent).not.toMatch(/\$|card/);
  expect(section('Automatic reload')!.querySelector('button')).toBeNull();
  expect([reloadSwitch()!.checked, reloadSwitch()!.disabled]).toEqual([true, false]);
  await act(async () => reloadSwitch()!.click());
  expect(changes()).toEqual([
    ['provider_billing_set_auto_reload', { account: 'hosted', signIn: 7, enabled: false }],
  ]);
});

describe('reading the account', () => {
  it('shows the switch while the account’s models are rate limited, and reads it on request', async () => {
    backedOff = true;
    await show({ autoReload: reloadOn() });
    expect(reloadSwitch()!.checked).toBe(true);
    service = account({ autoReload: reloadOn({ thresholdMicroUsd: usd(20) }) });
    await reread();
    expect(host.textContent).toContain('drops below $20');
    service = account({ autoReload: reloadOn({ enabled: false, inFlightReload: true }) });
    await act(async () => reloadSwitch()!.click());
    expect(host.textContent).toContain('A reload had already started');
  });

  it.each([
    ['river-pilot-resync', undefined],
    ['river-pilot-sign-in', { account: 'hosted', signIn: 8, ready: true }],
  ])('keeps the switch in reach after %s, while they are', async (event, payload) => {
    backedOff = true;
    await show({ autoReload: reloadOn() });
    service = account({ signIn: 8, autoReload: reloadOn() });
    const [, heard] = vi.mocked(listen).mock.calls.findLast(([name]) => name === event)!;
    await act(async () => heard({ event, id: 1, payload }));
    expect([reloadSwitch()!.checked, reloadSwitch()!.disabled]).toEqual([true, false]);
    await act(async () => reloadSwitch()!.click());
    expect(changes().at(-1)![1]).toEqual({ account: 'hosted', signIn: 8, enabled: false });
  });

  it('has the switch from the first timed read that can be answered', async () => {
    vi.useFakeTimers();
    backedOff = true;
    skipped = true;
    await show({ autoReload: reloadOn() });
    expect(section('Automatic reload')).toBeNull();
    skipped = false;
    await act(async () => vi.advanceTimersByTimeAsync(10 * 60_000));
    expect([reloadSwitch()!.checked, reloadSwitch()!.disabled]).toEqual([true, false]);
    // With nothing missing, a timed read leaves a rate-limited account alone.
    vi.mocked(backend).mockClear();
    await act(async () => vi.advanceTimersByTimeAsync(10 * 60_000));
    const reads = vi.mocked(backend).mock.calls.map(([method]) => method);
    expect(new Set(reads)).toEqual(new Set(['provider_billing']));
  });

  it('shows it on soon after a late try to turn it on is taken', async () => {
    vi.useFakeTimers();
    await show();
    await act(async () => reloadSwitch()!.click());
    noAnswer = true;
    refuse = 'Billing didn’t answer.';
    await press('Turn on');
    expect(reloadSwitch()!.checked).toBe(false);
    expect(notices()).toEqual(['Automatic reload may still turn on']);
    service = account({ autoReload: reloadOn({ revision: 42 }) });
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(reloadSwitch()!.checked).toBe(true);
    expect(host.querySelector('fieldset')).toBeNull();
  });

  it('reads it again after a change though the read under way is cut off', async () => {
    backedOff = true;
    await show({ autoReload: reloadOn() });
    cutOff = true;
    const read = hold('read');
    await reread0();
    service = account({ autoReload: reloadOn({ enabled: false, inFlightReload: true }) });
    await act(async () => reloadSwitch()!.click());
    await read();
    expect(host.textContent).toContain('A reload had already started');
  });

  it('reads a host from before that as it always did', async () => {
    older = true;
    await show({ autoReload: reloadOn() });
    expect(reloadSwitch()!.checked).toBe(true);
    service = account({ autoReload: reloadOn({ enabled: false }) });
    await act(async () => reloadSwitch()!.click());
    expect(reloadSwitch()!.checked).toBe(false);
    const asked = vi.mocked(backend).mock.calls.filter(([method]) => method === READS[1]);
    expect(asked).toHaveLength(1);
  });
});

describe('monthly spend limit', () => {
  it('saves, removes and keeps what was typed when the service refuses it', async () => {
    await show();
    expect(section('Monthly spend limit')!.textContent).toContain(
      '$25.00 of credits bought this month · Resets Jun 1 (UTC)',
    );
    await press('Edit monthly spend limit');
    expect(document.activeElement).toBe(field('Monthly limit'));
    await type('Monthly limit', '5');
    expect(button('Save limit')!.disabled).toBe(true);
    await type('Monthly limit', '50');
    refuse = 'Billing is briefly unavailable. Try again in a few minutes.';
    await press('Save limit');
    expect(alert()).toBe(refuse);
    expect(field('Monthly limit').value).toBe('50');
    refuse = null;
    // It is read again too, for what has been bought since.
    service = account({ spendLimit: limit(50, 30) });
    await press('Save limit');
    expect(alert()).toBeUndefined();
    expect(section('Monthly spend limit')!.textContent).toMatch(/\$30\.00 .*\$50\/month/);
    expect(document.activeElement).toBe(button('Edit monthly spend limit'));
    await press('Edit monthly spend limit');
    await press('Remove limit');
    const sent = (monthlyLimitMicroUsd: number | null) => [
      'provider_billing_set_spend_limit',
      { account: 'hosted', signIn: 7, monthlyLimitMicroUsd },
    ];
    expect(changes()).toEqual([sent(usd(50)), sent(usd(50)), sent(null)]);
  });

  it('saves only a limit that was typed, and follows one lowered elsewhere until then', async () => {
    await show({ spendLimit: limit(100) });
    await press('Edit monthly spend limit');
    expect(field('Monthly limit').value).toBe('100');
    expect(button('Save limit')!.disabled).toBe(true);
    service = account({ spendLimit: limit(20) });
    await reread();
    expect(field('Monthly limit').value).toBe('20');
    expect(button('Save limit')!.disabled).toBe(true);
    await type('Monthly limit', '50');
    service = account({ spendLimit: limit(30) });
    await reread();
    expect(field('Monthly limit').value).toBe('50');
    await press('Save limit');
    expect(changes().at(-1)![1]).toMatchObject({ monthlyLimitMicroUsd: usd(50) });
  });

  it('forgets what was typed once its form is closed', async () => {
    await show({ spendLimit: limit(100) });
    await press('Edit monthly spend limit');
    await type('Monthly limit', '50');
    await press('Cancel');
    await press('Edit monthly spend limit');
    expect(field('Monthly limit').value).toBe('100');
  });

  it('keeps the limit that is set in view while another is typed', async () => {
    await show({ spendLimit: limit(100) });
    await press('Edit monthly spend limit');
    await type('Monthly limit', '50');
    expect(section('Monthly spend limit')!.textContent).toContain('$100/month');
    service = account({ spendLimit: limit(30) });
    await reread();
    expect(section('Monthly spend limit')!.textContent).toContain('$30/month');
    expect(field('Monthly limit').value).toBe('50');
  });

  it('closes its form once the account has the limit whose answer was lost', async () => {
    await show({ spendLimit: limit(100) });
    await press('Edit monthly spend limit');
    await type('Monthly limit', '50');
    refuse = 'Billing didn’t answer. Try again in a few minutes.';
    await press('Save limit');
    expect(alert()).toBe(refuse);
    service = account({ spendLimit: limit(50) });
    await reread();
    expect(section('Change the limit')).toBeNull();
    expect(alert()).toBeUndefined();
    expect(section('Monthly spend limit')!.textContent).toContain('$50/month');
  });

  it('closes its form once the account has no limit, where the answer to that was lost', async () => {
    await show({ spendLimit: limit(100) });
    await press('Edit monthly spend limit');
    refuse = 'Billing didn’t answer. Try again in a few minutes.';
    await press('Remove limit');
    expect(alert()).toBe(refuse);
    service = account({ spendLimit: limit(null) });
    await reread();
    expect(section('Change the limit')).toBeNull();
    expect(alert()).toBeUndefined();
    expect(button('Set limit…')).toBeDefined();
  });

  it('goes by what was sent last, where two answers were lost', async () => {
    await show({ spendLimit: limit(100) });
    await press('Edit monthly spend limit');
    await type('Monthly limit', '50');
    refuse = 'Billing didn’t answer. Try again in a few minutes.';
    await press('Save limit');
    await press('Remove limit');
    service = account({ spendLimit: limit(50) });
    await reread();
    expect(section('Change the limit')).not.toBeNull();
    expect(alert()).toBe(refuse);
  });

  it('stays open while another change is on its way, though the first went through', async () => {
    await show({ spendLimit: limit(100) });
    await press('Edit monthly spend limit');
    await type('Monthly limit', '50');
    refuse = 'Billing didn’t answer. Try again in a few minutes.';
    await press('Save limit');
    const removed = hold('change');
    await press('Remove limit');
    service = account({ spendLimit: limit(50) });
    await reread();
    expect(section('Change the limit')).not.toBeNull();
    await removed();
    expect(alert()).toBe(refuse);
    // The removal went through as well.
    service = account({ spendLimit: limit(null) });
    await reread();
    expect(section('Change the limit')).toBeNull();
    expect(alert()).toBeUndefined();
  });

  it.each(['by itself', 'on Cancel'])(
    'leaves what is said of automatic reload when its form closes %s',
    async (how) => {
      await show({ spendLimit: limit(100), autoReload: reloadOn() });
      await press('Edit monthly spend limit');
      await type('Monthly limit', '50');
      refuse = 'The limit got no answer.';
      await press('Save limit');
      refuse = 'It could not be turned off.';
      await act(async () => reloadSwitch()!.click());
      expect(alert()).toBe(`${STILL_ON} ${refuse}`);
      if (how === 'on Cancel') await press('Cancel');
      else {
        service = account({ spendLimit: limit(50), autoReload: reloadOn() });
        await reread();
      }
      expect(section('Change the limit')).toBeNull();
      expect(alert()).toBe(`${STILL_ON} ${refuse}`);
      expect(reloadSwitch()!.checked).toBe(true);
    },
  );

  it('leaves what is said of a refund when its form is cancelled', async () => {
    await show({ spendLimit: limit(100) });
    await press('Request a refund');
    refuse = 'The refund was refused.';
    await press('Send request');
    await press('Edit monthly spend limit');
    const cancel = [...section('Change the limit')!.querySelectorAll('button')].at(-1)!;
    expect(cancel.textContent).toBe('Cancel');
    await act(async () => cancel.click());
    expect(section('Change the limit')).toBeNull();
    expect(section('Prepaid credits')!.textContent).toContain(refuse);
  });

  it('opens again after a lost answer was cancelled and the limit went through', async () => {
    await show({ spendLimit: limit(100) });
    await press('Edit monthly spend limit');
    await type('Monthly limit', '50');
    refuse = 'Billing didn’t answer. Try again in a few minutes.';
    await press('Save limit');
    await press('Cancel');
    service = account({ spendLimit: limit(50) });
    await reread();
    await press('Edit monthly spend limit');
    expect(field('Monthly limit').value).toBe('50');
  });

  it('stays open where another limit is typed after a lost answer', async () => {
    await show({ spendLimit: limit(100) });
    await press('Edit monthly spend limit');
    await type('Monthly limit', '50');
    refuse = 'Billing didn’t answer. Try again in a few minutes.';
    await press('Save limit');
    await type('Monthly limit', '5');
    service = account({ spendLimit: limit(50) });
    await reread();
    // On the way to 500, it is what was sent.
    await type('Monthly limit', '50');
    expect(field('Monthly limit').value).toBe('50');
    await type('Monthly limit', '500');
    expect(button('Save limit')!.disabled).toBe(false);
  });

  it('holds its form while it saves, and forgets a refusal once cancelled', async () => {
    await show();
    await press('Edit monthly spend limit');
    await type('Monthly limit', '50');
    const release = hold('change');
    refuse = 'Billing is briefly unavailable. Try again in a few minutes.';
    await press('Save limit');
    expect(host.querySelector<HTMLFieldSetElement>('fieldset')!.disabled).toBe(true);
    expect(button('Saving…')).toBeDefined();
    await release();
    expect(section('Monthly spend limit')!.textContent).toContain(refuse);
    await press('Cancel');
    expect(alert()).toBeUndefined();
  });

  it('lets go of its form as soon as the service refuses, and reads the account', async () => {
    await show();
    await press('Edit monthly spend limit');
    await type('Monthly limit', '50');
    refuse = 'Billing is briefly unavailable. Try again in a few minutes.';
    service = account({ spendLimit: limit(100, 40) });
    const release = hold('read');
    await press('Save limit');
    expect(host.querySelector<HTMLFieldSetElement>('fieldset')!.disabled).toBe(false);
    expect(button('Cancel')!.disabled).toBe(false);
    await release();
    expect(section('Monthly spend limit')!.textContent).toContain('$40.00 of credits bought');
  });

  it('starts nothing else while it saves', async () => {
    await show();
    await press('Add credits…');
    await press('Edit monthly spend limit');
    await type('Monthly limit', '50');
    const release = hold('change');
    await press('Save limit');
    for (const name of ['Buy', '$25', 'Manage billing…'])
      expect(button(name)!.disabled, name).toBe(true);
    await release();
    expect(button('$25')!.disabled).toBe(false);
  });

  it('takes an amount within what the service does, and says which that is', async () => {
    await show({ minTopupUsd: 25 });
    await press('Edit monthly spend limit');
    for (const [amount, taken] of [
      ['24.99', false],
      ['25', true],
      ['1000000', true],
      ['1000000.01', false],
    ] as const) {
      await type('Monthly limit', amount);
      expect(button('Save limit')!.disabled, amount).toBe(!taken);
      expect(field('Monthly limit').getAttribute('aria-invalid'), amount).toBe(
        taken ? null : 'true',
      );
    }
    const wrong = document.getElementById(field('Monthly limit').getAttribute('aria-describedby')!);
    expect(wrong!.textContent).toBe('Enter an amount from $25 to $1,000,000.');
  });

  it('shows nothing old when Settings opens again after it was saved', async () => {
    await show();
    await press('Edit monthly spend limit');
    await type('Monthly limit', '50');
    const saved = hold('change');
    await press('Save limit');
    await act(async () => root.render(null));
    await saved();
    const read = hold('read');
    await act(async () => root.render(<Card />));
    expect(host.textContent).toBe('');
    await read();
    expect(host.textContent).not.toBe('');
  });

  it('is not undone by a read that left before it was saved', async () => {
    await show();
    await press('Edit monthly spend limit');
    await type('Monthly limit', '50');
    const before = hold('read');
    act(() => void refreshProviderBilling());
    service = account({ spendLimit: limit(50, 30) });
    const after = hold('read');
    await press('Save limit');
    expect(section('Monthly spend limit')!.textContent).toContain('$50/month');
    await before();
    expect(section('Monthly spend limit')!.textContent).toContain('$50/month');
    await after();
    expect(section('Monthly spend limit')!.textContent).toMatch(/\$30\.00 .*\$50\/month/);
  });

  it.each([
    [null, null],
    [null, 42],
    [42, 43],
  ])('nor by turning reload off meanwhile, answered with %s and %s', async (first, second) => {
    await show({ autoReload: reloadOn() });
    await press('Edit monthly spend limit');
    await type('Monthly limit', '50');
    const saved = hold('change');
    answered = first;
    await press('Save limit');
    held.change = null;
    skipped = true;
    answered = second;
    await act(async () => reloadSwitch()!.click());
    await saved();
    expect(section('Monthly spend limit')!.textContent).toContain('$50/month');
    expect(reloadSwitch()!.checked).toBe(false);
  });

  it('nor by the one that opening Settings again makes while it is being saved', async () => {
    await show();
    await press('Edit monthly spend limit');
    await type('Monthly limit', '50');
    const saved = hold('change');
    await press('Save limit');
    await act(async () => root.render(null));
    const before = hold('read');
    await act(async () => root.render(<Card />));
    service = account({ spendLimit: limit(50, 25) });
    const after = hold('read');
    await saved();
    await before();
    expect(host.textContent).not.toContain('$100/month');
    await after();
    expect(section('Monthly spend limit')!.textContent).toContain('$50/month');
  });

  it('is not shown on the account signed in to since', async () => {
    await show();
    await press('Edit monthly spend limit');
    await type('Monthly limit', '50');
    const saved = hold('change');
    await press('Save limit');
    service = account({ signIn: 8, spendLimit: limit(200, 0) });
    await act(async () => refreshProviderBilling());
    // Nothing read later may hide what the save itself shows.
    skipped = true;
    await saved();
    expect(section('Monthly spend limit')!.textContent).toContain('$200/month');
  });

  it('shows a new limit at once, though the account cannot be read', async () => {
    await show();
    await press('Edit monthly spend limit');
    skipped = true;
    await type('Monthly limit', '50');
    await press('Save limit');
    expect(section('Monthly spend limit')!.textContent).toContain('$50/month');
  });

  it('cannot be removed, or set below one reload, while automatic reload is on', async () => {
    await show({ autoReload: reloadOn() });
    await press('Edit monthly spend limit');
    expect(button('Remove limit')).toBeUndefined();
    await type('Monthly limit', '24.99');
    expect(button('Save limit')!.disabled).toBe(true);
    await type('Monthly limit', '25');
    expect(button('Save limit')!.disabled).toBe(false);
  });
});

describe('automatic reload', () => {
  const CONSENT =
    'When using your credits takes your balance below $10, Hosted automatically charges $25, plus applicable tax, to your Visa ···· 4242 and adds $25 in credits. This can happen more than once a month, up to your monthly spend limit of $100. The limit counts all the credits you buy and doesn’t include tax.' +
    'Turn this switch off at any time to stop future reloads right away. A reload already in progress may still go through.';
  const consent = () => host.querySelector('.billing-consent')!.textContent;
  const sent = (change: object) => [
    'provider_billing_set_auto_reload',
    {
      account: 'hosted',
      signIn: 7,
      enabled: true,
      thresholdMicroUsd: usd(10),
      reloadAmountMicroUsd: usd(25),
      monthlyLimitMicroUsd: usd(100),
      consentAccepted: true,
      chargeImmediately: false,
      revision: 41,
      ...change,
    },
  ];

  // The service records this wording's version with each agreement (2026-12-auto-reload-v1):
  // changing a word needs a new version there.
  it('turns on only from the button under the text that says what it charges', async () => {
    await show();
    await act(async () => reloadSwitch()!.click());
    expect(reloadSwitch()!.checked).toBe(false);
    expect(changes()).toEqual([]);
    expect(consent()).toBe(CONSENT);
    expect(host.textContent).toContain('By choosing “Turn on”, you agree to these charges.');
    expect(host.textContent).not.toMatch(/Add \$25 now|You’ll be charged/);
    service = account({ autoReload: reloadOn() });
    await press('Turn on');
    expect(changes()).toEqual([sent({})]);
    expect(reloadSwitch()!.checked).toBe(true);
    expect(host.querySelector('.billing-consent')).toBeNull();
  });

  it('charges now only when asked to, and says so first', async () => {
    const low = { ...account().credits, balanceMicroUsd: usd(7.4) };
    await show({ credits: low });
    await act(async () => reloadSwitch()!.click());
    const now = host.querySelector<HTMLInputElement>('.billing-now input')!;
    expect(now.checked).toBe(false);
    expect(host.textContent).toContain(
      'Your balance is already below $10, so the first charge will be the next time you use credits.',
    );
    await act(async () => now.click());
    expect(host.textContent).toContain('You’ll be charged $25 (plus applicable tax) now.');
    expect(host.textContent).toContain(
      'By choosing “Turn on and add $25 now”, you agree to these charges.',
    );
    await press('Turn on and add $25 now');
    expect(changes()).toEqual([sent({ chargeImmediately: true })]);
  });

  it('takes the tick back when anything it was given for changes', async () => {
    const low = { ...account().credits, balanceMicroUsd: usd(7.4) };
    await show({ credits: low });
    await act(async () => reloadSwitch()!.click());
    const tick = () => host.querySelector<HTMLInputElement>('.billing-now input');
    for (const [label, other, first] of [
      ['Add', '400', '25'],
      ['When balance is below', '5', '10'],
      ['Monthly spend limit', '200', '100'],
    ]) {
      await act(async () => tick()!.click());
      expect(tick()!.checked).toBe(true);
      await type(label, other);
      expect(button('Turn on'), label).toBeDefined();
      await type(label, first);
      expect(tick()!.checked, label).toBe(false);
    }
    // Nor does it come back with the balance.
    await act(async () => tick()!.click());
    service = account();
    await reread();
    expect(tick()).toBeNull();
    service = account({ credits: low });
    await reread();
    expect(tick()!.checked).toBe(false);
    await press('Turn on');
    expect(changes()).toEqual([sent({})]);
  });

  it('says a reload has to wait when the month has no room for it', async () => {
    const low = { ...account().credits, balanceMicroUsd: usd(7.4) };
    await show({ credits: low, spendLimit: limit(100, 90) });
    await act(async () => reloadSwitch()!.click());
    expect(host.textContent).toContain(
      'You’ve already bought $90.00 of credits this month, so another $25 would go over this limit. Reloads can start on Jun 1 (UTC), or once you raise the limit.',
    );
    expect(host.textContent).not.toMatch(/Add \$25 now|first charge/);
    await type('Monthly spend limit', '115');
    expect(host.textContent).toContain('Add $25 now');
  });

  it('charges what it showed: nothing can be changed, or cancelled, once it is sent', async () => {
    await show();
    await act(async () => reloadSwitch()!.click());
    const release = hold('change');
    await press('Turn on');
    const form = host.querySelector<HTMLFieldSetElement>('fieldset')!;
    expect(form.disabled).toBe(true);
    for (const item of form.querySelectorAll('input, button'))
      expect(item.matches(':disabled'), item.textContent!).toBe(true);
    expect(button('Turning on…')).toBeDefined();
    await act(async () => button('Turning on…')!.click());
    expect(reloadSwitch()!.disabled).toBe(true);
    await release();
    expect(changes()).toEqual([sent({})]);
  });

  it('shows it on as soon as the service takes it, though the account cannot be read', async () => {
    await show();
    await act(async () => reloadSwitch()!.click());
    skipped = true;
    await press('Turn on');
    expect([reloadSwitch()!.checked, reloadSwitch()!.disabled]).toEqual([true, false]);
    expect(section('Automatic reload')!.textContent).toContain(
      'Adds $25 when your balance drops below $10.',
    );
    await act(async () => reloadSwitch()!.click());
    expect(reloadSwitch()!.checked).toBe(false);
    expect(changes().at(-1)).toEqual([
      'provider_billing_set_auto_reload',
      { account: 'hosted', signIn: 7, enabled: false },
    ]);
  });

  /** Turns it on with no answer to that, nor a read of the account after it. */
  async function leaveUnsure() {
    await show();
    await act(async () => reloadSwitch()!.click());
    skipped = true;
    noAnswer = true;
    refuse = 'Billing didn’t answer.';
    await press('Turn on');
    // The notice says it all.
    expect(alert()).toBeUndefined();
    expect(notices()).toEqual(['Automatic reload may be on']);
    expect(host.textContent).toContain('We couldn’t check whether your change went through.');
  }
  const off = { account: 'hosted', signIn: 7, enabled: false };

  it('offers to turn it off when neither the change nor the account answers', async () => {
    await leaveUnsure();
    refuse = null;
    await press('Turn off');
    expect(changes().at(-1)![1]).toEqual(off);
    expect(notices()).toEqual([]);
  });

  it('keeps offering that until it is turned off or the account is read', async () => {
    await leaveUnsure();
    // Turning it off fails as well.
    await press('Turn off');
    expect(changes().at(-1)![1]).toEqual(off);
    expect(alert()).toBe(`${MAYBE_ON} ${refuse}`);
    expect(host.querySelector('fieldset')).toBeNull();
    expect(notices()).toEqual(['Automatic reload may be on']);
    expect(button('Turn off')!.disabled).toBe(false);
    refuse = null;
    await press('Edit monthly spend limit');
    await type('Monthly limit', '150');
    await press('Save limit');
    expect(section('Monthly spend limit')!.textContent).toContain('$150/month');
    expect(notices()).toEqual(['Automatic reload may be on']);
    skipped = false;
    await reread();
    expect(notices()).toEqual(['Automatic reload may still turn on']);
    service = account({ autoReload: reload({ revision: 42 }) });
    await reread();
    expect(notices()).toEqual([]);
  });

  /** Turns it on with no answer, and reads the account as it was. */
  async function leavePending() {
    await show();
    await act(async () => reloadSwitch()!.click());
    noAnswer = true;
    refuse = 'Billing didn’t answer.';
    await press('Turn on');
    refuse = null;
    expect(notices()).toEqual(['Automatic reload may still turn on']);
    expect(host.textContent).toContain('Billing didn’t confirm your change, and it hasn’t gone');
  }

  it('offers to turn it off for as long as the try could be taken, however late', async () => {
    vi.useFakeTimers();
    await leavePending();
    // Also while the account's models are rate limited, and once Settings opens again.
    backedOff = true;
    await act(async () => vi.advanceTimersByTimeAsync(60 * 60_000));
    expect(notices()).toEqual(['Automatic reload may still turn on']);
    await act(async () => root.render(null));
    await act(async () => root.render(<Card />));
    expect(notices()).toEqual(['Automatic reload may still turn on']);
    expect(button('Turn off')!.disabled).toBe(false);
    service = account({ autoReload: reloadOn({ revision: 42 }) });
    await act(async () => vi.advanceTimersByTimeAsync(10 * 60_000));
    expect([reloadSwitch()!.checked, notices()]).toEqual([true, []]);
  });

  it('is done with that try once it is turned off, or anything else changed it', async () => {
    await leavePending();
    await press('Turn off');
    expect(changes().at(-1)![1]).toEqual(off);
    expect(notices()).toEqual([]);
    await reread();
    expect(notices()).toEqual([]);
  });

  it('can be tried again from the same state, of which the service takes one', async () => {
    await leavePending();
    expect(button('Turn on')!.disabled).toBe(false);
    service = account({ autoReload: reloadOn({ revision: 42 }) });
    await press('Turn on');
    expect(changes()).toEqual([sent({}), sent({})]);
    expect([reloadSwitch()!.checked, notices()]).toEqual([true, []]);
  });

  it.each<[string, Partial<ProviderBillingSnapshot>]>([
    ['the controls close', { billingControlsEnabled: false }],
    ['the service gives no revision', { autoReload: reload({ revision: null }) }],
    ['the service says nothing of it', { autoReload: null }],
    ['it is no longer offered', { autoReload: reload({ eligible: false }) }],
  ])('keeps the way to turn it off when, after no answer, %s', async (_, now) => {
    await leavePending();
    service = account(now);
    await reread();
    expect(notices()).toEqual(['Automatic reload may be on']);
    expect(host.textContent).not.toMatch(/try again/i);
    expect([reloadSwitch()!.checked, reloadSwitch()!.disabled]).toEqual([false, true]);
    expect(button('Change card…')).toBeUndefined();
    // Taken after all.
    service = account({ ...now, autoReload: reloadOn({ ...now.autoReload, enabled: true }) });
    await reread();
    expect([reloadSwitch()!.checked, reloadSwitch()!.disabled]).toEqual([true, false]);
    service = account(now);
    await reread();
    await press('Turn off');
    expect(changes().at(-1)![1]).toEqual({ account: 'hosted', signIn: 7, enabled: false });
    expect(section('Automatic reload')).toBeNull();
    await reread();
    expect(section('Automatic reload')).toBeNull();
  });

  it.each([
    ['cannot be read', () => (skipped = true)],
    ['is cut off', () => (cutOff = true)],
  ])(
    'offers to turn it off when the controls closed before no answer came, and the account %s',
    async (_, fail) => {
      await show();
      await act(async () => reloadSwitch()!.click());
      noAnswer = true;
      refuse = 'Billing didn’t answer.';
      const sent = hold('change');
      await press('Turn on');
      service = account({ billingControlsEnabled: false });
      await reread();
      expect(section('Automatic reload')).toBeNull();
      fail();
      await sent();
      expect(notices()).toEqual(['Automatic reload may be on']);
      held.change = null;
      refuse = null;
      await press('Turn off');
      expect(changes().at(-1)![1]).toEqual({ account: 'hosted', signIn: 7, enabled: false });
      expect(section('Automatic reload')).toBeNull();
    },
  );

  it('does not say to try again where credits are not sold', async () => {
    await leavePending();
    service = account({ billingCountryGate: BLOCKED });
    await reread();
    expect(notices()).toEqual(['Automatic reload may be on']);
    expect(host.textContent).not.toMatch(/try again/i);
    await press('Turn off');
    expect(notices()).toEqual([]);
  });

  it.each<[string, Partial<ProviderBillingSnapshot>]>([
    ['the controls closed', { billingControlsEnabled: false }],
    ['them open, at the same revision', {}],
  ])('says nothing of it to whoever signs in next, with %s', async (_, now) => {
    await leavePending();
    service = account({ ...now, signIn: 8 });
    await reread();
    expect(notices()).toEqual([]);
    expect(section('Automatic reload') === null).toBe(now.billingControlsEnabled === false);
    // It shows as on if it was taken after all.
    service = account({ ...now, signIn: 8, autoReload: reloadOn({ revision: 42 }) });
    await reread();
    expect([reloadSwitch()!.checked, reloadSwitch()!.disabled]).toEqual([true, false]);
  });

  it('is settled by a new revision, also once the controls are closed', async () => {
    await leavePending();
    service = account({ billingControlsEnabled: false, autoReload: reload({ revision: 42 }) });
    await reread();
    expect(section('Automatic reload')).toBeNull();
    service = account();
    await reread();
    expect(notices()).toEqual([]);
  });

  it('can be turned off while a change to it is still being saved', async () => {
    await show({ autoReload: reloadOn() });
    await press('Edit automatic reload');
    await type('Add', '50');
    const saved = hold('change');
    refuse = 'Automatic reload changed. Refresh, then try again.';
    await press('Save changes');
    expect(button('Saving…')!.disabled).toBe(true);
    expect(reloadSwitch()!.disabled).toBe(false);
    held.change = null;
    refuse = null;
    service = account({ autoReload: reload({ revision: 42 }) });
    await act(async () => reloadSwitch()!.click());
    expect(changes().map(([, params]) => (params as { enabled: boolean }).enabled)).toEqual([
      true,
      false,
    ]);
    expect(reloadSwitch()!.checked).toBe(false);
    // The service refuses the one that comes too late: that needs no saying.
    refuse = 'Automatic reload changed. Refresh, then try again.';
    await saved();
    expect([reloadSwitch()!.checked, alert(), notices()]).toEqual([false, undefined, []]);
  });

  it('can be turned off only once at a time', async () => {
    await show({ autoReload: reloadOn() });
    const off = hold('change');
    await act(async () => reloadSwitch()!.click());
    expect(reloadSwitch()!.disabled).toBe(true);
    await off();
    expect(changes()).toHaveLength(1);
  });

  it.each([
    ['it may be on', false],
    ['it is on', true],
  ])('keeps the way to turn it off when Settings opens again and %s', async (_, on) => {
    if (on) await show({ autoReload: reloadOn() });
    else await leavePending();
    const inReach = () => (on ? reloadSwitch()?.disabled : button('Turn off')?.disabled);
    skipped = true;
    await act(async () => root.render(null));
    const read = hold('read');
    await act(async () => root.render(<Card />));
    // Nothing old shows while the account is being read.
    expect(host.textContent).toBe('');
    await read();
    expect(inReach()).toBe(false);
    const [, resync] = vi
      .mocked(listen)
      .mock.calls.findLast(([event]) => event === 'river-pilot-resync')!;
    const again = hold('read');
    await act(async () => resync({ event: '', id: 1, payload: undefined }));
    expect(host.textContent).toBe('');
    await again();
    expect(inReach()).toBe(false);
    // Another sign-in sees nothing of it.
    service = account({ signIn: 8 });
    await reread();
    expect(host.textContent).toBe('');
  });

  it('has the switch when the controls closed before it was turned on, and it cannot be read', async () => {
    await show();
    await act(async () => reloadSwitch()!.click());
    const sent = hold('change');
    await press('Turn on');
    service = account({ billingControlsEnabled: false });
    await reread();
    expect(section('Automatic reload')).toBeNull();
    skipped = true;
    await sent();
    expect([reloadSwitch()!.checked, reloadSwitch()!.disabled]).toEqual([true, false]);
    held.change = null;
    await act(async () => reloadSwitch()!.click());
    expect(changes().at(-1)![1]).toEqual({ account: 'hosted', signIn: 7, enabled: false });
    expect(section('Automatic reload')).toBeNull();
  });

  it('shows nothing of the last sign-in when Settings opens again and the read is cut off', async () => {
    await show({ autoReload: reloadOn() });
    await act(async () => root.render(null));
    service = account({ signIn: 8 });
    cutOff = true;
    await act(async () => root.render(<Card />));
    expect(host.textContent).toBe('');
    await reread();
    expect(reloadSwitch()!.checked).toBe(false);
  });

  it('shows nothing of the last sign-in when its turn-on ends before the next read', async () => {
    await show();
    await act(async () => reloadSwitch()!.click());
    noAnswer = true;
    refuse = 'Billing didn’t answer.';
    const sent = hold('change');
    await press('Turn on');
    await act(async () => root.render(null));
    service = account({ signIn: 8 });
    const read = hold('read');
    await act(async () => root.render(<Card />));
    await sent();
    expect(host.textContent).toBe('');
    await read();
    expect([section('Automatic reload') !== null, notices()]).toEqual([true, []]);
  });

  it.each([
    ['is taken', null],
    ['gets no answer either', 'Billing didn’t answer.'],
  ])('still offers to turn it off when a try of the last sign-in %s', async (_, end) => {
    const tryIt = async () => {
      await act(async () => reloadSwitch()!.click());
      await press('Turn on');
    };
    await show();
    const first = hold('change');
    await tryIt();
    await act(async () => root.render(null));
    held.change = null;
    service = account({ signIn: 8 });
    await act(async () => root.render(<Card />));
    noAnswer = true;
    refuse = 'Billing didn’t answer.';
    await tryIt();
    expect(notices()).toEqual(['Automatic reload may still turn on']);
    refuse = end;
    await first();
    await reread();
    expect(notices()).toEqual(['Automatic reload may still turn on']);
  });

  describe('when turning it off is answered after a newer try to turn it on', () => {
    /** Turns it off, and has it tried again from Settings opened anew, before any answer. */
    async function tryAgain() {
      await show({ autoReload: reloadOn() });
      const off = hold('change');
      await act(async () => reloadSwitch()!.click());
      await act(async () => root.render(null));
      held.change = null;
      service = account();
      await act(async () => root.render(<Card />));
      await act(async () => reloadSwitch()!.click());
      return off;
    }

    it('still offers to turn it off after that one got no answer', async () => {
      const off = await tryAgain();
      noAnswer = true;
      refuse = 'Billing didn’t answer.';
      await press('Turn on');
      refuse = null;
      skipped = true;
      await off();
      expect(notices()).toEqual(['Automatic reload may still turn on']);
      skipped = false;
      await reread();
      expect(notices()).toEqual(['Automatic reload may still turn on']);
    });

    it('still shows it on after a read said that one was taken', async () => {
      const off = await tryAgain();
      noAnswer = true;
      refuse = 'Billing didn’t answer.';
      service = account({ autoReload: reloadOn({ revision: 42 }) });
      await press('Turn on');
      expect(reloadSwitch()!.checked).toBe(true);
      refuse = null;
      skipped = true;
      await off();
      expect([reloadSwitch()!.checked, reloadSwitch()!.disabled]).toEqual([true, false]);
    });

    it('still shows it on after that one was taken', async () => {
      const off = await tryAgain();
      service = account({ autoReload: reloadOn({ revision: 42 }) });
      await press('Turn on');
      skipped = true;
      await off();
      expect([reloadSwitch()!.checked, reloadSwitch()!.disabled]).toEqual([true, false]);
    });
  });

  it('shows it on when the first of two tries was taken, though its answer comes last', async () => {
    await show();
    await act(async () => reloadSwitch()!.click());
    const first = hold('change');
    await press('Turn on');
    await act(async () => root.render(null));
    held.change = null;
    await act(async () => root.render(<Card />));
    await act(async () => reloadSwitch()!.click());
    refuse = 'Automatic reload changed. Refresh, then try again.';
    skipped = true;
    await press('Turn on');
    expect(reloadSwitch()!.checked).toBe(false);
    refuse = null;
    await first();
    expect([reloadSwitch()!.checked, reloadSwitch()!.disabled]).toEqual([true, false]);
  });

  it('stays off when an edit from before it was turned off is answered last', async () => {
    await show({ autoReload: reloadOn() });
    await press('Edit automatic reload');
    const edited = hold('change');
    await type('When balance is below', '5');
    await press('Save changes');
    held.change = null;
    skipped = true;
    await act(async () => reloadSwitch()!.click());
    await edited();
    expect(reloadSwitch()!.checked).toBe(false);
  });

  describe('the highest revision shows', () => {
    const flip = () => act(async () => reloadSwitch()!.click());
    /** Turns it off, reads the account as `then` before that is answered, and never again. */
    async function offAnsweredAfter(
      then: Partial<ProviderBillingSnapshot>,
      revision: number | null,
      first: Partial<ProviderBillingSnapshot> = {},
    ) {
      await show({ autoReload: reloadOn(), ...first });
      const off = hold('change');
      answered = revision;
      await flip();
      service = account(then);
      await reread();
      skipped = true;
      await off();
    }
    const isOn = () => [reloadSwitch()!.checked, reloadSwitch()!.disabled];

    it.each([
      ['', 42, {}],
      [', and the controls closed', 42, { billingControlsEnabled: false }],
      [', and an older daemon names none', null, {}],
      [
        ', the controls closed, and an older daemon names none',
        null,
        { billingControlsEnabled: false },
      ],
    ])('of a read that found it on again elsewhere%s', async (_, revision, change) => {
      await offAnsweredAfter({ autoReload: reloadOn({ revision: 43 }), ...change }, revision);
      expect(isOn()).toEqual([true, false]);
      await reread();
      expect(isOn()).toEqual([true, false]);
    });

    it('of a read that found it on again elsewhere, where the controls were never open', async () => {
      const closed = { billingControlsEnabled: false };
      await offAnsweredAfter({ autoReload: reloadOn({ revision: 43 }), ...closed }, 42, closed);
      expect(isOn()).toEqual([true, false]);
    });

    it.each([42, null])('and one that names none may still say it is on', async (revision) => {
      await offAnsweredAfter({ autoReload: reloadOn({ revision: null }) }, revision);
      expect(isOn()).toEqual([true, false]);
    });

    it('of the answer, after a read of what was changed elsewhere before it', async () => {
      await offAnsweredAfter({ autoReload: reloadOn({ revision: 42 }) }, 43);
      expect(reloadSwitch()!.checked).toBe(false);
    });

    it('and an answer that names none counts after a read from before it', async () => {
      await offAnsweredAfter({ autoReload: reloadOn({ revision: 41 }) }, null);
      expect(reloadSwitch()!.checked).toBe(false);
    });

    const unnamed = { autoReload: reloadOn({ revision: null }) };
    it('or, where reads name none either, after no read at all', async () => {
      await show(unnamed);
      skipped = true;
      await flip();
      expect(reloadSwitch()?.checked ?? false).toBe(false);
    });

    it('but not after one that names none', async () => {
      await offAnsweredAfter(unnamed, null, unnamed);
      expect(isOn()).toEqual([true, false]);
    });

    it('nor after the service named one for a while, and it was turned on elsewhere', async () => {
      await show(unnamed);
      const off = hold('change');
      await flip();
      service = account({ autoReload: reloadOn({ revision: 43 }) });
      await reread();
      service = account(unnamed);
      await reread();
      skipped = true;
      await off();
      expect(isOn()).toEqual([true, false]);
    });

    it('of a read that found it off again elsewhere, after it was turned on here', async () => {
      await show();
      await flip();
      const on = hold('change');
      answered = 42;
      await press('Turn on');
      service = account({ autoReload: reload({ revision: 43 }) });
      await reread();
      skipped = true;
      await on();
      expect(reloadSwitch()!.checked).toBe(false);
    });

    it('of two answers, also when the lower one comes last', async () => {
      await show({ autoReload: reloadOn() });
      await press('Edit automatic reload');
      const edited = hold('change');
      answered = 42;
      await type('When balance is below', '5');
      await press('Save changes');
      held.change = null;
      answered = 43;
      skipped = true;
      await flip();
      await edited();
      expect(reloadSwitch()!.checked).toBe(false);
    });

    it('of the monthly limit as well', async () => {
      await show();
      await press('Edit monthly spend limit');
      await type('Monthly limit', '300');
      const limited = hold('change');
      await press('Save limit');
      service = account({ spendLimit: limit(200, 25), autoReload: reload({ revision: 43 }) });
      await reread();
      skipped = true;
      await limited();
      expect(section('Monthly spend limit')!.textContent).toContain('$200');
    });

    it('of the switch, whatever the limit was answered with', async () => {
      await show({ autoReload: reloadOn() });
      const off = hold('change');
      answered = 42;
      await flip();
      await act(async () => root.render(null));
      held.change = null;
      await act(async () => root.render(<Card />));
      skipped = true;
      await saveLimit('300', 43);
      await off();
      expect(reloadSwitch()!.checked).toBe(false);
      expect(section('Monthly spend limit')!.textContent).toContain('$300/month');
    });

    const saveLimit = async (dollars: string, revision: number | null) => {
      await press('Edit monthly spend limit');
      await type('Monthly limit', dollars);
      answered = revision;
      await press('Save limit');
    };
    it.each([
      ['the limit', 42, 43, '$300/month'],
      ['turning it on', 43, 42, '$100/month'],
    ])('of the limit, set last by %s', async (_, on, limited, shown) => {
      await show();
      await flip();
      const turnedOn = hold('change');
      answered = on;
      await press('Turn on');
      await act(async () => root.render(null));
      held.change = null;
      await act(async () => root.render(<Card />));
      skipped = true;
      await saveLimit('300', limited);
      await turnedOn();
      expect(section('Monthly spend limit')!.textContent).toContain(shown);
      expect(isOn()).toEqual([true, false]);
    });

    it('of the limit, also after one that names none', async () => {
      await show();
      await flip();
      const turnedOn = hold('change');
      answered = 42;
      await press('Turn on');
      await act(async () => root.render(null));
      held.change = null;
      await act(async () => root.render(<Card />));
      skipped = true;
      await saveLimit('300', 43);
      await saveLimit('200', null);
      await turnedOn();
      expect(section('Monthly spend limit')!.textContent).toContain('$200/month');
    });

    it.each([42, null])('and leaves a limit read since, where none is named', async (revision) => {
      await show();
      await flip();
      const turnedOn = hold('change');
      answered = revision;
      await press('Turn on');
      service = account({
        autoReload: reload({ revision: null }),
        spendLimit: limit(400, 25),
      });
      await reread();
      skipped = true;
      await turnedOn();
      expect(isOn()).toEqual([true, false]);
      expect(section('Monthly spend limit')!.textContent).toContain('$400/month');
    });

    /** Turns it off, answered later with `revision`, and opens Settings again. */
    async function offAnsweredLater(revision: number) {
      await show({ autoReload: reloadOn() });
      const off = hold('change');
      answered = revision;
      await flip();
      await act(async () => root.render(null));
      held.change = null;
      await act(async () => root.render(<Card />));
      await press('Edit automatic reload');
      return off;
    }

    it('of two answers, whichever was asked for last', async () => {
      const off = await offAnsweredLater(43);
      answered = 42;
      skipped = true;
      await type('When balance is below', '5');
      await press('Save changes');
      expect(reloadSwitch()!.checked).toBe(true);
      await off();
      expect(reloadSwitch()!.checked).toBe(false);
    });

    it('of two answers, also when it was turned on by the higher one', async () => {
      const off = await offAnsweredLater(42);
      answered = 43;
      skipped = true;
      await type('When balance is below', '5');
      await press('Save changes');
      await off();
      expect(isOn()).toEqual([true, false]);
    });

    /** Turns it off, and opens Settings again where it is off at `read`, before the answer. */
    async function offAnsweredAfterReopening(revision: number, read: number) {
      await show({ autoReload: reloadOn() });
      const off = hold('change');
      answered = revision;
      await flip();
      await act(async () => root.render(null));
      held.change = null;
      service = account({ autoReload: reload({ revision: read }) });
      await act(async () => root.render(<Card />));
      await flip();
      return off;
    }

    it('but only what was read can be agreed to', async () => {
      const off = await offAnsweredAfterReopening(45, 43);
      skipped = true;
      await off();
      await press('Turn on');
      expect(changes().at(-1)![1]).toMatchObject({ enabled: true, revision: 43 });
    });

    it('and one that is no higher takes no notice away', async () => {
      const off = await offAnsweredAfterReopening(42, 42);
      refuse = 'Billing is briefly unavailable.';
      noAnswer = true;
      await press('Turn on');
      refuse = null;
      const shown = notices();
      expect(shown).toHaveLength(1);
      skipped = true;
      await off();
      expect(notices()).toEqual(shown);
      expect(button('Turn off')).toBeTruthy();
    });

    it('without a notice of a try from a lower one that got no answer', async () => {
      const off = await offAnsweredLater(43);
      refuse = 'Billing is briefly unavailable.';
      noAnswer = skipped = true;
      await type('When balance is below', '5');
      await press('Save changes');
      refuse = null;
      await off();
      expect(reloadSwitch()!.checked).toBe(false);
      expect(notices()).toEqual([]);
    });
  });

  it('does not bring back an account that was found to have no billing', async () => {
    await show({ autoReload: reloadOn() });
    await act(async () => root.render(null));
    vi.mocked(backend).mockResolvedValueOnce({ accounts: ['hosted'], billing: [] });
    await act(async () => root.render(<Card />));
    skipped = true;
    await reread();
    expect(host.textContent).toBe('');
  });

  it('offers to turn it off when it got no answer only once Settings was closed', async () => {
    await show();
    await act(async () => reloadSwitch()!.click());
    noAnswer = true;
    refuse = 'Billing didn’t answer.';
    const sent = hold('change');
    await press('Turn on');
    await act(async () => root.render(null));
    await sent();
    skipped = true;
    await act(async () => root.render(<Card />));
    expect(notices()).toEqual(['Automatic reload may be on']);
    expect(button('Turn off')!.disabled).toBe(false);
  });

  it('asks in full until an account it shows from before is read', async () => {
    vi.useFakeTimers();
    await show();
    await act(async () => root.render(null));
    skipped = true;
    await act(async () => root.render(<Card />));
    expect(reloadSwitch()!.checked).toBe(false);
    // Turned on from another computer, while a model here is rate limited.
    skipped = false;
    backedOff = true;
    service = account({ autoReload: reloadOn({ revision: 42 }) });
    await act(async () => vi.advanceTimersByTimeAsync(10 * 60_000));
    expect(reloadSwitch()!.checked).toBe(true);
    // Once it is read, as sparingly as ever.
    vi.mocked(backend).mockClear();
    await act(async () => vi.advanceTimersByTimeAsync(10 * 60_000));
    const reads = vi.mocked(backend).mock.calls.map(([method]) => method);
    expect(new Set(reads)).toEqual(new Set(['provider_billing']));
  });

  it('keeps the way to turn it off through a resync after which it cannot be read', async () => {
    await show({ autoReload: reloadOn() });
    skipped = true;
    const [, resync] = vi
      .mocked(listen)
      .mock.calls.findLast(([event]) => event === 'river-pilot-resync')!;
    await act(async () => resync({ event: '', id: 1, payload: undefined }));
    expect([reloadSwitch()!.checked, reloadSwitch()!.disabled]).toEqual([true, false]);
  });

  it('says why another try was refused, and nothing of the first once it is settled', async () => {
    await leavePending();
    noAnswer = false;
    refuse = 'Billing is currently paused on this account.';
    await press('Turn on');
    expect(alert()).toBe(refuse);
    expect(notices()).toEqual(['Automatic reload may still turn on']);
    noAnswer = true;
    await press('Turn on');
    expect(alert()).toBeUndefined();
    service = account({ autoReload: reload({ revision: 42 }) });
    await reread();
    expect([alert(), notices()]).toEqual([undefined, []]);
  });

  it('says nothing of a try the service refused, or that never reached it', async () => {
    await show();
    await act(async () => reloadSwitch()!.click());
    refuse = 'Couldn’t reach billing. Check your connection, then try again.';
    const read = hold('read');
    await press('Turn on');
    expect(alert()).toBe(refuse);
    expect(notices()).toEqual([]);
    expect(button('Turn on')!.disabled).toBe(false);
    await read();
    expect([alert(), notices()]).toEqual([refuse, []]);
  });

  it('offers to turn it off at once, while the account is still being read', async () => {
    await show();
    await act(async () => reloadSwitch()!.click());
    noAnswer = true;
    refuse = 'Billing didn’t answer.';
    const read = hold('read');
    await press('Turn on');
    refuse = null;
    expect(button('Turn off')!.disabled).toBe(false);
    await press('Turn off');
    expect(changes().at(-1)![1]).toEqual(off);
    expect(notices()).toEqual([]);
    await read();
    expect(notices()).toEqual([]);
  });

  const low = { ...account().credits, balanceMicroUsd: usd(7.4) };
  const tick = () =>
    act(async () => host.querySelector<HTMLInputElement>('.billing-now input')!.click());
  it('agrees to what is shown, and anew to what it has become, with the charge', async () => {
    await show({ credits: low });
    await act(async () => reloadSwitch()!.click());
    await tick();
    service = account({ credits: low, autoReload: reload({ revision: 42 }) });
    refuse = 'Automatic reload or its card has changed since you opened this.';
    await press('Turn on and add $25 now');
    expect(alert()).toBe(refuse);
    expect(notices()).toEqual([]);
    expect(host.querySelector<HTMLInputElement>('.billing-now input')!.checked).toBe(false);
    refuse = null;
    await tick();
    await press('Turn on and add $25 now');
    expect(changes()).toEqual([
      sent({ chargeImmediately: true }),
      sent({ chargeImmediately: true, revision: 42 }),
    ]);
  });

  it('can only be turned off where the service gives no revision', async () => {
    await show({ autoReload: reload({ revision: null }) });
    expect(section('Automatic reload')).toBeNull();
    service = account({ autoReload: reloadOn({ revision: null }) });
    await reread();
    expect([reloadSwitch()!.checked, reloadSwitch()!.disabled]).toEqual([true, false]);
    // What it does is still said.
    expect(section('Automatic reload')!.textContent).toContain(
      'Adds $25 when your balance drops below $10.',
    );
    expect(section('Automatic reload')!.querySelector('button')).toBeNull();
    await act(async () => reloadSwitch()!.click());
    expect(changes()).toEqual([['provider_billing_set_auto_reload', off]]);
  });

  it('cannot charge again until it is known what became of the first try', async () => {
    await show({ credits: low });
    await act(async () => reloadSwitch()!.click());
    await tick();
    noAnswer = true;
    refuse = 'Billing didn’t answer.';
    skipped = true;
    await press('Turn on and add $25 now');
    expect(button('Turn on and add $25 now')!.disabled).toBe(true);
    await press('Cancel');
    expect(reloadSwitch()!.disabled).toBe(true);
    skipped = false;
    await reread();
    await act(async () => reloadSwitch()!.click());
    // It is agreed to anew.
    expect(host.querySelector<HTMLInputElement>('.billing-now input')!.checked).toBe(false);
    expect(button('Turn on')!.disabled).toBe(false);
    expect(changes()).toHaveLength(1);
  });

  it.each([
    ['soon after a reload', 0],
    ['before a refused card is tried again', 1],
  ])('offers no charge now %s, and says when the first can be', async (_, consecutiveFailures) => {
    const waiting = (nextAttemptAtMs: number) =>
      account({ credits: low, autoReload: reload({ consecutiveFailures, nextAttemptAtMs }) });
    await show(waiting(Date.now() + 60_000));
    await act(async () => reloadSwitch()!.click());
    expect(host.querySelector('.billing-now input')).toBeNull();
    expect(host.querySelector('.billing-now')!.textContent).toMatch(
      /the first charge will be the next time you use credits after .*\d:\d\d [AP]M\.$/,
    );
    expect(button('Turn on')!.disabled).toBe(false);
    service = waiting(Date.now() - 1);
    await reread();
    expect(host.querySelector('.billing-now input')).not.toBeNull();
    expect(host.textContent).toContain('the next time you use credits.');
    await tick();
    expect(button('Turn on and add $25 now')).toBeDefined();
    service = waiting(Date.now() + 60_000);
    await reread();
    expect(button('Turn on')).toBeDefined();
    expect(host.textContent).not.toContain('charged $25 (plus applicable tax) now');
  });

  // The service then forgets the wait: the next use can charge today.
  it.each<[string, Partial<BillingAutoReload>, [string, string] | null, boolean]>([
    ['nothing changes', {}, null, true],
    ['the limit is raised', {}, ['Monthly spend limit', '200'], false],
    ['the limit is lowered', {}, ['Monthly spend limit', '60'], true],
    ['the amount is lowered', {}, ['Add', '20'], false],
    ['the amount is raised', {}, ['Add', '30'], true],
    [
      'the limit is raised after a refused card',
      { consecutiveFailures: 1 },
      ['Monthly spend limit', '200'],
      true,
    ],
    ['a refund had turned it off', { pausedReason: 'refunded' }, null, false],
  ])('says when the first charge can be if %s', async (_, change, edit, waits) => {
    await show({
      credits: low,
      autoReload: reload({
        thresholdMicroUsd: usd(10),
        reloadAmountMicroUsd: usd(25),
        nextAttemptAtMs: Date.now() + 20 * 86_400_000,
        ...change,
      }),
    });
    await act(async () => reloadSwitch()!.click());
    if (edit) await type(...edit);
    const says = host.querySelector('.billing-now')!;
    expect(says.querySelector('input')).toBeNull();
    expect(says.textContent).toMatch(
      waits ? /the next time you use credits after / : /the next time you use credits\.$/,
    );
  });

  it('closes the form, with no refusal, when turning it on went through all the same', async () => {
    await show();
    await act(async () => reloadSwitch()!.click());
    noAnswer = true;
    refuse = 'Billing didn’t answer.';
    service = account({ autoReload: reloadOn() });
    const read = hold('read');
    await press('Turn on');
    // Until the account is read, another try could charge twice.
    expect(button('Turn on')!.disabled).toBe(true);
    expect(notices()).toEqual(['Automatic reload may be on']);
    expect(host.textContent).toContain('Checking whether your change went through…');
    await read();
    expect(reloadSwitch()!.checked).toBe(true);
    expect(host.querySelector('fieldset')).toBeNull();
    expect(alert()).toBeUndefined();
  });

  it('closes the form that changes it when it was turned off elsewhere', async () => {
    await show({ autoReload: reloadOn() });
    await press('Edit automatic reload');
    expect(button('Save changes')).toBeDefined();
    service = account({ autoReload: reloadOn({ enabled: false }) });
    await reread();
    expect(host.querySelector('fieldset')).toBeNull();
    expect(changes()).toEqual([]);
  });

  describe('that could not be turned off says so', () => {
    const REASON = 'The service said no.';
    const FAILED = `${STILL_ON} ${REASON}`;
    const said = () =>
      [...section('Automatic reload')!.querySelectorAll('[role="alert"]')].map(
        (item) => item.textContent,
      );
    async function failToTurnOff() {
      refuse = REASON;
      await act(async () => reloadSwitch()!.click());
      expect(said()).toEqual([FAILED]);
      refuse = null;
    }

    it('though a limit sent before it is refused after it', async () => {
      await show({ spendLimit: limit(100), autoReload: reloadOn() });
      await press('Edit monthly spend limit');
      await type('Monthly limit', '50');
      const saved = hold('change');
      await press('Save limit');
      held.change = null;
      await failToTurnOff();
      refuse = 'The limit was refused.';
      await saved();
      expect(section('Monthly spend limit')!.textContent).toContain(refuse);
      expect(said()).toEqual([FAILED]);
    });

    it('though a limit is saved after it', async () => {
      await show({ spendLimit: limit(100), autoReload: reloadOn() });
      await failToTurnOff();
      await press('Edit monthly spend limit');
      await type('Monthly limit', '50');
      service = account({ spendLimit: limit(50), autoReload: reloadOn() });
      await press('Save limit');
      expect(section('Change the limit')).toBeNull();
      expect(said()).toEqual([FAILED]);
    });

    it('though it is edited after it, refused, cancelled or taken', async () => {
      await show({ autoReload: reloadOn() });
      await failToTurnOff();
      await press('Edit automatic reload');
      await type('Add', '30');
      refuse = 'The edit was refused.';
      await press('Save changes');
      expect(said()).toEqual([FAILED, refuse]);
      await press('Cancel');
      expect(said()).toEqual([FAILED]);
      refuse = null;
      await press('Edit automatic reload');
      await type('Add', '30');
      service = account({ autoReload: reloadOn({ reloadAmountMicroUsd: usd(30), revision: 42 }) });
      await press('Save changes');
      expect(section('Set up automatic reload')).toBeNull();
      expect(said()).toEqual([FAILED]);
    });

    it('without calling it on where no answer came, though it is on when read', async () => {
      await show({ autoReload: reloadOn() });
      noAnswer = true;
      refuse = 'Billing didn’t answer.';
      await act(async () => reloadSwitch()!.click());
      expect(said()).toEqual([`${MAYBE_ON} ${refuse}`]);
      await reread();
      expect(said()).toEqual([`${MAYBE_ON} ${refuse}`]);
    });

    it('without calling it on where that was not known before', async () => {
      await show();
      await act(async () => reloadSwitch()!.click());
      noAnswer = true;
      refuse = 'Billing didn’t answer.';
      await press('Turn on');
      noAnswer = false;
      refuse = REASON;
      await press('Turn off');
      expect(said()).toContain(`${MAYBE_ON} ${REASON}`);
    });

    const reopen = async () => {
      await act(async () => root.render(null));
      await act(async () => root.render(<Card />));
    };

    it('though Settings is closed and opened again, read or not', async () => {
      await show({ autoReload: reloadOn() });
      await failToTurnOff();
      await reopen();
      expect(said()).toEqual([FAILED]);
      skipped = true;
      await reopen();
      expect(said()).toEqual([FAILED]);
    });

    it.each([false, true])(
      'though it fails while Settings is closed, and is not read after (%s)',
      async (unread) => {
        await show({ autoReload: reloadOn() });
        refuse = REASON;
        const off = hold('change');
        await act(async () => reloadSwitch()!.click());
        await act(async () => root.render(null));
        await off();
        skipped = unread;
        await act(async () => root.render(<Card />));
        expect(said()).toEqual([FAILED]);
      },
    );

    it('to nobody who signs in after', async () => {
      await show({ autoReload: reloadOn() });
      await failToTurnOff();
      service = account({ signIn: 8, autoReload: reloadOn() });
      await reopen();
      expect(said()).toEqual([]);
    });

    it('again when it fails again, and not while that is on its way', async () => {
      await show({ autoReload: reloadOn() });
      await failToTurnOff();
      refuse = REASON;
      const off = hold('change');
      await act(async () => reloadSwitch()!.click());
      expect(said()).toEqual([]);
      await off();
      expect(said()).toEqual([FAILED]);
    });

    it('until the account has it off, also while the controls are closed', async () => {
      await show({ autoReload: reloadOn() });
      await failToTurnOff();
      const off = reloadOn({ enabled: false, revision: 42 });
      service = account({ billingControlsEnabled: false, autoReload: off });
      await reread();
      service = account({ autoReload: reloadOn({ revision: 43 }) });
      await reread();
      expect(reloadSwitch()!.checked).toBe(true);
      expect(said()).toEqual([]);
    });

    it('though an older try, answered after it, had worked', async () => {
      await show({ autoReload: reloadOn() });
      answered = 42;
      const first = hold('change');
      await act(async () => reloadSwitch()!.click());
      await reopen();
      service = account({ autoReload: reloadOn({ revision: 43 }) });
      await reread();
      held.change = null;
      refuse = REASON;
      await act(async () => reloadSwitch()!.click());
      // The older one may still turn it off.
      expect(said()).toEqual([`${MAYBE_ON} ${REASON}`]);
      refuse = null;
      await first();
      expect(reloadSwitch()!.checked).toBe(true);
      expect(said()).toEqual([FAILED]);
    });

    it('though an edit sent after it was taken before it failed', async () => {
      await show({ autoReload: reloadOn() });
      const off = hold('change');
      await act(async () => reloadSwitch()!.click());
      await reopen();
      held.change = null;
      answered = 42;
      await press('Edit automatic reload');
      await type('Add', '30');
      service = account({ autoReload: reloadOn({ reloadAmountMicroUsd: usd(30), revision: 42 }) });
      await press('Save changes');
      expect(said()).toEqual([]);
      refuse = REASON;
      await off();
      expect(said()).toEqual([FAILED]);
    });

    it('though a read from before it, which found it off, arrives after it failed', async () => {
      await show({ autoReload: reloadOn() });
      const arrive = hold('read');
      service = account({ autoReload: reloadOn({ enabled: false, revision: 42 }) });
      await reread0();
      held.read = null;
      service = account({ autoReload: reloadOn({ revision: 43 }) });
      await failToTurnOff();
      await arrive();
      expect(reloadSwitch()!.checked).toBe(true);
      expect(said()).toEqual([FAILED]);
    });

    it('not once an older try is answered and it shows as off, though that cannot be read', async () => {
      await show({ autoReload: reloadOn() });
      answered = 42;
      const first = hold('change');
      await act(async () => reloadSwitch()!.click());
      await reopen();
      held.change = null;
      refuse = REASON;
      await act(async () => reloadSwitch()!.click());
      expect(said()).toEqual([`${MAYBE_ON} ${REASON}`]);
      refuse = null;
      skipped = true;
      await first();
      expect(reloadSwitch()!.checked).toBe(false);
      expect(said()).toEqual([]);
    });

    it('without calling it on while another try is on its way, though nothing is read', async () => {
      await show({ autoReload: reloadOn() });
      await failToTurnOff();
      hold('change');
      await act(async () => reloadSwitch()!.click());
      skipped = true;
      await reopen();
      expect(said()).toEqual([`${MAYBE_ON} ${REASON}`]);
    });

    it('without calling it on where a try before it got no answer', async () => {
      await show({ autoReload: reloadOn() });
      noAnswer = true;
      refuse = 'Billing didn’t answer.';
      await act(async () => reloadSwitch()!.click());
      noAnswer = false;
      refuse = REASON;
      await act(async () => reloadSwitch()!.click());
      expect(said()).toEqual([`${MAYBE_ON} ${REASON}`]);
    });

    it('not when a later one worked, and it was turned on again since', async () => {
      await show({ autoReload: reloadOn() });
      const first = hold('change');
      await act(async () => reloadSwitch()!.click());
      await reopen();
      held.change = null;
      service = account({ autoReload: reloadOn({ enabled: false, revision: 42 }) });
      await act(async () => reloadSwitch()!.click());
      service = account({ autoReload: reloadOn({ revision: 43 }) });
      await reread();
      refuse = REASON;
      await first();
      expect(reloadSwitch()!.checked).toBe(true);
      expect(said()).toEqual([]);
    });

    it('not where the account had it off before the answer was lost', async () => {
      await show({ autoReload: reloadOn() });
      const off = hold('change');
      await act(async () => reloadSwitch()!.click());
      service = account({ autoReload: reloadOn({ enabled: false, revision: 42 }) });
      await reread();
      noAnswer = skipped = true;
      refuse = 'Billing didn’t answer.';
      await off();
      expect(reloadSwitch()!.checked).toBe(false);
      expect(said()).toEqual([]);
    });

    it('until a refund request turns it off', async () => {
      await show({ autoReload: reloadOn() });
      await failToTurnOff();
      skipped = true;
      await press('Request a refund');
      await press('Send request');
      expect(reloadSwitch()!.checked).toBe(false);
      expect(said()).toEqual([]);
      // Nobody read that before it was turned on again elsewhere.
      skipped = false;
      service = account({ autoReload: reloadOn({ revision: 43 }) });
      await reread();
      expect(reloadSwitch()!.checked).toBe(true);
      expect(said()).toEqual([]);
    });

    it('until it is turned off', async () => {
      await show({ autoReload: reloadOn() });
      await failToTurnOff();
      refuse = 'It failed again.';
      await act(async () => reloadSwitch()!.click());
      expect(said()).toEqual([`${STILL_ON} ${refuse}`]);
      refuse = null;
      // Its answer is enough: the account cannot be read.
      skipped = true;
      await act(async () => reloadSwitch()!.click());
      expect(reloadSwitch()!.checked).toBe(false);
      expect(said()).toEqual([]);
    });

    it('until it is turned off, though it was turned on again elsewhere since', async () => {
      await show({ autoReload: reloadOn() });
      await failToTurnOff();
      answered = 42;
      const off = hold('change');
      await act(async () => reloadSwitch()!.click());
      service = account({ autoReload: reloadOn({ revision: 43 }) });
      await reread();
      await off();
      expect(reloadSwitch()!.checked).toBe(true);
      expect(said()).toEqual([]);
    });

    it('until the account has it off, and not once it is on again', async () => {
      await show({ autoReload: reloadOn() });
      await failToTurnOff();
      service = account({ autoReload: null });
      await reread();
      service = account({ autoReload: reloadOn() });
      await reread();
      expect(said()).toEqual([FAILED]);
      service = account({ autoReload: reloadOn({ enabled: false, revision: 42 }) });
      await reread();
      expect(said()).toEqual([]);
      service = account({ autoReload: reloadOn({ revision: 43 }) });
      await reread();
      expect(said()).toEqual([]);
    });
  });

  it('can be turned off, and tried again, as soon as anything else is refused', async () => {
    await show({ autoReload: reloadOn() });
    await press('Edit automatic reload');
    refuse = 'Billing is briefly unavailable. Try again in a few minutes.';
    hold('read');
    await type('When balance is below', '5');
    await press('Save changes');
    expect(alert()).toBe(refuse);
    expect(host.querySelector<HTMLFieldSetElement>('fieldset')!.disabled).toBe(false);
    expect(reloadSwitch()!.disabled).toBe(false);
    await act(async () => reloadSwitch()!.click());
    expect(alert()).toBe(`${STILL_ON} ${refuse}`);
    expect([reloadSwitch()!.checked, reloadSwitch()!.disabled]).toEqual([true, false]);
  });

  it('shows all it was turned on with, and nothing of why it was off before', async () => {
    await show({ autoReload: reload({ pausedReason: 'dispute' }) });
    expect(notices()).toEqual(['Automatic reload is off']);
    await act(async () => reloadSwitch()!.click());
    await type('Monthly spend limit', '200');
    skipped = true;
    await press('Turn on');
    expect(section('Monthly spend limit')!.textContent).toContain('$200/month');
    // The next key press must not turn it off.
    expect(document.activeElement).toBe(button('Edit automatic reload'));
    await act(async () => reloadSwitch()!.click());
    expect(notices()).toEqual([]);
  });

  it('leaves the limit form locked while it is turned off beside it', async () => {
    await show({ autoReload: reloadOn() });
    await press('Edit monthly spend limit');
    await type('Monthly limit', '50');
    const saved = hold('change');
    await press('Save limit');
    const turned = hold('change');
    await act(async () => reloadSwitch()!.click());
    await turned();
    expect(host.querySelector<HTMLFieldSetElement>('fieldset')!.disabled).toBe(true);
    await saved();
    expect(host.querySelector('fieldset')).toBeNull();
  });

  const otherCard = reload({
    card: { brand: 'visa', last4: '1881', expMonth: 1, expYear: 2033 },
  });

  it('reads the card again before anyone can agree to have it charged', async () => {
    await show();
    service = account({ autoReload: otherCard });
    const read = hold('read');
    await act(async () => reloadSwitch()!.click());
    expect(button('Checking your card…')!.disabled).toBe(true);
    await read();
    expect(consent()).toContain('Visa ···· 1881');
    expect(button('Turn on')!.disabled).toBe(false);
  });

  it('cannot be agreed to with a card that could not be checked', async () => {
    await show();
    service = account({ autoReload: otherCard });
    skipped = true;
    await act(async () => reloadSwitch()!.click());
    expect(button('Turn on')!.disabled).toBe(true);
    expect(section('Automatic reload')!.textContent).toContain(
      'Your card couldn’t be checked just now. Refresh, then try again.',
    );
    skipped = false;
    await reread();
    expect(consent()).toContain('Visa ···· 1881');
    expect(button('Turn on')!.disabled).toBe(false);
    expect(host.textContent).not.toContain('couldn’t be checked');
  });

  it('takes the tick back when the card is another', async () => {
    const low = { ...account().credits, balanceMicroUsd: usd(7.4) };
    await show({ credits: low });
    await act(async () => reloadSwitch()!.click());
    await act(async () => host.querySelector<HTMLInputElement>('.billing-now input')!.click());
    expect(button('Turn on and add $25 now')).toBeDefined();
    service = account({ credits: low, autoReload: otherCard });
    await reread();
    expect(consent()).toContain('Visa ···· 1881');
    expect(button('Turn on')).toBeDefined();
  });

  it('offers no charge now while a reload is under way', async () => {
    await show({
      credits: { ...account().credits, balanceMicroUsd: usd(7.4) },
      autoReload: reload({ inFlightReload: true, reloadAmountMicroUsd: usd(25) }),
    });
    await act(async () => reloadSwitch()!.click());
    expect(host.textContent).not.toMatch(/Add \$25 now|first charge/);
    expect(button('Turn on')!.disabled).toBe(false);
  });

  it('cannot be agreed to while something else is on its way', async () => {
    await show();
    await act(async () => reloadSwitch()!.click());
    const release = hold('change');
    await press('Manage billing…');
    expect(button('Turn on')!.disabled).toBe(true);
    await release();
    expect(button('Turn on')!.disabled).toBe(false);
  });

  it.each([
    ['the country is blocked', { billingCountryGate: BLOCKED }],
    ['its card is gone', { autoReload: reload({ card: null }) }],
    ['a card has failed', { autoReload: reload({ pausedReason: 'payment_failed' }) }],
    ['it is no longer offered', { autoReload: reload({ eligible: false }) }],
    ['the controls close', { billingControlsEnabled: false }],
  ])('closes its form, for good, when %s', async (_, now) => {
    await show();
    await act(async () => reloadSwitch()!.click());
    service = account(now);
    await reread();
    expect(host.querySelector('fieldset')).toBeNull();
    service = account();
    await reread();
    expect(host.querySelector('fieldset')).toBeNull();
    expect(changes()).toEqual([]);
  });

  it('closes the form that changes it when the controls close, and keeps the switch', async () => {
    await show({ autoReload: reloadOn() });
    await press('Edit automatic reload');
    // Already on: a low balance is reloaded by the next use, and is not asked about here.
    await type('When balance is below', '50');
    expect(host.querySelector('.billing-now')).toBeNull();
    service = account({
      billingControlsEnabled: false,
      autoReload: reloadOn({ consecutiveFailures: 1 }),
    });
    await reread();
    const shown = section('Automatic reload')!;
    expect(shown.querySelectorAll('button, fieldset, .billing-attention')).toHaveLength(0);
    expect([reloadSwitch()!.checked, reloadSwitch()!.disabled]).toEqual([true, false]);
    expect(document.activeElement).not.toBe(reloadSwitch());
  });

  it('shows a reload still under way once the controls have closed, and no way back on', async () => {
    await show({
      billingControlsEnabled: false,
      billingCountryGate: BLOCKED,
      autoReload: reloadOn({
        enabled: false,
        inFlightReload: true,
        pausedReason: 'payment_failed',
        consecutiveFailures: 3,
      }),
    });
    const shown = section('Automatic reload')!;
    expect(shown.textContent).not.toContain(NOT_SOLD);
    expect(shown.textContent).toContain('had already started and may still go through');
    expect(shown.textContent).not.toMatch(/declined|card|turn automatic reload back on/i);
    expect(shown.querySelector('button')).toBeNull();
    expect(reloadSwitch()!.disabled).toBe(true);
  });

  it('can be turned off while something else is on its way, and nothing else can start', async () => {
    await show({ autoReload: reloadOn() });
    const release = hold('change');
    await press('Manage billing…');
    expect(button('Edit automatic reload')!.disabled).toBe(true);
    expect(button('Edit monthly spend limit')!.disabled).toBe(true);
    expect(reloadSwitch()!.disabled).toBe(false);
    await act(async () => reloadSwitch()!.click());
    expect(reloadSwitch()!.disabled).toBe(true);
    service = account({ autoReload: reloadOn({ enabled: false }) });
    await release();
    expect(changes().at(-1)).toEqual([
      'provider_billing_set_auto_reload',
      { account: 'hosted', signIn: 7, enabled: false },
    ]);
    expect(reloadSwitch()!.checked).toBe(false);
  });

  it('gives the focus back to what opened the form, never to a switch that is on', async () => {
    await show();
    await act(async () => reloadSwitch()!.click());
    await press('Cancel');
    expect(document.activeElement).toBe(reloadSwitch());
    service = account({ autoReload: reloadOn() });
    await reread();
    await press('Edit automatic reload');
    await press('Cancel');
    expect(document.activeElement).toBe(button('Edit automatic reload'));
  });

  it('gives the focus to the switch once it is off, though not while it is on', async () => {
    await show({ autoReload: reloadOn() });
    await press('Edit automatic reload');
    service = account({ autoReload: reloadOn({ enabled: false }) });
    await act(async () => reloadSwitch()!.click());
    expect(reloadSwitch()!.checked).toBe(false);
    expect(document.activeElement).toBe(reloadSwitch());
    await act(async () => reloadSwitch()!.click());
    // On after all, with nothing left to edit.
    service = account({ autoReload: reloadOn({ eligible: false }) });
    await reread();
    expect(host.querySelector('fieldset')).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it('gives no focus late, nor takes it from elsewhere', async () => {
    await show({ autoReload: reloadOn() });
    await press('Edit automatic reload');
    service = account({ autoReload: reloadOn(), billingCountryGate: BLOCKED });
    await reread();
    service = account({ autoReload: reloadOn() });
    await reread();
    expect(button('Edit automatic reload')!.disabled).toBe(false);
    expect(document.activeElement).toBe(document.body);
    await press('Edit automatic reload');
    const elsewhere = document.createElement('input');
    host.after(elsewhere);
    await act(async () => elsewhere.focus());
    await press('Cancel');
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
  });

  const before = (amount: number, below = 10) =>
    reload({ thresholdMicroUsd: usd(below), reloadAmountMicroUsd: usd(amount) });
  const within = (least: number, most: number): BillingAutoReload['limits'] => ({
    minThresholdMicroUsd: usd(1),
    minReloadMicroUsd: usd(least),
    maxReloadMicroUsd: usd(most),
  });
  const amounts = () =>
    ['When balance is below', 'Add', 'Monthly spend limit'].map((label) => field(label).value);
  it.each<[string, Partial<ProviderBillingSnapshot>, string[]]>([
    ['a limit below the usual reload', { spendLimit: limit(20) }, ['10', '20', '20']],
    [
      'a limit lowered since below the last reload',
      { spendLimit: limit(20), autoReload: before(50) },
      ['10', '20', '20'],
    ],
    [
      'a last reload above the usual limit, and none set',
      { spendLimit: limit(null), autoReload: before(150) },
      ['10', '150', '150'],
    ],
    [
      'a last reload above what is taken now',
      {
        spendLimit: limit(1000),
        autoReload: { ...before(400, 300), limits: within(10, 200) },
      },
      ['200', '200', '1000'],
    ],
    [
      'a smallest reload above the usual one',
      {
        spendLimit: limit(null),
        autoReload: reload({ limits: within(50, 500) }),
      },
      ['10', '50', '100'],
    ],
  ])('opens with amounts that can be agreed to, with %s', async (_case, change, shown) => {
    await show(change);
    await act(async () => reloadSwitch()!.click());
    const form = section('Set up automatic reload')!;
    expect(form.querySelector('[role="alert"]')?.textContent).toBeUndefined();
    expect(form.querySelector('[aria-invalid]')).toBeNull();
    expect(amounts()).toEqual(shown);
    expect(button('Turn on')!.disabled).toBe(false);
  });

  it.each([
    ['smaller', within(50, 500), 'Enter a reload from $50 to $500.'],
    ['larger', within(10, 20), 'Enter a reload from $10 to $20.'],
  ])('shows a reload that is on as it is, though it is %s than is taken now', async (...of) => {
    const [, limits, error] = of;
    await show({ spendLimit: limit(100), autoReload: reloadOn({ limits }) });
    await press('Edit automatic reload');
    expect(amounts()).toEqual(['10', '25', '100']);
    expect(section('Set up automatic reload')!.querySelector('[role="alert"]')!.textContent).toBe(
      error,
    );
    expect(button('Save changes')!.disabled).toBe(true);
  });

  it('follows a limit lowered elsewhere, but keeps what was typed', async () => {
    await show({ spendLimit: limit(100) });
    // Opening the form reads the account again, for the card.
    service = account({ spendLimit: limit(20) });
    await act(async () => reloadSwitch()!.click());
    expect(amounts()).toEqual(['10', '20', '20']);
    await type('Add', '15');
    service = account({ spendLimit: limit(30) });
    await reread();
    expect(amounts()).toEqual(['10', '15', '30']);
    await press('Turn on');
    expect(changes().at(-1)![1]).toMatchObject({
      reloadAmountMicroUsd: usd(15),
      monthlyLimitMicroUsd: usd(30),
    });
  });

  it('ties what is agreed to, or wrong, to the control it is about', async () => {
    await show({ credits: { ...account().credits, balanceMicroUsd: usd(7.4) } });
    await act(async () => reloadSwitch()!.click());
    const described = (item: Element) =>
      (item.getAttribute('aria-describedby') ?? '')
        .split(' ')
        .map((id) => document.getElementById(id)?.textContent ?? '')
        .join(' ');
    expect(described(button('Turn on')!)).toContain('automatically charges $25');
    expect(described(button('Turn on')!)).toContain('the first charge will be');
    await type('When balance is below', '5');
    for (const id of button('Turn on')!.getAttribute('aria-describedby')!.split(' '))
      expect(document.getElementById(id), id).not.toBeNull();
    await type('When balance is below', '10');
    await type('Add', '9');
    expect(field('Add').getAttribute('aria-invalid')).toBe('true');
    expect(described(field('Add'))).toBe('Enter a reload from $10 to $500.');
    expect(field('When balance is below').hasAttribute('aria-invalid')).toBe(false);
    await type('Add', '25');
    await type('Monthly spend limit', '1000001');
    expect(described(field('Monthly spend limit'))).toContain('at most $1,000,000');
  });

  it('is not set up while the limit cannot be read, which is not the same as none', async () => {
    await show({ spendLimit: limit(20) });
    await act(async () => reloadSwitch()!.click());
    expect(section('Set up automatic reload')).not.toBeNull();
    service = account({ spendLimit: null });
    await reread();
    expect(section('Set up automatic reload')).toBeNull();
    expect(reloadSwitch()!.disabled).toBe(true);
  });

  it.each([{ thresholdMicroUsd: null }, { reloadAmountMicroUsd: null }])(
    'is not edited while what is running cannot be read (%o), only turned off',
    async (unread) => {
      await show({ autoReload: reloadOn() });
      await press('Edit automatic reload');
      service = account({ autoReload: reloadOn(unread) });
      await reread();
      expect(section('Set up automatic reload')).toBeNull();
      expect(button('Edit automatic reload')!.disabled).toBe(true);
      expect(reloadSwitch()!.disabled).toBe(false);
    },
  );

  it('is saved only once something in it differs', async () => {
    await show({ autoReload: reloadOn() });
    await press('Edit automatic reload');
    expect(button('Save changes')!.disabled).toBe(true);
    await type('Add', '30');
    expect(button('Save changes')!.disabled).toBe(false);
    await type('Add', '25.00');
    expect(button('Save changes')!.disabled).toBe(true);
  });

  it('closes its form once the account has the change whose answer was lost', async () => {
    await show({ autoReload: reloadOn() });
    await press('Edit automatic reload');
    await type('Add', '30');
    noAnswer = true;
    refuse = 'Billing didn’t answer. Try again in a few minutes.';
    await press('Save changes');
    expect(section('Set up automatic reload')).not.toBeNull();
    service = account({ autoReload: reloadOn({ reloadAmountMicroUsd: usd(30), revision: 42 }) });
    await reread();
    expect(section('Set up automatic reload')).toBeNull();
    expect(alert()).toBeUndefined();
  });

  it('marks both amounts when a reload is more than the limit, whichever was typed', async () => {
    await show({ spendLimit: limit(100) });
    await act(async () => reloadSwitch()!.click());
    const marked = () =>
      ['When balance is below', 'Add', 'Monthly spend limit'].filter((label) => {
        const input = field(label);
        const told = document.getElementById(input.getAttribute('aria-describedby') ?? '');
        return (
          input.getAttribute('aria-invalid') === 'true' && told?.getAttribute('role') === 'alert'
        );
      });
    await type('Add', '150');
    expect(marked()).toEqual(['Add', 'Monthly spend limit']);
    expect(host.querySelectorAll('fieldset [role="alert"]')).toHaveLength(1);
    await type('Monthly spend limit', '150');
    expect(marked()).toEqual([]);
    await type('Monthly spend limit', '149');
    expect(marked()).toEqual(['Add', 'Monthly spend limit']);
    // With no amount in it, only the limit is wrong.
    await type('Monthly spend limit', '');
    expect(marked()).toEqual(['Monthly spend limit']);
  });

  it('agrees to the amounts typed, within what the service takes', async () => {
    await show();
    await act(async () => reloadSwitch()!.click());
    for (const [label, bad, good] of [
      ['When balance is below', '0.99', '20'],
      ['Add', '501', '40'],
      ['Monthly spend limit', '39', '200'],
    ]) {
      await type(label, bad);
      expect(button('Turn on')!.disabled).toBe(true);
      expect(host.querySelector('.billing-consent')).toBeNull();
      await type(label, good);
    }
    expect(consent()).toMatch(/below \$20, .* charges \$40, .* limit of \$200\./);
    await press('Turn on');
    expect(changes()).toEqual([
      sent({
        thresholdMicroUsd: usd(20),
        reloadAmountMicroUsd: usd(40),
        monthlyLimitMicroUsd: usd(200),
      }),
    ]);
  });

  it('stays off, with its form open, when the service refuses', async () => {
    await show();
    await act(async () => reloadSwitch()!.click());
    refuse = 'Automatic reload isn’t available for this account.';
    await press('Turn on');
    expect(alert()).toBe(refuse);
    expect(reloadSwitch()!.checked).toBe(false);
    expect(host.querySelector('.billing-consent')).not.toBeNull();
  });

  it('turns off in one step and says when a reload had already started', async () => {
    await show({ autoReload: reloadOn() });
    service = account({ autoReload: reloadOn({ enabled: false, inFlightReload: true }) });
    await act(async () => reloadSwitch()!.click());
    expect(changes()).toEqual([
      ['provider_billing_set_auto_reload', { account: 'hosted', signIn: 7, enabled: false }],
    ]);
    expect(section('Automatic reload')!.textContent).toContain(
      'Automatic reload is off. A reload had already started and may still go through.',
    );
  });

  it('needs a card first, saved on a page that charges nothing', async () => {
    await show({ autoReload: reload({ card: null }) });
    expect(reloadSwitch()!.disabled).toBe(true);
    await press('Add card…');
    expect(changes()).toEqual([
      ['provider_billing_auto_reload_setup', { account: 'hosted', signIn: 7 }],
    ]);
    expect(openWebUrl).toHaveBeenCalledWith('https://checkout.example.com/setup/1');
    expect(host.textContent).toContain('Click Refresh once your card is saved.');
  });

  it.each([
    ['payment_failed', 'Your card was declined', 'Update card…'],
    ['authentication_required', 'Your bank wants you to confirm this card', 'Confirm card…'],
    ['card_removed', 'Your saved card was removed', 'Add card…'],
    ['country_card_not_supported', 'Automatic reload is off', 'Change card…'],
    ['country_address_not_supported', 'Automatic reload is off', 'Enter card again…'],
  ])('says how to fix %s, and waits for a card', async (pausedReason, title, fix) => {
    await show({ autoReload: reload({ pausedReason, consecutiveFailures: 3 }) });
    expect(host.querySelector('.billing-attention strong')!.textContent).toBe(title);
    expect(reloadSwitch()!.disabled).toBe(true);
    await press(fix);
    expect(changes()[0][0]).toBe('provider_billing_auto_reload_setup');
  });

  // The service ends each but the last only when its owner turns it on again.
  it.each([
    ['dispute', false],
    ['account_banned', false],
    ['customer_balance_nonzero', false],
    ['a reason yet to come', false],
    ['needs_reconciliation', true],
  ])('sends %s to support', async (pausedReason, held) => {
    await show({ autoReload: reload({ pausedReason }) });
    expect(section('Automatic reload')!.textContent).toMatch(
      held ? /Contact support to turn it back on/ : /Contact support, then turn it back on/,
    );
    expect(reloadSwitch()!.disabled).toBe(held);
    const link = section('Automatic reload')!.querySelector('a')!;
    expect(link.textContent).toBe('Contact support');
    await act(async () => link.click());
    expect(openWebUrl).toHaveBeenCalledWith('https://example.com/support');
    // Only to a page that is safe to open.
    service = account({ autoReload: reload({ pausedReason }), supportUrl: 'http://example.com' });
    await reread();
    expect(section('Automatic reload')!.querySelector('a')).toBeNull();
    expect(section('Automatic reload')!.textContent).toContain('Contact support');
  });

  it.each(['refunded', 'refund_requested'])('can be turned back on after %s', async (reason) => {
    await show({ autoReload: reloadOn({ enabled: false, pausedReason: reason }) });
    expect(section('Automatic reload')!.textContent).toContain('was turned off when');
    expect(section('Automatic reload')!.textContent).toContain('You can turn it back on');
    expect(reloadSwitch()!.disabled).toBe(false);
    // The service gives the reason to an account that never had it on, too.
    service = account({ autoReload: reload({ pausedReason: reason }) });
    await reread();
    expect(section('Automatic reload')!.textContent).not.toContain('was turned off');
    // Where credits are not sold it cannot be, so nothing says so.
    service = account({
      autoReload: reloadOn({ enabled: false, pausedReason: reason }),
      billingCountryGate: BLOCKED,
    });
    await reread();
    expect(section('Automatic reload')!.textContent).toContain('was turned off when');
    expect(section('Automatic reload')!.textContent).not.toContain('turn it back on');
  });

  it('says a card was refused while it is still to be tried again, and when', async () => {
    const soon = Date.now() + 60_000;
    await show({ autoReload: reloadOn({ consecutiveFailures: 1, nextAttemptAtMs: soon }) });
    expect(notices()).toEqual(['Your card was declined']);
    expect(host.textContent).toMatch(/when you next use credits after .*\d:\d\d [AP]M\./);
    expect(button('Update card…')!.disabled).toBe(false);
    service = account({
      autoReload: reloadOn({ consecutiveFailures: 1, nextAttemptAtMs: Date.now() - 1 }),
    });
    await reread();
    expect(host.textContent).toContain('when you next use credits.');
  });

  it('says a reload is under way', async () => {
    await show({ autoReload: reloadOn({ inFlightReload: true }) });
    expect(section('Automatic reload')!.textContent).toContain('A reload is in progress.');
  });

  it('waits for next month, or a higher limit, once another reload would pass it', async () => {
    await show({ autoReload: reloadOn(), spendLimit: limit(100, 80) });
    expect(section('Automatic reload')!.textContent).toContain('Monthly limit reached');
    expect(section('Automatic reload')!.textContent).toContain('paused until Jun 1 (UTC)');
    await press('Raise limit…');
    expect(field('Monthly limit').value).toBe('100');
    await type('Monthly limit', '150');
    await press('Raise limit…');
    expect(field('Monthly limit').value).toBe('150');
    // Just enough room is enough.
    service = account({ autoReload: reloadOn(), spendLimit: limit(100, 75) });
    await reread();
    expect(notices()).toEqual([]);
  });
});

describe('refunds', () => {
  it('asks for what can be refunded now, until an amount is typed', async () => {
    await show({ refundSummary: refund({ refundableMicroUsd: usd(15) }) });
    await press('Request a refund');
    expect(field('Amount').value).toBe('15.00');
    service = account({ refundSummary: refund({ refundableMicroUsd: usd(12) }) });
    await reread();
    expect(field('Amount').value).toBe('12.00');
    await type('Amount', '5');
    service = account({ refundSummary: refund({ refundableMicroUsd: usd(11) }) });
    await reread();
    expect(field('Amount').value).toBe('5');
    await press('Send request');
    expect(changes().at(-1)![1]).toMatchObject({ requestedMicroUsd: usd(5) });
  });

  it('sends a request, and shows it waiting', async () => {
    await show({ autoReload: reloadOn() });
    await press('Request a refund');
    expect(field('Amount').value).toBe('15.00');
    expect(host.textContent).toContain('including the tax you paid on it');
    expect(host.textContent).toContain('also turns off automatic reload');
    await type('Amount', '15.01');
    expect(button('Send request')!.disabled).toBe(true);
    await type('Amount', '12.5');
    await type('Note (optional)', '  Bought by mistake ');
    service = account({
      refundSummary: refund({
        eligible: false,
        openRequest: { requestedMicroUsd: usd(12.5), createdAtMs: Date.UTC(2032, 4, 20, 12) },
      }),
    });
    await press('Send request');
    expect(changes()).toEqual([
      [
        'provider_billing_request_refund',
        {
          account: 'hosted',
          signIn: 7,
          requestedMicroUsd: usd(12.5),
          note: 'Bought by mistake',
        },
      ],
    ]);
    const prepaid = section('Prepaid credits')!.textContent;
    expect(prepaid).toContain('Refund request pending · $12.50');
    expect(prepaid).toContain('Sent May 20.');
    expect(button('Request a refund')).toBeUndefined();
  });

  const pending = (dollars: number) =>
    refund({
      eligible: false,
      openRequest: { requestedMicroUsd: usd(dollars), createdAtMs: Date.UTC(2032, 4, 20, 12) },
    });
  const result = (status: string, customerMessage: string | null, daysAgo = 2) =>
    refund({
      latestResult: {
        status,
        customerMessage,
        requestedMicroUsd: usd(15),
        resolvedAtMs: Date.now() - daysAgo * 86_400_000,
      },
    });
  it.each([
    // Not how much: the service says only what was asked for.
    [result('resolved', null), /Refund approved on \w{3} \d+\.( |$)/],
    [
      result('resolved', 'You used $3.00 of it.'),
      /Refund approved on \w{3} \d+\. Message from Hosted: You used \$3\.00 of it\./,
    ],
    [
      result('declined', 'It was already returned.'),
      /Refund declined on \w{3} \d+\. Reason: It was already returned\./,
    ],
    [result('declined', null), /Refund declined on \w{3} \d+\. To find out why, contact support\./],
  ])('says how the last one ended', async (refundSummary, words) => {
    await show({ refundSummary });
    expect(section('Prepaid credits')!.textContent).toMatch(words);
    expect(button('Request a refund')).toBeDefined();
  });

  it('links to support where there is something to ask them', async () => {
    const link = () => section('Prepaid credits')!.querySelector('a');
    await show({ refundSummary: result('declined', null) });
    expect(link()!.textContent).toBe('contact support');
    await act(async () => link()!.click());
    expect(openWebUrl).toHaveBeenCalledWith('https://example.com/support');
    service = account({ refundSummary: result('declined', 'It was already returned.') });
    await reread();
    expect(link()).toBeNull();
    service = account({ refundSummary: pending(15) });
    await reread();
    expect(section('Prepaid credits')!.textContent).toContain(
      'To change or cancel the request, contact support.',
    );
    expect(link()!.getAttribute('href')).toBe('https://example.com/support');
  });

  it.each([result('resolved', null, 31), result('expired', null)])(
    'leaves out one too old, or that ended in no way it knows',
    async (refundSummary) => {
      await show({ refundSummary });
      expect(section('Prepaid credits')!.textContent).not.toMatch(/approved|declined/);
    },
  );

  it('shows nothing where the service has refunds switched off', async () => {
    await show({ refundSummary: { ...result('resolved', null), enabled: false } });
    expect(section('Prepaid credits')!.textContent).not.toMatch(/refund/i);
  });

  it('shows the request at once, and automatic reload off with it, though nothing can be read', async () => {
    await show({ autoReload: reloadOn() });
    await press('Request a refund');
    skipped = true;
    await press('Send request');
    expect(section('Prepaid credits')!.textContent).toContain('Refund request pending · $15.00');
    expect(host.querySelector('fieldset')).toBeNull();
    expect(reloadSwitch()!.checked).toBe(false);
    expect(section('Automatic reload')!.textContent).toContain(
      'was turned off when you asked for a refund',
    );
  });

  it('holds its form while it is sent, and nothing else starts', async () => {
    await show();
    await press('Request a refund');
    const release = hold('change');
    await press('Send request');
    expect(host.querySelector<HTMLFieldSetElement>('fieldset')!.disabled).toBe(true);
    expect(button('Sending…')).toBeDefined();
    for (const name of ['Add credits…', 'Edit monthly spend limit', 'Manage billing…'])
      expect(button(name)!.disabled, name).toBe(true);
    await release();
    expect(changes()).toHaveLength(1);
  });

  it('is neither started nor sent while something else is on its way', async () => {
    await show();
    let release = hold('change');
    await press('Manage billing…');
    expect(button('Request a refund')!.disabled).toBe(true);
    await release();
    await press('Request a refund');
    release = hold('change');
    await press('Manage billing…');
    expect(button('Send request')!.disabled).toBe(true);
    await release();
    expect(button('Send request')!.disabled).toBe(false);
  });

  it('keeps what was typed when it is refused, says why, and forgets that on Cancel', async () => {
    await show();
    await press('Request a refund');
    await type('Amount', '5');
    await type('Note (optional)', 'By mistake');
    refuse = 'You’ve sent too many refund requests in the last 30 days. Try again later.';
    hold('read');
    await press('Send request');
    expect(section('Prepaid credits')!.textContent).toContain(refuse);
    expect(host.querySelector<HTMLFieldSetElement>('fieldset')!.disabled).toBe(false);
    expect([field('Amount').value, field('Note (optional)').value]).toEqual(['5', 'By mistake']);
    await press('Cancel');
    expect(alert()).toBeUndefined();
    expect(document.activeElement).toBe(button('Request a refund'));
  });

  it('keeps saying why it was refused once there is nothing left to ask for', async () => {
    const none = refund({ eligible: false, refundableMicroUsd: 0 });
    await show();
    await press('Request a refund');
    refuse = 'Refund requests aren’t available while a payment is disputed.';
    service = account({ refundSummary: none });
    await press('Send request');
    expect(host.querySelector('fieldset')).toBeNull();
    expect(alert()).toBe(refuse);
    // Also with no other reason for the row.
    service = account({
      refundSummary: none,
      credits: { ...neverBought, balanceMicroUsd: 0 },
      paygEligible: false,
      hasBillingHistory: false,
    });
    await reread();
    expect(alert()).toBe(refuse);
  });

  it.each([
    ['with a balance', {}, true],
    [
      'with nothing else in the row',
      { credits: { ...neverBought, balanceMicroUsd: 0 }, paygEligible: false },
      false,
    ],
  ])('says nothing of a refusal once the controls close, %s', async (_, left, row) => {
    await show();
    await press('Request a refund');
    refuse = 'Refund requests aren’t available while a payment is disputed.';
    service = account({ ...left, billingControlsEnabled: false });
    await press('Send request');
    expect(alert()).toBeUndefined();
    expect(host.textContent).not.toMatch(/refund/i);
    expect(section('Prepaid credits') !== null).toBe(row);
  });

  it('shows one that arrives late soon after, and never the old refusal again', async () => {
    vi.useFakeTimers();
    await show();
    await press('Request a refund');
    refuse = 'Billing didn’t answer, so this may or may not have gone through.';
    await press('Send request');
    expect(alert()).toBe(refuse);
    service = account({ refundSummary: pending(15) });
    await act(async () => vi.advanceTimersByTimeAsync(15_000));
    expect(section('Prepaid credits')!.textContent).toContain('Refund request pending · $15.00');
    expect(alert()).toBeUndefined();
    service = account({ refundSummary: result('resolved', null) });
    await reread();
    expect(alert()).toBeUndefined();
  });

  it('settles a try to turn automatic reload on that got no answer', async () => {
    await show();
    await act(async () => reloadSwitch()!.click());
    noAnswer = true;
    refuse = 'Billing didn’t answer.';
    await press('Turn on');
    refuse = null;
    await press('Cancel');
    await press('Request a refund');
    skipped = true;
    await press('Send request');
    expect(section('Prepaid credits')!.textContent).toContain('Refund request pending · $15.00');
    expect(notices()).toEqual([]);
  });

  it('is not mentioned when the controls closed before it was answered', async () => {
    await show({ autoReload: reloadOn({ inFlightReload: true }) });
    await press('Request a refund');
    const sent = hold('change');
    await press('Send request');
    service = account({
      autoReload: reloadOn({ inFlightReload: true }),
      billingControlsEnabled: false,
    });
    await reread();
    skipped = true;
    await sent();
    expect(reloadSwitch()!.checked).toBe(false);
    expect(section('Automatic reload')!.textContent).toContain('A reload had already started');
    expect(host.textContent).not.toMatch(/refund/i);
  });

  describe('answered after the account was read again', () => {
    async function answeredAfter(then: Partial<ProviderBillingSnapshot>, revision: number | null) {
      await show({ autoReload: reloadOn({ revision }) });
      await press('Request a refund');
      const sent = hold('change');
      await press('Send request');
      service = account(then);
      await reread();
      skipped = true;
      await sent();
    }

    it.each([
      ['', {}],
      [', and the controls closed', { billingControlsEnabled: false }],
    ])('leaves automatic reload on where it is on again elsewhere%s', async (_, change) => {
      await answeredAfter({ autoReload: reloadOn({ revision: 43 }), ...change }, 41);
      expect([reloadSwitch()!.checked, reloadSwitch()!.disabled]).toEqual([true, false]);
    });

    it('shows the request all the same', async () => {
      await answeredAfter({ autoReload: reloadOn({ revision: 43 }) }, 41);
      expect(section('Prepaid credits')!.textContent).toContain('Refund request pending · $15.00');
    });

    it('shows automatic reload off after a read from before the request', async () => {
      await answeredAfter({ autoReload: reloadOn({ revision: 41 }) }, 41);
      expect(reloadSwitch()!.checked).toBe(false);
    });
  });

  /** Sends a change to automatic reload and a refund request, and answers the first one last. */
  async function bothSent(first: 'edit' | 'refund', revision: number | null) {
    await show({ autoReload: reloadOn() });
    const edit = async () => {
      answered = revision;
      await type('When balance is below', '5');
      await press('Save changes');
      answered = null;
    };
    const ask = () => press('Send request');
    await press(first === 'edit' ? 'Edit automatic reload' : 'Request a refund');
    const sent = hold('change');
    await (first === 'edit' ? edit() : ask());
    await act(async () => root.render(null));
    held.change = null;
    await act(async () => root.render(<Card />));
    await press(first === 'edit' ? 'Request a refund' : 'Edit automatic reload');
    skipped = true;
    await (first === 'edit' ? ask() : edit());
    await sent();
  }

  // Taken after the request, the edit would have been refused.
  it.each([
    ['edit', 42],
    ['edit', null],
    ['refund', 42],
    ['refund', null],
  ] as const)(
    'ends with automatic reload off where the %s is sent first, answered %s',
    async (first, revision) => {
      await bothSent(first, revision);
      expect(reloadSwitch()!.checked).toBe(false);
      expect(section('Prepaid credits')!.textContent).toContain('Refund request pending · $15.00');
    },
  );

  it.each([
    ['decided', () => result('declined', 'It was already returned.'), 'Refund declined'],
    ['found', () => pending(12), 'Refund request pending · $12.00'],
  ])(
    'is not shown as sent again when a read has %s it before the answer',
    async (_, then, text) => {
      await show();
      await press('Request a refund');
      const sent = hold('change');
      await press('Send request');
      service = account({ refundSummary: then() });
      await reread();
      skipped = true;
      await sent();
      expect(section('Prepaid credits')!.textContent).toContain(text);
    },
  );

  it('leaves automatic reload on where the service names no revision, until it is read', async () => {
    await show({ autoReload: reloadOn({ revision: null }) });
    await press('Request a refund');
    skipped = true;
    await press('Send request');
    expect(section('Prepaid credits')!.textContent).toContain('Refund request pending · $15.00');
    expect([reloadSwitch()!.checked, reloadSwitch()!.disabled]).toEqual([true, false]);
  });

  it('lets a try before it that got no answer be turned off', async () => {
    await show();
    await act(async () => reloadSwitch()!.click());
    const tried = hold('change');
    await press('Turn on');
    await act(async () => root.render(null));
    held.change = null;
    await act(async () => root.render(<Card />));
    await press('Request a refund');
    skipped = true;
    await press('Send request');
    refuse = 'Billing is briefly unavailable.';
    noAnswer = true;
    await tried();
    expect(notices()).toHaveLength(1);
    refuse = null;
    await press('Turn off');
    expect(notices()).toEqual([]);
  });

  it('keeps the limit set by an edit from before it, answered last', async () => {
    await show({ autoReload: reloadOn() });
    await press('Edit automatic reload');
    await type('Monthly spend limit', '60');
    const edited = hold('change');
    answered = 42;
    await press('Save changes');
    answered = null;
    await act(async () => root.render(null));
    held.change = null;
    await act(async () => root.render(<Card />));
    await press('Request a refund');
    skipped = true;
    await press('Send request');
    await edited();
    expect(section('Monthly spend limit')!.textContent).toContain('$60/month');
    expect(reloadSwitch()!.checked).toBe(false);
  });

  it('is shown as sent beside how an earlier one ended', async () => {
    await show({ refundSummary: { ...result('declined', null), eligible: true } });
    await press('Request a refund');
    skipped = true;
    await press('Send request');
    expect(section('Prepaid credits')!.textContent).toContain('Refund request pending · $15.00');
  });

  it('says nothing of automatic reload when it was turned on again before the answer', async () => {
    await show();
    await press('Request a refund');
    const sent = hold('change');
    await press('Send request');
    await act(async () => root.render(null));
    held.change = null;
    await act(async () => root.render(<Card />));
    await act(async () => reloadSwitch()!.click());
    service = account({ autoReload: reloadOn({ revision: 42 }) });
    await press('Turn on');
    skipped = true;
    await sent();
    expect(section('Prepaid credits')!.textContent).toContain('Refund request pending · $15.00');
    expect([reloadSwitch()!.checked, reloadSwitch()!.disabled]).toEqual([true, false]);
  });

  it('moves to the request once it is sent, and says what sending it means', async () => {
    await show();
    await press('Request a refund');
    const terms = button('Send request')!.getAttribute('aria-describedby')!;
    expect(document.getElementById(terms)!.textContent).toContain('reviews each request');
    service = account({ refundSummary: pending(15) });
    await press('Send request');
    expect(document.activeElement!.getAttribute('role')).toBe('status');
    expect(document.activeElement!.textContent).toContain('Refund request pending');
  });

  it.each<[string, Partial<ProviderBillingSnapshot>, boolean]>([
    ['they can', { autoReload: reloadOn() }, true],
    ['credits are not sold there', { autoReload: reloadOn(), billingCountryGate: BLOCKED }, false],
    ['the service gives no revision', { autoReload: reloadOn({ revision: null }) }, false],
  ])('says automatic reload can be turned back on only where %s', async (_, change, can) => {
    await show(change);
    await press('Request a refund');
    const terms = section('Prepaid credits')!.textContent;
    expect(terms).toContain('Sending this request also turns off automatic reload.');
    expect(terms!.includes('turn it back on')).toBe(can);
    skipped = true;
    await press('Send request');
    if (can) expect(section('Automatic reload')!.textContent).toContain('turn it back on');
    else expect(host.textContent).not.toContain('turn it back on');
  });

  it('shows only the request when it went through all the same', async () => {
    await show();
    await press('Request a refund');
    refuse = 'Billing didn’t answer, so this may or may not have gone through.';
    service = account({ refundSummary: pending(15) });
    await press('Send request');
    expect(section('Prepaid credits')!.textContent).toContain('Refund request pending · $15.00');
    expect(host.querySelector('fieldset')).toBeNull();
    expect(alert()).toBeUndefined();
  });

  it.each([
    ['one was asked for elsewhere', { refundSummary: pending(3) }],
    ['nothing is left', { refundSummary: refund({ eligible: false, refundableMicroUsd: 0 }) }],
    ['the controls close', { billingControlsEnabled: false }],
  ])('closes its form, for good, once %s', async (_, now) => {
    await show();
    await press('Request a refund');
    service = account(now);
    await reread();
    expect(host.querySelector('fieldset')).toBeNull();
    service = account();
    await reread();
    expect(host.querySelector('fieldset')).toBeNull();
  });

  it('says what is wrong with the amount, on the field', async () => {
    await show({ refundSummary: refund({ refundableMicroUsd: usd(1234.5) }) });
    await press('Request a refund');
    // All of it, as it is typed: no separators.
    expect(field('Amount').value).toBe('1234.50');
    expect(button('Send request')!.disabled).toBe(false);
    for (const amount of ['0.99', '1234.51', 'all']) {
      await type('Amount', amount);
      expect(button('Send request')!.disabled, amount).toBe(true);
      expect(field('Amount').getAttribute('aria-invalid')).toBe('true');
      const wrong = document.getElementById(field('Amount').getAttribute('aria-describedby')!);
      expect(wrong!.textContent).toBe('Enter an amount from $1.00 to $1,234.50.');
    }
  });

  it('mentions automatic reload only to someone who has it on, or may have', async () => {
    await show();
    await press('Request a refund');
    expect(section('Prepaid credits')!.textContent).not.toContain('automatic reload');
    await press('Cancel');
    await act(async () => reloadSwitch()!.click());
    noAnswer = true;
    refuse = 'Billing didn’t answer.';
    skipped = true;
    await press('Turn on');
    await press('Cancel');
    await press('Request a refund');
    expect(section('Prepaid credits')!.textContent).toContain('also turns off automatic reload');
  });

  it('has the row, for a request or its outcome, with no balance left and none to buy', async () => {
    const spent = { ...account().credits, balanceMicroUsd: 0, purchasedBalanceMicroUsd: 0 };
    await show({ credits: spent, paygEligible: false, refundSummary: pending(15) });
    expect(section('Prepaid credits')!.textContent).toContain('Refund request pending · $15.00');
  });
});

describe('where credits are not sold', () => {
  const plan = (planId: string, displayName: string, unitAmountCents: number) => ({
    planId,
    displayName,
    priceKind: 'recurring',
    unitAmountCents,
    billingInterval: 'month',
    products: ['pilot'],
    includedCreditsMicroUsd: 0,
    allowPaygOverage: true,
    checkoutEnabled: true,
  });

  it('greys out buying and upgrading, and says why beside each', async () => {
    await show({
      billingCountryGate: BLOCKED,
      availablePlans: [plan('pro', 'Pro', 2000)],
      autoReload: reload(),
    });
    for (const name of ['Add credits…', 'Upgrade', 'Change card…'])
      expect(button(name)!.disabled, name).toBe(true);
    expect(reloadSwitch()!.disabled).toBe(true);
    expect(section('Prepaid credits')!.textContent).toContain(NOT_SOLD);
    expect(section('Automatic reload')!.textContent).toContain(NOT_SOLD);
    const why = button('Upgrade')!.getAttribute('aria-describedby')!;
    expect(document.getElementById(why)!.textContent).toBe(
      'Upgrading is only available in the United States for now.',
    );
  });

  it.each(['country_card_not_supported', 'country_address_not_supported'])(
    'asks for no card where none would help (%s)',
    async (pausedReason) => {
      await show({ billingCountryGate: BLOCKED, autoReload: reload({ pausedReason }) });
      expect(notices()).toEqual([]);
      expect(section('Automatic reload')!.textContent).toContain(NOT_SOLD);
      expect(section('Automatic reload')!.querySelector('button')).toBeNull();
    },
  );

  it('greys out the card button in a notice too', async () => {
    await show({
      billingCountryGate: BLOCKED,
      autoReload: reload({ pausedReason: 'payment_failed', consecutiveFailures: 3 }),
    });
    expect(button('Update card…')!.disabled).toBe(true);
  });

  it('closes a top-up that was open when the refusal arrived', async () => {
    await show();
    await press('Add credits…');
    expect(button('Buy')).toBeDefined();
    service = account({ billingCountryGate: BLOCKED });
    await act(async () => refreshProviderBilling());
    expect(button('Buy')).toBeUndefined();
    expect(button('Add credits…')!.disabled).toBe(true);
  });

  it('keeps the balance, refunds, the limit and billing history', async () => {
    await show({ billingCountryGate: BLOCKED });
    expect(section('Prepaid credits')!.textContent).toContain('$15.00');
    expect(button('Manage billing…')!.disabled).toBe(false);
    await press('Edit monthly spend limit');
    await type('Monthly limit', '50');
    await press('Save limit');
    await press('Request a refund');
    await press('Send request');
    expect(changes().map(([method]) => method)).toEqual([
      'provider_billing_set_spend_limit',
      'provider_billing_request_refund',
    ]);
  });

  it('keeps a running plan, with switching it, cancelling it and its card', async () => {
    const pro = plan('pro', 'Pro', 2000);
    await show({
      billingCountryGate: BLOCKED,
      plan: pro,
      subscription: {
        id: 'sub',
        planId: 'pro',
        planDisplayName: 'Pro',
        rail: 'stripe',
        status: 'active',
        currentPeriodEndMs: Date.UTC(2032, 5, 4),
        cancelAtPeriodEnd: false,
        products: ['pilot'],
      },
      availablePlans: [pro, plan('max', 'Max', 10_000)],
      canChangeSubscription: true,
    });
    expect(host.textContent).toContain('Pro');
    // Cancelling is on the billing page.
    expect(button('Manage billing…')!.disabled).toBe(false);
    expect(button('Switch to Max')!.disabled).toBe(false);
  });

  it('still turns automatic reload off, though not back on', async () => {
    await show({ billingCountryGate: BLOCKED, autoReload: reloadOn() });
    expect(reloadSwitch()!.disabled).toBe(false);
    expect(button('Edit automatic reload')!.disabled).toBe(true);
    service = account({ billingCountryGate: BLOCKED, autoReload: reload() });
    await act(async () => reloadSwitch()!.click());
    expect(reloadSwitch()!.checked).toBe(false);
    expect(reloadSwitch()!.disabled).toBe(true);
  });

  it.each([
    undefined,
    null,
    { enforced: false, allowed: false },
    { enforced: true, allowed: true },
    'soon',
    { enforced: true },
    // It could not tell the country just now, which is no reason to say credits are not sold here.
    { enforced: true, allowed: false, reason: 'country_unavailable' },
  ])('blocks nothing for %j', async (gate) => {
    await show({ billingCountryGate: gate as ProviderBillingSnapshot['billingCountryGate'] });
    expect(button('Add credits…')!.disabled).toBe(false);
    expect(host.textContent).not.toContain('only available');
  });
});
