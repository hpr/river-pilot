// @vitest-environment jsdom
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { backend } from '../src/api';
import { ProviderBillingCard } from '../src/ProviderBillingCard';
import {
  refreshProviderBilling,
  resetProviderBillingForTests,
  useAccountBilling,
} from '../src/providerBilling';
import type { ProviderBillingSnapshot } from '../src/types';

/**
 * Turning automatic reload off, in random orders of everything that can come between: tries whose
 * answers are late, lost or cross each other, turning it on, edits, refund requests, changes made
 * elsewhere, Settings closing, reconnects, sign-ins, the controls closing, a service that names no
 * revision, and reads that fail or are slow. After each step the real card has
 * to say what happened to the last try that failed, unless one made since worked or the account
 * was read as off. `TURN_OFF_ORDERS` and `TURN_OFF_SEED` run more of them, or others.
 */
const ORDERS = Number(process.env.TURN_OFF_ORDERS ?? 300);
const SEED = Number(process.env.TURN_OFF_SEED ?? 1);
const STEPS = 20;
/** The steps that matter most here come up this many times as often as the rest. */
const OFTEN: Record<string, number> = {
  'turn off': 5,
  'open Settings again': 3,
  'a slow read arrives': 3,
  'an answer': 3,
  'a refusal': 3,
  'no answer': 2,
  'turned on elsewhere': 2,
  'turn on': 2,
  edit: 2,
};

const STILL_ON = 'Couldn’t turn off automatic reload, so it’s still on.';
const MAYBE_ON = 'Automatic reload may still be on.';

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, Set<(event: { payload: unknown }) => void>>(),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
    const all = handlers.get(name) ?? new Set();
    handlers.set(name, all.add(handler));
    return () => void all.delete(handler);
  },
}));
vi.mock('../src/api', () => ({ backend: vi.fn() }));

const usd = (dollars: number) => dollars * 1_000_000;

/** A change the window sent, which the service may take before, after or without its answer. */
interface Sent {
  number: number;
  kind: 'off' | 'on' | 'limit' | 'refund';
  /** The revision that turning it on was agreed to at. */
  agreed: number | undefined;
  /** What the service did with it: the revision it left, or that it was refused. */
  ran?: number | 'refused';
  resolve(answer: object): void;
  reject(error: Error): void;
}
/** A try to turn it off, as whoever pressed it knows it. */
interface Try {
  sent: Sent;
  signIn: number;
  wasOn: boolean;
  outcome?: 'refused' | 'unknown';
  reason: string;
  /** The card it was pressed in, which says nothing while it waits. */
  card: Element;
}

let host: HTMLDivElement;
let root: Root;
/** The account as the window holds it, while the card is open. */
let shown: ProviderBillingSnapshot | undefined;
/** How often there was something to say, of all orders: one that never fails to turn it off proves nothing. */
let toldOf = 0;

