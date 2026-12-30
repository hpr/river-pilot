// @vitest-environment jsdom
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderBillingList, ProviderBillingSnapshot } from '../src/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const listeners = new Map<string, Set<(event: { payload: unknown }) => void>>();

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn((event: string, cb: (payload: { payload: unknown }) => void) => {
    let set = listeners.get(event);
    if (!set) {
      set = new Set();
      listeners.set(event, set);
    }
    set.add(cb);
    return Promise.resolve(() => {
      set?.delete(cb);
    });
  }),
}));

vi.mock('../src/api', () => ({
  backend: vi.fn(),
}));

vi.mock('../src/openLink', () => ({
  openWebUrl: vi.fn(() => Promise.resolve()),
  safeWebUrl: vi.fn((raw: string, opts?: { httpsOnly?: boolean }) => {
    try {
      const u = new URL(raw.trim());
      if (opts?.httpsOnly && u.protocol !== 'https:') return undefined;
      if (u.username || u.password) return undefined;
      return u.toString();
    } catch {
      return undefined;
    }
  }),
}));

import { backend } from '../src/api';
import { openWebUrl } from '../src/openLink';
import { SharedWithProviders } from '../src/ProviderSharing';
import { ProviderBillingCard } from '../src/ProviderBillingCard';
import {
  canManageBillingPortal,
  eligibleSwitchPlans,
  eligibleUpgradePlans,
  formatPlanPrice,
  formatSubscriptionSubtitle,
  refreshProviderBilling,
  resetProviderBillingForTests,
  useAccountBilling,
} from '../src/providerBilling';
import type { SharingOffer } from '../src/types';

const backendMock = vi.mocked(backend);
const openWebUrlMock = vi.mocked(openWebUrl);

const FREE_SNAPSHOT: ProviderBillingSnapshot = {
  account: 'hosted',
  name: 'Hosted',
  signIn: 1,
  checkoutEnabled: false,
  paygEligible: false,
  minTopupUsd: 10,
  plan: {
    planId: 'pilot_free',
    displayName: 'Starter Free',
    priceKind: 'free',
    includedCreditsMicroUsd: 0,
    allowPaygOverage: false,
    checkoutEnabled: false,
  },
  subscription: null,
  credits: { balanceMicroUsd: 0, overagePaused: false },
  availablePlans: [],
  canCheckoutSubscription: true,
  canCheckoutTopup: true,
  canOpenPortal: true,
};

const UPGRADEABLE_SNAPSHOT: ProviderBillingSnapshot = {
  ...FREE_SNAPSHOT,
  checkoutEnabled: true,
  paygEligible: true,
  credits: {
    balanceMicroUsd: 12_500_000,
    purchasedBalanceMicroUsd: 12_500_000,
    overagePaused: false,
  },
  availablePlans: [
    {
      planId: 'pilot_pro',
      displayName: 'Pro Plan',
      priceKind: 'recurring',
      unitAmountCents: 2000,
      billingInterval: 'month',
      products: ['pilot'],
      includedCreditsMicroUsd: 0,
      allowPaygOverage: true,
      checkoutEnabled: true,
    },
  ],
};

let host: HTMLDivElement;
let root: Root;

function render(element: ReactElement) {
  act(() => {
    root.render(element);
  });
}

function emitEvent(name: string, payload: unknown) {
  for (const cb of [...(listeners.get(name) ?? [])]) {
    cb({ payload });
  }
}