function Card() {
  const billing = useAccountBilling('hosted');
  useEffect(() => {
    shown = billing ?? undefined;
  });
  return billing ? <ProviderBillingCard key={billing.signIn} billing={billing} /> : null;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  vi.spyOn(console, 'debug').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Goes through one order of steps, up to the first after which the card is wrong. */
async function wrongIn(seed: number): Promise<{ kind: string; order: string[] } | null> {
  let state = Math.imul(seed, 2_654_435_761);
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  const pick = <T,>(items: readonly T[]) => items[Math.floor(random() * items.length)];

  const truth = {
    enabled: true,
    revision: 41,
    amount: 25,
    limit: 100,
    signIn: 7,
    refundAsked: false,
    controls: true,
    /** Whether the service says which revision it is at. */
    revisions: true,
  };
  let reads: 'answered' | 'unread' | 'cut off' | 'without it' = 'answered';
  /** Whether reads wait, and those that do. */
  let slow = false;
  let reading: (() => void)[] = [];
  /** A read the window has used that found it off, and the last request made before it was sent. */
  let foundOff: { signIn: number; after: number } | undefined;
  let numbered = 0;
  let waiting: Sent[] = [];
  /** Sent, and given up on, but not yet seen by the service. */
  const late: Sent[] = [];
  let tries: Try[] = [];
  const pressed: Try[] = [];
  const log: string[] = [];

  const run = (sent: Sent) => {
    if (sent.kind === 'on' && sent.agreed !== truth.revision) return void (sent.ran = 'refused');
    // Asking for a refund turns it off as well.
    if (sent.kind !== 'limit') truth.enabled = sent.kind === 'on';
    if (sent.kind === 'refund') truth.refundAsked = true;
    sent.ran = ++truth.revision;
  };
  vi.mocked(backend).mockReset();
  vi.mocked(backend).mockImplementation(async (method, raw) => {
    if (method === 'provider_billing' || method === 'refresh_provider_billing') {
      if (reads === 'cut off') throw new Error('connection closed');
      const { signIn } = truth;
      const off = reads === 'answered' && !truth.enabled;
      const after = numbered;
      const billing = reads === 'unread' ? [] : [account()];
      const transient = reads === 'unread' ? { hosted: signIn } : {};
      if (slow) await new Promise<void>((arrive) => reading.push(arrive));
      return {
        accounts: ['hosted'],
        // The window looks at what it uses, and not at an answer it asks for again.
        get billing() {
          if (off) foundOff = { signIn, after };
          return billing;
        },
        transient,
      };
    }
    const params = raw as { enabled?: boolean; revision?: number };
    const turns = method === 'provider_billing_set_auto_reload';
    return new Promise((resolve, reject) => {
      waiting.push({
        number: ++numbered,
        kind: turns
          ? params.enabled
            ? 'on'
            : 'off'
          : method === 'provider_billing_request_refund'
            ? 'refund'
            : 'limit',
        agreed: params.revision,
        resolve,
        reject,
      });
    });
  });
  const account = (): ProviderBillingSnapshot => ({
    account: 'hosted',
    name: 'Hosted',
    signIn: truth.signIn,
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
    billingControlsEnabled: truth.controls,
    spendLimit: {
      monthlyLimitMicroUsd: usd(truth.limit),
      monthSpentMicroUsd: 0,
      remainingMicroUsd: usd(truth.limit),
      resetsAtMs: Date.UTC(2032, 5, 1),
    },
    autoReload:
      reads === 'without it'
        ? null
        : {
            eligible: true,
            enabled: truth.enabled,
            revision: truth.revisions ? truth.revision : null,
            thresholdMicroUsd: usd(10),
            reloadAmountMicroUsd: usd(truth.amount),
            card: { brand: 'visa', last4: '4242', expMonth: 8, expYear: 2032 },
            pausedReason: null,
            consecutiveFailures: 0,
            nextAttemptAtMs: null,
            inFlightReload: false,
            limits: {
              minThresholdMicroUsd: usd(1),
              minReloadMicroUsd: usd(10),
              maxReloadMicroUsd: usd(500),
            },
          },
    refundSummary: {
      enabled: true,
      eligible: !truth.refundAsked,
      refundableMicroUsd: usd(15),
      minRefundMicroUsd: usd(1),
      openRequest: truth.refundAsked ? { requestedMicroUsd: usd(15), createdAtMs: 0 } : null,
      latestResult: null,
    },
  });

  const section = () => host.querySelector('[aria-label="Automatic reload"]');
  const button = (name: string) =>
    [...host.querySelectorAll('button')].find(
      (item) => !item.disabled && (item.getAttribute('aria-label') ?? item.textContent) === name,
    );
  const toggle = () => section()?.querySelector<HTMLInputElement>('.check input:enabled');
  const click = (item: HTMLElement) => act(async () => item.click());
  const type = (label: string, value: number) =>
    act(async () => {
      const named = [...host.querySelectorAll('label')].find((item) => item.textContent === label);
      // The read its form makes as it opens can close it again.
      if (!named) return;
      const input = document.getElementById(named.htmlFor) as HTMLInputElement;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        input,
        String(value),
      );
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  const emit = async (name: string, payload?: unknown) => {
    await act(async () => handlers.get(name)?.forEach((handler) => handler({ payload })));
  };
  const close = async () => {
    await act(async () => root.render(null));
    shown = undefined;
  };
  const open = () => act(async () => root.render(<Card />));

  /** Each does something, or gives false where it cannot be done now. */
  const steps: Record<string, () => Promise<void | false>> = {
    'turn off': async () => {
      const on = toggle()?.checked ? toggle() : button('Turn off');
      if (!on) return false;
      const { signIn, autoReload } = shown!;
      const card = host.querySelector('.provider-billing-card')!;
      const before = numbered;
      await click(on);
      expect(numbered, 'turning it off sends one request').toBe(before + 1);
      const made = { sent: waiting.at(-1)!, signIn, wasOn: autoReload!.enabled, reason: '', card };
      tries.push(made);
      pressed.push(made);
    },
    'turn on': async () => {
      const off = toggle();
      if (!off || off.checked) return false;
      await click(off);
      const confirm = button('Turn on');
      if (confirm) await click(confirm);
    },
    edit: async () => {
      const edit = button('Edit automatic reload');
      if (!edit) return false;
      await click(edit);
      await type('Add', 30 + Math.floor(random() * 20));
      const save = button('Save changes');
      if (save) await click(save);
    },
    'save a limit': async () => {
      const edit = button('Edit monthly spend limit');
      if (!edit) return false;
      await click(edit);
      await type('Monthly limit', 60 + Math.floor(random() * 30));
      const save = button('Save limit');
      if (save) await click(save);
    },
    'ask for a refund': async () => {
      const ask = button('Request a refund');
      if (!ask) return false;
      await click(ask);
      const confirm = button('Send request');
      if (confirm) await click(confirm);
    },
    'the service takes one': async () => {
      const sent = pick([...waiting, ...late].filter((item) => item.ran === undefined));
      if (!sent) return false;
      log.push(`  #${sent.number} ${sent.kind}`);
      run(sent);
    },
    'an answer': async () => {
      const sent = pick(waiting);
      if (!sent) return false;
      if (sent.ran === undefined) run(sent);
      await ends(sent, sent.ran === 'refused' ? 'refused' : 'taken');
    },
    'a refusal': async () => {
      const sent = pick(waiting.filter((item) => item.ran === undefined));
      if (!sent) return false;
      await ends(sent, 'refused');
    },
    'no answer': async () => {
      const sent = pick(waiting);
      if (!sent) return false;
      if (sent.ran === undefined) late.push(sent);
      await ends(sent, 'unknown');
    },
    'turned on elsewhere': async () => {
      if (truth.enabled) return false;
      truth.enabled = true;
      truth.revision++;
    },
    'turned off elsewhere': async () => {
      if (!truth.enabled) return false;
      truth.enabled = false;
      truth.revision++;
    },
    read: async () => {
      if (!shown) return false;
      await act(async () => void refreshProviderBilling());
    },
    'ten seconds': async () => {
      await act(async () => void vi.advanceTimersByTime(10_000));
    },
    'close Settings': async () => {
      if (!shown) return false;
      await close();
    },
    'open Settings': async () => {
      if (shown) return false;
      await open();
    },
    'open Settings again': async () => {
      if (!shown) return false;
      await close();
      await open();
    },
    reconnect: async () => emit('river-pilot-resync'),
    'sign in': async () => {
      if (random() < 0.7) return false;
      truth.signIn++;
      await emit('river-pilot-sign-in', { ...signedIn(), ready: true });
    },
    'the same sign-in': async () => emit('river-pilot-sign-in', { ...signedIn(), ready: true }),
    'reads get slow, or quick': async () => {
      slow = !slow;
    },
    'a slow read arrives': async () => {
      const arrive = pick(reading);
      if (!arrive) return false;
      reading = reading.filter((item) => item !== arrive);
      await act(async () => arrive());
    },
    'the refund is decided': async () => {
      if (!truth.refundAsked) return false;
      truth.refundAsked = false;
    },
    'the controls open, or close': async () => {
      truth.controls = !truth.controls;
    },
    'revisions come, or go': async () => {
      if (random() < 0.6) return false;
      truth.revisions = !truth.revisions;
    },
    'reads change': async () => {
      reads = pick(['answered', 'answered', 'answered', 'unread', 'cut off', 'without it']);
      log.push(`  ${reads}`);
    },
  };
  const signedIn = () => ({ account: 'hosted', signIn: truth.signIn });
  async function ends(sent: Sent, how: 'taken' | 'refused' | 'unknown') {
    log.push(`  #${sent.number} ${sent.kind}: ${how}`);
    waiting = waiting.filter((item) => item !== sent);
    const made = pressed.find((item) => item.sent === sent);
    const reason = `Reason ${sent.number}.`;
    if ((made || sent.kind === 'refund') && how === 'taken')
      tries = tries.filter((item) => item.sent.number > sent.number);
    else if (made) Object.assign(made, { outcome: how, reason });
    await act(async () => {
      if (how === 'unknown') sent.reject(new Error(reason));
      else if (how === 'refused') sent.resolve({ refused: reason });
      else sent.resolve(truth.revisions ? { revision: sent.ran } : {});
    });
  }

  /** What the card has to say, and what it does. */
  const check = () => {
    // It was off after everything asked for before that read was sent: this is settled.
    if (foundOff && !shown?.reloadUnsure) {
      const { signIn, after } = foundOff;
      tries = tries.filter((item) => item.signIn !== signIn || item.sent.number > after);
    }
    foundOff = undefined;
    if (!shown) return null;
    // Hidden altogether, with the switch, where the account was read without it.
    if (!section()) return null;
    const off = shown.autoReload?.enabled === false && !shown.reloadUnsure;
    const waits = pressed.some((item) => waiting.includes(item.sent) && item.card.isConnected);
    const mine = tries.filter((item) => item.signIn === shown!.signIn);
    const failed = mine.findLast((item) => item.outcome);
    const known = failed?.wasOn && mine.every((item) => item.outcome === 'refused');
    const right =
      off || waits || !failed ? null : `${known ? STILL_ON : MAYBE_ON} ${failed.reason}`;
    const said =
      [...section()!.querySelectorAll('[role="alert"]')]
        .map((item) => item.textContent)
        .find((text) => text.startsWith(STILL_ON) || text.startsWith(MAYBE_ON)) ?? null;
    if (right) toldOf++;
    if (said === right) return null;
    const kind = !said ? 'says nothing' : !right ? 'says it still' : 'says the wrong thing';
    return { kind, wrong: `should say: ${right}\nsays: ${said}` };
  };

  resetProviderBillingForTests();
  handlers.clear();
  shown = undefined;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  try {
    await open();
    const names = Object.keys(steps).flatMap((name) =>
      Array.from({ length: OFTEN[name] ?? 1 }, () => name),
    );
    for (let step = 0; step < STEPS;) {
      const name = pick(names);
      const at = log.length;
      if ((await steps[name]()) === false) continue;
      log.splice(at, 0, name);
      step++;
      const wrong = check();
      if (wrong) {
        const after = log.slice(at).join('').replace(/#\d+ /, '');
        return {
          kind: `${wrong.kind} after ${after}`,
          order: [...log, wrong.wrong, `seed ${seed}`],
        };
      }
    }
    return null;
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.clearAllTimers();
  }
}

it(
  'says that automatic reload was not turned off for as long as it is on, in any order',
  async () => {
    const kinds = new Map<string, { count: number; shortest: string[] }>();
    let wrong = 0;
    toldOf = 0;
    for (let order = 0; order < ORDERS; order++) {
      const found = await wrongIn(SEED + order);
      if (!found) continue;
      wrong++;
      const { count = 0, shortest = found.order } = kinds.get(found.kind) ?? {};
      kinds.set(found.kind, {
        count: count + 1,
        shortest: found.order.length < shortest.length ? found.order : shortest,
      });
    }
    const told = [...kinds].map(
      ([kind, { count, shortest }]) => `${count} × ${kind}\n    ${shortest.join('\n    ')}`,
    );
    expect(wrong, `${wrong} of ${ORDERS} orders went wrong\n${told.join('\n')}`).toBe(0);
    expect(toldOf / ORDERS, 'steps after which there is something to say').toBeGreaterThan(1);
  },
  60_000 + ORDERS * 400,
);