describe('ProviderBilling', () => {
  beforeEach(() => {
    listeners.clear();
    backendMock.mockReset();
    openWebUrlMock.mockReset();
    openWebUrlMock.mockResolvedValue(undefined);
    resetProviderBillingForTests();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    resetProviderBillingForTests();
  });

  it('displays free plan cleanly with zero paid actions while checkoutEnabled is false', () => {
    render(<ProviderBillingCard billing={FREE_SNAPSHOT} />);
    expect(host.textContent).toContain('Plan & billing');
    expect(host.textContent).toContain('Starter Free');
    expect(host.textContent?.match(/Free/g)).toHaveLength(1);
    expect(host.textContent).not.toContain('Upgrade');
    expect(host.textContent).not.toContain('Add credits');
    expect(host.textContent).not.toContain('Manage billing');
    expect(host.textContent).not.toContain('Credits');
  });

  it.each(['past_due', 'paused', 'active'])(
    'keeps payment recovery visible on a free fallback (%s)',
    async (status) => {
      const grace = Date.UTC(2032, 5, 4, 13, 0);
      const subscription = {
        status,
        rail: 'stripe',
        id: 'sub_private',
        planId: 'plan_private',
        planDisplayName: 'Private plan name',
        currentPeriodEndMs: grace,
        cancelAtPeriodEnd: false,
        graceUntilMs: status === 'paused' ? null : grace,
      };
      backendMock.mockResolvedValue({
        accounts: ['hosted'],
        billing: [{ ...FREE_SNAPSHOT, subscription }],
      });
      function LoadedCard() {
        const billing = useAccountBilling('hosted');
        return billing ? <ProviderBillingCard billing={billing} /> : null;
      }
      await act(async () => root.render(<LoadedCard />));
      const warning = host.querySelector('.billing-warning');
      expect(warning?.textContent).toContain(status === 'paused' ? 'paused' : '2032');
      expect(host.textContent).toContain('Starter Free');
      expect(host.textContent).not.toMatch(/Renews|Manage billing|private|Private plan/);
      const update = warning!.querySelector<HTMLButtonElement>('button.primary')!;
      expect(update.textContent).toBe('Update payment method');
      const url = 'https://billing.example.com/portal/private';
      backendMock.mockResolvedValueOnce({ url });
      await act(async () => update.click());
      expect(backendMock).toHaveBeenLastCalledWith('provider_billing_portal', {
        account: 'hosted',
        signIn: 1,
      });
      expect(openWebUrlMock).toHaveBeenCalledWith(url);
      expect(host.innerHTML).not.toContain('private');
      openWebUrlMock.mockRejectedValueOnce(new Error('Could not open: ' + url));
      await act(async () => update.click());
      expect(host.querySelector('[role="alert"]')).not.toBeNull();
      expect(host.innerHTML).not.toContain('private');
      backendMock.mockRejectedValueOnce(new Error('sub_private: ' + url));
      await act(async () => update.click());
      expect(host.querySelector('[role="alert"]')).not.toBeNull();
      expect(host.innerHTML).not.toContain('private');
    },
  );

  it.each([true, false])('points a frozen account to support (checkout %s)', (checkoutEnabled) => {
    const billing = {
      ...FREE_SNAPSHOT,
      checkoutEnabled,
      credits: { balanceMicroUsd: 0, overagePaused: true },
      subscription: {
        status: 'paused',
        rail: 'stripe',
        id: 'private',
        planId: 'private',
        cancelAtPeriodEnd: false,
      },
    };
    render(<ProviderBillingCard billing={billing} />);
    expect(host.querySelector('.billing-warning')?.textContent).toContain('Contact support');
    expect(host.innerHTML).not.toMatch(/Update payment method|private/);
    expect(host.textContent!.includes('Manage billing')).toBe(checkoutEnabled);
  });

  it('never advertises a renewal on a paused subscription or a portal the host lacks', () => {
    const subscription = {
      status: 'paused',
      rail: 'stripe',
      id: 'private',
      planId: 'pilot_free',
      currentPeriodEndMs: 1_900_000_000_000,
      cancelAtPeriodEnd: false,
      graceUntilMs: Number.MAX_VALUE,
    };
    render(
      <ProviderBillingCard billing={{ ...FREE_SNAPSHOT, subscription, canOpenPortal: false }} />,
    );
    expect(host.textContent).toContain('Contact support');
    expect(host.textContent).not.toMatch(/Renews|Update payment method|Invalid Date/);
  });

  it('launches Upgrade checkout, integer-cent top-up, and portal with bound signIn', async () => {
    backendMock.mockImplementation((method: string) => {
      if (method === 'provider_billing_checkout_subscription') {
        return Promise.resolve({ url: 'https://checkout.example.com/sub/1' });
      }
      if (method === 'provider_billing_checkout_topup') {
        return Promise.resolve({ url: 'https://checkout.example.com/topup/25' });
      }
      if (method === 'provider_billing_portal') {
        return Promise.resolve({ url: 'https://billing.example.com/portal/1' });
      }
      return Promise.resolve({});
    });

    render(<ProviderBillingCard billing={UPGRADEABLE_SNAPSHOT} />);
    expect(host.textContent).toContain('$12.50');
    expect(host.textContent).toContain('Pro Plan');
    expect(host.textContent).toContain('$20/month');

    const upgradeBtn = [...host.querySelectorAll('button')].find(
      (b) => b.textContent === 'Upgrade',
    );
    expect(upgradeBtn).toBeTruthy();
    await act(async () => {
      upgradeBtn?.click();
    });
    expect(backendMock).toHaveBeenCalledWith('provider_billing_checkout_subscription', {
      account: 'hosted',
      signIn: 1,
      planId: 'pilot_pro',
    });
    expect(openWebUrlMock).toHaveBeenCalledWith('https://checkout.example.com/sub/1');

    const addCreditsBtn = [...host.querySelectorAll('button')].find(
      (b) => b.textContent === 'Add credits…',
    );
    await act(async () => {
      addCreditsBtn?.click();
    });
    const preset25 = [...host.querySelectorAll('button')].find((b) => b.textContent === '$25');
    await act(async () => {
      preset25?.click();
    });
    expect(backendMock).toHaveBeenCalledWith('provider_billing_checkout_topup', {
      account: 'hosted',
      signIn: 1,
      amountCents: 2500,
    });
    expect(openWebUrlMock).toHaveBeenCalledWith('https://checkout.example.com/topup/25');

    const portalBtn = [...host.querySelectorAll('button')].find(
      (b) => b.textContent === 'Manage billing…',
    );
    await act(async () => {
      portalBtn?.click();
    });
    expect(backendMock).toHaveBeenCalledWith('provider_billing_portal', {
      account: 'hosted',
      signIn: 1,
    });
    expect(openWebUrlMock).toHaveBeenCalledWith('https://billing.example.com/portal/1');
  });

  it('keeps the same checkout available when the browser cannot open it', async () => {
    const url = 'https://checkout.example.com/sub/1';
    backendMock.mockResolvedValue({ url });
    openWebUrlMock.mockRejectedValueOnce(new Error('open failed'));
    render(<ProviderBillingCard billing={UPGRADEABLE_SNAPSHOT} />);
    const upgrade = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Upgrade')!;
    await act(async () => upgrade.click());
    const retry = host.querySelector<HTMLAnchorElement>('a')!;
    expect(retry.href).toBe(url);
    expect(host.textContent).toContain('Could not open');
    await act(async () => retry.click());
    expect(backendMock).toHaveBeenCalledTimes(1);
    expect(openWebUrlMock).toHaveBeenCalledTimes(2);
    expect(openWebUrlMock).toHaveBeenLastCalledWith(url);
  });

  it('rejects unsafe redirect URLs without opening the browser', async () => {
    backendMock.mockResolvedValue({ url: 'http://checkout.example.com/insecure' });
    render(<ProviderBillingCard billing={UPGRADEABLE_SNAPSHOT} />);
    const portalBtn = [...host.querySelectorAll('button')].find(
      (b) => b.textContent === 'Manage billing…',
    );
    await act(async () => {
      portalBtn?.click();
    });
    expect(openWebUrlMock).not.toHaveBeenCalled();
    expect(host.textContent).toContain('unsafe or invalid billing URL');
  });

  it('labels admin_grant end dates as Ends, preserves PAYG portal, and gates Stripe upgrades', () => {
    const grantSub = {
      id: 'grant_1',
      planId: 'pilot_pro',
      rail: 'admin_grant',
      status: 'active',
      currentPeriodEndMs: Date.UTC(2027, 0, 15),
      cancelAtPeriodEnd: false,
    };
    expect(formatSubscriptionSubtitle(grantSub)).toContain('Ends ');
    expect(formatSubscriptionSubtitle(grantSub)).not.toContain('Renews');

    const grantSnap: ProviderBillingSnapshot = {
      ...UPGRADEABLE_SNAPSHOT,
      plan: UPGRADEABLE_SNAPSHOT.availablePlans![0],
      subscription: grantSub,
    };
    expect(canManageBillingPortal(grantSnap)).toBe(true);

    const stripeSnap: ProviderBillingSnapshot = {
      ...UPGRADEABLE_SNAPSHOT,
      plan: UPGRADEABLE_SNAPSHOT.availablePlans![0],
      subscription: { ...grantSub, rail: 'stripe' },
    };
    expect(eligibleUpgradePlans(stripeSnap)).toEqual([]);
    expect(
      formatPlanPrice({ ...UPGRADEABLE_SNAPSHOT.availablePlans![0], unitAmountCents: 1999 }),
    ).toBe('$19.99/month');
  });

  it('clears cached billing on sign-out, holds transient errors only for same epoch, and ignores unknown op on old daemons', async () => {
    function Harness() {
      const b = useAccountBilling('hosted');
      return <div data-testid="state">{b ? `${b.plan?.planId}:${b.signIn}` : 'none'}</div>;
    }

    const list: ProviderBillingList = { accounts: ['hosted'], billing: [FREE_SNAPSHOT] };
    backendMock.mockResolvedValueOnce(list);
    render(<Harness />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(host.textContent).toBe('pilot_free:1');

    // Transient failure with matching epoch holds previous snapshot.
    backendMock.mockResolvedValueOnce({
      accounts: ['hosted'],
      billing: [],
      transient: { hosted: 1 },
    });
    await act(async () => {
      await refreshProviderBilling();
    });
    expect(host.textContent).toBe('pilot_free:1');

    // Sign-out event clears snapshot immediately.
    backendMock.mockResolvedValueOnce({ accounts: ['hosted'], billing: [] });
    await act(async () => {
      emitEvent('river-pilot-sign-in', { account: 'hosted', ready: false });
      await Promise.resolve();
    });
    expect(host.textContent).toBe('none');

    // Missed sign-in event during disconnect: `river-pilot-resync` immediately invalidates
    // Account A's cached billing and loads Account B's fresh snapshot (epoch 2).
    backendMock.mockResolvedValueOnce({ accounts: ['hosted'], billing: [FREE_SNAPSHOT] });
    await act(async () => {
      await refreshProviderBilling();
    });
    expect(host.textContent).toBe('pilot_free:1');

    let resolveResync!: (v: ProviderBillingList) => void;
    backendMock.mockImplementationOnce(
      () => new Promise<ProviderBillingList>((res) => (resolveResync = res)),
    );
    await act(async () => {
      emitEvent('river-pilot-resync', {});
      await Promise.resolve();
    });
    // Cached Account A snapshot must clear immediately while Account B is loading.
    expect(host.textContent).toBe('none');

    await act(async () => {
      resolveResync({
        accounts: ['hosted'],
        billing: [
          {
            ...UPGRADEABLE_SNAPSHOT,
            signIn: 2,
            plan: UPGRADEABLE_SNAPSHOT.availablePlans![0],
          },
        ],
      });
      await Promise.resolve();
    });
    expect(host.textContent).toBe('pilot_pro:2');

    // Account switch arriving BEFORE the in-flight resync fetch resolves MUST still
    // invalidate the stale resync response and trigger a replacement read for epoch 3.
    let resolveStaleResync!: (v: ProviderBillingList) => void;
    backendMock
      .mockImplementationOnce(
        () => new Promise<ProviderBillingList>((res) => (resolveStaleResync = res)),
      )
      .mockResolvedValueOnce({
        accounts: ['hosted'],
        billing: [{ ...FREE_SNAPSHOT, signIn: 3 }],
      });
    await act(async () => {
      emitEvent('river-pilot-resync', {});
      await Promise.resolve();
      emitEvent('river-pilot-sign-in', { account: 'hosted', signIn: 3, ready: true });
      resolveStaleResync({ accounts: ['hosted'], billing: [] });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.textContent).toBe('pilot_free:3');

    // Unmounting mid-read clears the cache, drops the abandoned response, and
    // does NOT retry while unobserved so an account switch while Settings is
    // closed never flashes the previous user's plan on a delayed remount.
    let resolveAbandoned!: (v: ProviderBillingList) => void;
    backendMock.mockImplementationOnce(
      () => new Promise<ProviderBillingList>((res) => (resolveAbandoned = res)),
    );
    const pendingRefresh = refreshProviderBilling();
    act(() => {
      root.unmount();
    });
    const callsBeforeResolve = backendMock.mock.calls.length;
    await act(async () => {
      resolveAbandoned({ accounts: ['hosted'], billing: [{ ...FREE_SNAPSHOT, signIn: 3 }] });
      await pendingRefresh;
      await Promise.resolve();
    });
    expect(backendMock.mock.calls.length).toBe(callsBeforeResolve);

    root = createRoot(host);
    let resolveRemount!: (v: ProviderBillingList) => void;
    backendMock.mockImplementationOnce(
      () => new Promise<ProviderBillingList>((res) => (resolveRemount = res)),
    );
    render(<Harness />);
    expect(host.textContent).toBe('none');
    await act(async () => {
      resolveRemount({
        accounts: ['hosted'],
        billing: [
          { ...UPGRADEABLE_SNAPSHOT, signIn: 4, plan: UPGRADEABLE_SNAPSHOT.availablePlans![0] },
        ],
      });
      await Promise.resolve();
    });
    expect(host.textContent).toBe('pilot_pro:4');

    // Older daemon rejecting `Unknown backend operation` leaves state cleanly empty.
    backendMock.mockRejectedValueOnce(new Error('Unknown backend operation: provider_billing'));
    await act(async () => {
      await refreshProviderBilling();
    });
    expect(host.textContent).toBe('none');
  });

  it('hides Switch plan when no eligible target plan exists and enforces subscribed product coverage', () => {
    const pilotPro = {
      planId: 'pilot_pro_private',
      displayName: 'Pilot Pro',
      priceKind: 'recurring',
      unitAmountCents: 2000,
      billingInterval: 'month',
      products: ['hosted_pilot'],
      includedCreditsMicroUsd: 0,
      allowPaygOverage: true,
      checkoutEnabled: true,
    };
    const pilotDiscounted = {
      ...pilotPro,
      planId: 'pilot_pro_discounted',
      displayName: 'Pilot Pro (Shared)',
      unitAmountCents: 1000,
    };
    const combinedPro = {
      ...pilotPro,
      planId: 'combined_pro',
      displayName: 'Combined Pro',
      unitAmountCents: 3500,
      products: ['hosted_pilot', 'hosted_studio'],
    };
    const activeSub = {
      id: 'sub_1',
      planId: 'pilot_pro_private',
      rail: 'stripe',
      status: 'active',
      currentPeriodEndMs: Date.UTC(2027, 0, 15),
      cancelAtPeriodEnd: false,
      products: ['hosted_pilot'],
    };
    const baseStripe: ProviderBillingSnapshot = {
      ...UPGRADEABLE_SNAPSHOT,
      plan: pilotPro,
      subscription: activeSub,
      canChangeSubscription: true,
      availablePlans: [pilotPro],
    };

    // Only the current plan is available -> Switch plan section must NOT render.
    expect(eligibleSwitchPlans(baseStripe)).toEqual([]);
    render(<ProviderBillingCard billing={baseStripe} />);
    expect(host.textContent).not.toContain('Switch plan');

    // Combined subscription cannot switch down to single-product plans.
    const combinedOnlySingle: ProviderBillingSnapshot = {
      ...baseStripe,
      plan: combinedPro,
      subscription: {
        ...activeSub,
        planId: 'combined_pro',
        products: ['hosted_pilot', 'hosted_studio'],
      },
      availablePlans: [pilotPro, pilotDiscounted, combinedPro],
    };
    expect(eligibleSwitchPlans(combinedOnlySingle)).toEqual([]);

    // Overage paused, cancelAtPeriodEnd, admin_grant, missing capability, or unknown price all hide Switch plan.
    const unknownPricePlan = {
      ...pilotDiscounted,
      planId: 'pilot_custom_unknown',
      displayName: 'Custom Tier',
      unitAmountCents: null,
    };
    const multiPlan: ProviderBillingSnapshot = {
      ...baseStripe,
      availablePlans: [pilotPro, pilotDiscounted, combinedPro, unknownPricePlan],
    };
    expect(eligibleSwitchPlans(multiPlan).map((p) => p.planId)).toEqual([
      'pilot_pro_discounted',
      'combined_pro',
    ]);
    expect(
      eligibleSwitchPlans({
        ...multiPlan,
        subscription: { ...activeSub, cancelAtPeriodEnd: true },
      }),
    ).toEqual([]);
    expect(
      eligibleSwitchPlans({ ...multiPlan, credits: { ...multiPlan.credits, overagePaused: true } }),
    ).toEqual([]);
    expect(
      eligibleSwitchPlans({ ...multiPlan, subscription: { ...activeSub, rail: 'admin_grant' } }),
    ).toEqual([]);
    expect(eligibleSwitchPlans({ ...multiPlan, canChangeSubscription: false })).toEqual([]);
  });

  it('requires inline confirmation with proration disclosure before switching and refreshes via useAccountBilling', async () => {
    const pilotPro = {
      planId: 'pilot_pro_private',
      displayName: 'Pilot Pro',
      priceKind: 'recurring',
      unitAmountCents: 2000,
      billingInterval: 'month',
      products: ['hosted_pilot'],
      includedCreditsMicroUsd: 0,
      allowPaygOverage: true,
      checkoutEnabled: true,
    };
    const pilotDiscounted = {
      ...pilotPro,
      planId: 'pilot_pro_discounted',
      displayName: 'Pilot Pro (Shared)',
      unitAmountCents: 1000,
    };
    const initialSnap: ProviderBillingSnapshot = {
      ...UPGRADEABLE_SNAPSHOT,
      plan: pilotPro,
      subscription: {
        id: 'sub_1',
        planId: 'pilot_pro_private',
        rail: 'stripe',
        status: 'active',
        currentPeriodEndMs: Date.UTC(2027, 0, 15),
        cancelAtPeriodEnd: false,
        products: ['hosted_pilot'],
        planDisplayName: 'Pilot Pro',
      },
      canChangeSubscription: true,
      availablePlans: [pilotPro, pilotDiscounted],
    };
    const switchedSnap: ProviderBillingSnapshot = {
      ...initialSnap,
      plan: pilotDiscounted,
      subscription: {
        ...initialSnap.subscription!,
        planId: 'pilot_pro_discounted',
        planDisplayName: 'Pilot Pro (Shared)',
      },
    };

    let switched = false;
    backendMock.mockImplementation((method: string) => {
      if (method === 'refresh_provider_billing') {
        return Promise.resolve({
          accounts: ['hosted'],
          billing: [switched ? switchedSnap : initialSnap],
        });
      }
      if (method === 'provider_billing_change_subscription') {
        switched = true;
        return Promise.resolve({
          id: 'sub_1',
          planId: 'pilot_pro_discounted',
          rail: 'stripe',
          status: 'active',
          cancelAtPeriodEnd: false,
        });
      }
      return Promise.resolve({});
    });

    function Harness() {
      const b = useAccountBilling('hosted');
      return b ? <ProviderBillingCard billing={b} /> : null;
    }

    render(<Harness />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(host.textContent).toContain('Switch plan');
    expect(host.textContent).toContain('Pilot Pro (Shared)');

    // First click opens inline confirmation with replaced-plan & proration disclosure without calling backend.
    const switchBtn = host.querySelector(
      'button[aria-label="Switch to Pilot Pro (Shared)"]',
    ) as HTMLButtonElement | null;
    expect(switchBtn).toBeTruthy();
    backendMock.mockClear();
    await act(async () => {
      switchBtn?.click();
    });
    expect(backendMock).not.toHaveBeenCalled();
    expect(host.textContent).toContain('Confirm switch');
    expect(host.textContent).toContain(
      'Switch from Pilot Pro to Pilot Pro (Shared) ($10/month) now? Changes take effect immediately: a lower price on the same billing period is credited to your next invoice, while upgrades and billing-period changes are invoiced now on your saved payment method.',
    );

    // Cancel closes confirmation cleanly.
    const cancelBtn = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Cancel');
    await act(async () => {
      cancelBtn?.click();
    });
    expect(host.textContent).not.toContain('Confirm switch');

    // Re-open and confirm calls provider_billing_change_subscription and triggers live provider_billing refresh.
    const switchBtn2 = host.querySelector(
      'button[aria-label="Switch to Pilot Pro (Shared)"]',
    ) as HTMLButtonElement | null;
    await act(async () => {
      switchBtn2?.click();
    });
    const confirmBtn = [...host.querySelectorAll('button')].find(
      (b) => b.textContent === 'Confirm switch',
    );
    await act(async () => {
      confirmBtn?.click();
    });
    expect(backendMock).toHaveBeenCalledWith('provider_billing_change_subscription', {
      account: 'hosted',
      signIn: 1,
      planId: 'pilot_pro_discounted',
      expectedUnitAmountCents: 1000,
      expectedBillingInterval: 'month',
      expectedQuantity: 1,
    });
    expect(backendMock).toHaveBeenCalledWith('refresh_provider_billing', {});
    expect(host.querySelector('.billing-plan-name')?.textContent).toBe('Pilot Pro (Shared)');
    expect(host.textContent).toContain('Switched to Pilot Pro (Shared).');
    expect(openWebUrlMock).not.toHaveBeenCalled();
  });

  it('leaves the displayed plan unchanged, refreshes state, and shows a plain error if switching fails', async () => {
    const pilotPro = {
      planId: 'pilot_pro_private',
      displayName: 'Pilot Pro',
      priceKind: 'recurring',
      unitAmountCents: 2000,
      billingInterval: 'month',
      products: ['hosted_pilot'],
      includedCreditsMicroUsd: 0,
      allowPaygOverage: true,
      checkoutEnabled: true,
    };
    const pilotDiscounted = {
      ...pilotPro,
      planId: 'pilot_pro_discounted',
      displayName: 'Pilot Pro (Shared)',
      unitAmountCents: 1000,
    };
    const snap: ProviderBillingSnapshot = {
      ...UPGRADEABLE_SNAPSHOT,
      plan: pilotPro,
      subscription: {
        id: 'sub_1',
        planId: 'pilot_pro_private',
        rail: 'stripe',
        status: 'active',
        currentPeriodEndMs: Date.UTC(2027, 0, 15),
        cancelAtPeriodEnd: false,
        products: ['hosted_pilot'],
        planDisplayName: 'Pilot Pro',
      },
      canChangeSubscription: true,
      availablePlans: [pilotPro, pilotDiscounted],
    };

    backendMock.mockImplementation((method: string) => {
      if (method === 'refresh_provider_billing') {
        return Promise.resolve({ accounts: ['hosted'], billing: [snap] });
      }
      if (method === 'provider_billing_change_subscription') {
        return Promise.reject(
          new Error('That plan does not cover all products on your current subscription.'),
        );
      }
      return Promise.resolve({});
    });

    function Harness() {
      const b = useAccountBilling('hosted');
      return b ? <ProviderBillingCard billing={b} /> : null;
    }

    render(<Harness />);
    await act(async () => {
      await Promise.resolve();
    });
    backendMock.mockClear();

    const switchBtn = host.querySelector(
      'button[aria-label="Switch to Pilot Pro (Shared)"]',
    ) as HTMLButtonElement | null;
    await act(async () => {
      switchBtn?.click();
    });
    const confirmBtn = host.querySelector(
      'button[aria-label="Confirm switch to Pilot Pro (Shared)"]',
    ) as HTMLButtonElement | null;
    await act(async () => {
      confirmBtn?.click();
    });

    expect(backendMock).toHaveBeenCalledWith('provider_billing_change_subscription', {
      account: 'hosted',
      signIn: 1,
      planId: 'pilot_pro_discounted',
      expectedUnitAmountCents: 1000,
      expectedBillingInterval: 'month',
      expectedQuantity: 1,
    });
    expect(backendMock).toHaveBeenCalledWith('refresh_provider_billing', {});
    expect(host.querySelector('.billing-plan-name')?.textContent).toBe('Pilot Pro');
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      'That plan does not cover all products on your current subscription.',
    );
  });

  it('discloses immediate invoicing on yearly-to-monthly billing-period changes even at a lower recurring amount', async () => {
    const annualPlan = {
      planId: 'pilot_pro_annual',
      displayName: 'Pilot Pro Annual',
      priceKind: 'recurring',
      unitAmountCents: 24000,
      billingInterval: 'year',
      products: ['hosted_pilot'],
      includedCreditsMicroUsd: 0,
      allowPaygOverage: true,
      checkoutEnabled: true,
    };
    const monthlyPlan = {
      ...annualPlan,
      planId: 'pilot_pro_monthly',
      displayName: 'Pilot Pro Monthly',
      unitAmountCents: 1000,
      billingInterval: 'month',
    };
    const annualSnap: ProviderBillingSnapshot = {
      ...UPGRADEABLE_SNAPSHOT,
      plan: annualPlan,
      subscription: {
        id: 'sub_annual',
        planId: 'pilot_pro_annual',
        rail: 'stripe',
        status: 'active',
        currentPeriodEndMs: Date.UTC(2027, 11, 15),
        cancelAtPeriodEnd: false,
        products: ['hosted_pilot'],
        planDisplayName: 'Pilot Pro Annual',
      },
      canChangeSubscription: true,
      availablePlans: [annualPlan, monthlyPlan],
    };

    render(<ProviderBillingCard billing={annualSnap} />);
    const switchBtn = host.querySelector(
      'button[aria-label="Switch to Pilot Pro Monthly"]',
    ) as HTMLButtonElement | null;
    expect(switchBtn).toBeTruthy();
    await act(async () => {
      switchBtn?.click();
    });
    expect(host.textContent).toContain(
      'Switch from Pilot Pro Annual to Pilot Pro Monthly ($10/month) now? Changes take effect immediately: a lower price on the same billing period is credited to your next invoice, while upgrades and billing-period changes are invoiced now on your saved payment method.',
    );
  });

  // The service's own sentences, as it words them for each kind of plan.
  const NOTHING_RECORDED = 'Example doesn’t record your conversations on this plan.';
  const UNLESS_SHARING =
    'Example doesn’t record your conversations on this plan unless you turn sharing back on.';
  const RECORDED = 'This plan records your conversations.';
  const paid = (planId: string, displayName: string, cents: number, traceNotice?: string) => ({
    planId,
    displayName,
    priceKind: 'recurring',
    unitAmountCents: cents,
    billingInterval: 'month',
    products: ['hosted_pilot'],
    includedCreditsMicroUsd: 0,
    allowPaygOverage: true,
    checkoutEnabled: true,
    ...(traceNotice !== undefined && { traceNotice }),
  });
  const PLANS = [
    paid('pro', 'Pro', 2000, NOTHING_RECORDED),
    paid('plus', 'Plus', 1000, UNLESS_SHARING),
    paid('basic', 'Basic', 500, RECORDED),
    paid('silent', 'Silent', 700),
  ];
  const onPlan = (plan: (typeof PLANS)[number], traceNotice?: string) => ({
    ...UPGRADEABLE_SNAPSHOT,
    plan,
    ...(traceNotice !== undefined && { traceNotice }),
    subscription: {
      id: 'sub_1',
      planId: plan.planId,
      rail: 'stripe',
      status: 'active',
      currentPeriodEndMs: Date.UTC(2027, 0, 15, 12),
      cancelAtPeriodEnd: false,
      products: ['hosted_pilot'],
      planDisplayName: plan.displayName,
    },
    canChangeSubscription: true,
    availablePlans: PLANS,
  });
  /** Each plan listed to choose, with what is said of it, or null where nothing is. */
  const listed = () =>
    [...host.querySelectorAll('.billing-upgrade-list .billing-plan-item')].map((item) => [
      item.querySelector('.billing-meta > span')?.textContent,
      item.querySelector('.billing-trace-notice')?.textContent ?? null,
    ]);
  const EACH = [
    ['Pro', NOTHING_RECORDED],
    ['Plus', UNLESS_SHARING],
    ['Basic', RECORDED],
    ['Silent', null],
  ];
  function LoadedCard() {
    const billing = useAccountBilling('hosted');
    return billing ? <ProviderBillingCard billing={billing} /> : null;
  }

  it('says of each plan to upgrade to only what the service says of it', () => {
    render(<ProviderBillingCard billing={{ ...UPGRADEABLE_SNAPSHOT, availablePlans: PLANS }} />);
    expect(host.textContent).toContain('Upgrade plan');
    expect(listed()).toEqual(EACH);
    // The plan they are on is one the service says nothing of.
    expect(host.querySelectorAll('.billing-trace-notice')).toHaveLength(3);
  });

  it('says of the plan they have, and of each to switch to, only what the service says', () => {
    const current = paid('current', 'Current', 1500);
    for (const notice of [NOTHING_RECORDED, UNLESS_SHARING, RECORDED]) {
      render(<ProviderBillingCard billing={onPlan(current, notice)} />);
      expect(host.querySelector('.billing-plan-name')?.textContent).toBe('Current');
      expect(host.textContent).toContain('Renews Jan 15, 2027');
      // First on the card, before any other plan's.
      expect(host.querySelector('.billing-trace-notice')?.textContent).toBe(notice);
      expect(host.textContent).toContain('Switch plan');
      expect(listed()).toEqual(EACH);
    }
    // Asked to confirm, what the plan means is still beside its name.
    act(() =>
      host.querySelector<HTMLButtonElement>('button[aria-label="Switch to Basic"]')!.click(),
    );
    expect(host.textContent).toContain('Confirm switch');
    expect(listed()).toEqual(EACH);
  });

  it('claims nothing about recording where the service says nothing', async () => {
    const silent = paid('silent', 'Silent', 700);
    const older = { ...onPlan(silent), availablePlans: [silent, paid('other', 'Other', 900)] };
    render(<ProviderBillingCard billing={older} />);
    expect(host.textContent).toContain('Other');
    expect(host.querySelector('.billing-trace-notice')).toBeNull();
    expect(host.textContent).not.toMatch(/record|conversation|sharing/i);

    // What a host sends is read the same way: its words, trimmed, and nothing for a blank.
    const read = async (billing: object) => {
      backendMock.mockResolvedValue({ accounts: ['hosted'], billing: [billing] });
      await act(async () => {
        root.render(<LoadedCard />);
        await refreshProviderBilling();
      });
    };
    await read({ ...older, traceNotice: `  ${NOTHING_RECORDED} ` });
    expect(host.querySelector('.billing-trace-notice')?.textContent).toBe(NOTHING_RECORDED);
    await read({
      ...older,
      traceNotice: '  ',
      availablePlans: [{ ...older.availablePlans[1], traceNotice: 7 }],
    });
    expect(host.textContent).toContain('Other');
    expect(host.querySelector('.billing-trace-notice')).toBeNull();
  });

  describe('reads the data sharing again as the plan changes', () => {
    const free = { ...UPGRADEABLE_SNAPSHOT, availablePlans: PLANS };
    const upgraded = onPlan(PLANS[0], NOTHING_RECORDED);
    let billing: ProviderBillingSnapshot;
    let sharing: SharingOffer;
    const sharingReads = () =>
      backendMock.mock.calls.filter(([method]) => method === 'provider_sharing').length;
    const readBilling = async (next = billing) => {
      billing = next;
      await act(async () => refreshProviderBilling());
    };

    beforeEach(() => {
      billing = free;
      sharing = {
        account: 'hosted',
        name: 'Hosted',
        signIn: 1,
        offered: true,
        enabled: true,
        version: 3,
        revision: 1,
        title: 'Share my conversations with Hosted',
        disclosure: 'What is shared.',
        asked: true,
      };
      backendMock.mockImplementation(async (method: string) => {
        if (method === 'provider_sharing') return { accounts: ['hosted'], offers: [sharing] };
        if (method === 'provider_billing_change_subscription') {
          billing = onPlan(PLANS[0], NOTHING_RECORDED);
          return {};
        }
        return { accounts: ['hosted'], billing: [billing] };
      });
    });

    it('once for each change, and never while the plan stays', async () => {
      await act(async () => root.render(<LoadedCard />));
      // The first read of an account says nothing changed.
      expect(host.querySelector('.billing-plan-name')?.textContent).toBe('Starter Free');
      expect(sharingReads()).toBe(0);
      await readBilling();
      await readBilling({
        ...free,
        credits: { balanceMicroUsd: 1, overagePaused: false },
        traceNotice: 'Other words.',
      });
      expect(sharingReads()).toBe(0);

      // Upgraded in the browser: found when billing is next read.
      await readBilling(upgraded);
      expect(sharingReads()).toBe(1);
      await readBilling();
      await readBilling();
      expect(sharingReads()).toBe(1);

      // The subscription's own standing counts: paused, it gives the plan no more.
      await readBilling({
        ...upgraded,
        subscription: { ...upgraded.subscription, status: 'paused' },
      });
      expect(sharingReads()).toBe(2);

      // An account that could not be read has not changed plan.
      backendMock.mockImplementationOnce(async () => ({
        accounts: ['hosted'],
        billing: [],
        transient: { hosted: 1 },
      }));
      await readBilling();
      expect(sharingReads()).toBe(2);
      await readBilling(free);
      expect(sharingReads()).toBe(3);
    });

    it('also when it changed while Settings was closed, but not for another sign-in', async () => {
      await act(async () => root.render(<LoadedCard />));
      await act(async () => root.render(null));
      billing = upgraded;
      await act(async () => root.render(<LoadedCard />));
      expect(host.querySelector('.billing-plan-name')?.textContent).toBe('Pro');
      expect(sharingReads()).toBe(1);
      // A new sign-in has the sharing read by itself, whoever's plan it finds.
      await readBilling({ ...free, signIn: 2 });
      expect(sharingReads()).toBe(1);
    });

    it('and shows it at once after a switch', async () => {
      billing = onPlan(paid('current', 'Current', 1500));
      await act(async () =>
        root.render(
          <>
            <LoadedCard />
            <SharedWithProviders />
          </>,
        ),
      );
      const toggle = () => host.querySelector('.sharing-provider input[type="checkbox"]');
      expect(toggle()).toHaveProperty('checked', true);
      const before = sharingReads();
      // The new plan offers no sharing, which the service says of it from the switch on.
      sharing = {
        ...sharing,
        offered: false,
        enabled: false,
        revision: 2,
        title: '',
        disclosure: '',
        notice: NOTHING_RECORDED,
      };
      for (const label of ['Switch to Pro', 'Confirm switch to Pro'])
        await act(async () =>
          host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click(),
        );
      expect(host.textContent).toContain('Switched to Pro.');
      expect(sharingReads()).toBeGreaterThan(before);
      expect(toggle()).toBeNull();
      expect(host.querySelector('.sharing-provider .sharing-notice')?.textContent).toBe(
        NOTHING_RECORDED,
      );
      // Settled: nothing keeps reading.
      const settled = sharingReads();
      await readBilling();
      expect(sharingReads()).toBe(settled);
    });

    it('not after a switch the service refused', async () => {
      billing = onPlan(paid('current', 'Current', 1500));
      await act(async () => root.render(<LoadedCard />));
      const answer = backendMock.getMockImplementation()!;
      backendMock.mockImplementation(async (method: string, params) => {
        if (method === 'provider_billing_change_subscription') throw new Error('No.');
        return answer(method, params);
      });
      for (const label of ['Switch to Pro', 'Confirm switch to Pro'])
        await act(async () =>
          host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click(),
        );
      expect(host.querySelector('[role="alert"]')?.textContent).toBe('No.');
      expect(sharingReads()).toBe(0);
    });
  });
});
