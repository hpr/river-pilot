import { useEffect, useSyncExternalStore } from 'react';
import { backend } from './api';
import { createProviderStore, parseAccountsList, parseTransientMap } from './providerWatch';
import { isSafeHttpsUrl } from './providerWallets';
import { refreshSharing } from './sharingOffers';
import type {
  BillingAutoReload,
  BillingChange,
  BillingPlanView,
  BillingRedirectView,
  BillingRefundSummary,
  BillingSubscriptionView,
  ProviderBillingList,
  ProviderBillingSnapshot,
} from './types';

const POLL_MS = 5 * 60_000;
const LATE_MS = 10_000;
const VISIBILITY_STALE_MS = 60_000;
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const int = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : null);

/** Formats a plan's recurring or free price for badges and upgrade rows. */
export function formatPlanPrice(plan: BillingPlanView): string {
  if (plan.priceKind === 'free') return 'Free';
  const cents = plan.unitAmountCents;
  if (typeof cents !== 'number' || !Number.isFinite(cents) || cents <= 0) {
    return plan.priceKind === 'usage_only' ? 'Pay as you go' : 'Paid';
  }
  const dollars =
    cents % 100 === 0
      ? `$${(cents / 100).toLocaleString('en-US')}`
      : `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return plan.billingInterval?.trim() ? `${dollars}/${plan.billingInterval.trim()}` : dollars;
}

/**
 * Payment status belongs to the subscription, even when the effective plan is free. `support` is
 * what follows "Contact support", where that is what to do.
 */
export function paymentWarning(billing: ProviderBillingSnapshot) {
  const sub = billing.subscription;
  if (!sub) return null;
  // A dispute pauses both the subscription and the wallet. Replacing the
  // card cannot restore access in that case.
  if (sub.status === 'paused' && billing.credits.overagePaused) {
    return {
      text: 'Billing is paused on this account.',
      support: 'to restore access.',
      update: false,
    };
  }
  const deadline = sub.graceUntilMs;
  const grace =
    deadline && deadline > 0 && Number.isSafeInteger(deadline) && deadline <= 8.64e15
      ? new Date(deadline)
      : null;
  if (sub.status !== 'past_due' && sub.status !== 'paused' && !grace) return null;
  let text =
    sub.status === 'paused'
      ? 'Your subscription is paused. Your payment method may need attention.'
      : 'Your subscription payment needs attention.';
  if (grace) {
    const when = grace.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    text += ` Your grace period ${grace.getTime() > Date.now() ? 'ends' : 'ended'} ${when}.`;
  }
  const support = billing.canOpenPortal ? undefined : 'for help with billing.';
  return { text, support, update: billing.canOpenPortal };
}

/** Formats a matching subscription's renewal, cancellation, or grant-end line. */
export function formatSubscriptionSubtitle(sub: BillingSubscriptionView): string {
  const endMs = int(sub.currentPeriodEndMs);
  const dateText =
    endMs && endMs > 0
      ? new Date(endMs).toLocaleDateString('en-US', {
          month: 'short',
          day: 'numeric',
          year: 'numeric',
        })
      : null;
  if (sub.rail === 'admin_grant' && dateText) return `Ends ${dateText}`;
  if (sub.cancelAtPeriodEnd && dateText) return `Cancels ${dateText}`;
  if (dateText) return `Renews ${dateText}`;
  return sub.status ? sub.status[0].toUpperCase() + sub.status.slice(1) : '';
}

/** Paid plans eligible for self-serve subscription checkout for `billing`. */
export function eligibleUpgradePlans(billing: ProviderBillingSnapshot): BillingPlanView[] {
  if (!billing.checkoutEnabled || !billing.canCheckoutSubscription) return [];
  if (billing.subscription && billing.subscription.rail !== 'admin_grant') return [];
  return (billing.availablePlans ?? []).filter(
    (p) => p.checkoutEnabled && p.priceKind !== 'free' && p.planId !== billing.plan?.planId,
  );
}

/**
 * Paid recurring plans eligible for an in-place Stripe subscription switch.
 * Returns empty unless an active/trialing, non-canceling Stripe subscription
 * exists, switching is enabled and not frozen, and at least one other eligible
 * recurring plan with a known price and interval covers every product on the
 * current subscription.
 */
export function eligibleSwitchPlans(billing: ProviderBillingSnapshot): BillingPlanView[] {
  if (!billing.checkoutEnabled || !billing.canChangeSubscription || billing.credits.overagePaused) {
    return [];
  }
  const sub = billing.subscription;
  if (!sub || sub.rail !== 'stripe' || sub.cancelAtPeriodEnd) return [];
  if (sub.status !== 'active' && sub.status !== 'trialing') return [];
  const currentProducts = sub.products ?? [];
  if (currentProducts.length === 0) return [];
  return (billing.availablePlans ?? []).filter(
    (p) =>
      p.checkoutEnabled &&
      p.priceKind === 'recurring' &&
      typeof p.unitAmountCents === 'number' &&
      p.unitAmountCents > 0 &&
      Boolean(p.billingInterval?.trim()) &&
      p.planId !== sub.planId &&
      currentProducts.every((prod) => (p.products ?? []).includes(prod)),
  );
}

/** Whether the billing portal button should be offered for `billing`. */
export function canManageBillingPortal(billing: ProviderBillingSnapshot): boolean {
  // Someone who never paid has no invoice or card to manage. An older service does not say.
  if (!billing.canOpenPortal || billing.hasBillingHistory === false) return false;
  const sub = billing.subscription;
  if (!billing.checkoutEnabled) return false;
  return (
    !sub || sub.rail === 'stripe' || billing.paygEligible || billing.credits.balanceMicroUsd > 0
  );
}

/** Whether the account can buy credits here. */
export const canBuyCredits = (billing: ProviderBillingSnapshot): boolean =>
  billing.checkoutEnabled && billing.canCheckoutTopup && billing.paygEligible;

/**
 * Whether the service refuses to sell credits where this customer is: only when it says so. While
 * it cannot tell where that is, buying stays open, and the service's own answer says to try again.
 */
export const buyingBlocked = ({
  billingCountryGate: gate,
}: Pick<ProviderBillingSnapshot, 'billingCountryGate'>): boolean =>
  gate?.enforced === true && gate.allowed === false && gate.reason !== 'country_unavailable';

/**
 * The bought part of the balance. An older daemon or service sends only the whole, which may hold
 * credits nobody paid for: those are never shown in dollars, so then it is not known.
 */
export const boughtMicroUsd = ({ credits }: ProviderBillingSnapshot): number | null =>
  credits.purchasedBalanceMicroUsd ?? null;

/**
 * Whether some of the balance may be the owner's own money, though nothing says how much. Someone
 * who cannot buy credits, and by all that is known never paid, was given what they have.
 */
export const boughtUnclear = (billing: ProviderBillingSnapshot): boolean => {
  const { purchasedBalanceMicroUsd, hasPurchasedCredits, balanceMicroUsd } = billing.credits;
  return (
    purchasedBalanceMicroUsd === undefined &&
    hasPurchasedCredits !== false &&
    balanceMicroUsd > 0 &&
    (canBuyCredits(billing) || hasPurchasedCredits === true || billing.hasBillingHistory === true)
  );
};

/** Whether the account has ever bought credits. Until it has, only buying some is offered. */
export const hasBoughtCredits = (billing: ProviderBillingSnapshot): boolean =>
  billing.credits.hasPurchasedCredits ??
  ((boughtMicroUsd(billing) ?? 0) > 0 || (billing.spendLimit?.monthSpentMicroUsd ?? 0) > 0);

/** The monthly limit, once the account has bought credits or has a limit set. */
export const shownSpendLimit = (billing: ProviderBillingSnapshot) =>
  billing.spendLimit &&
  (billing.spendLimit.monthlyLimitMicroUsd !== null || hasBoughtCredits(billing))
    ? billing.spendLimit
    : null;

/** Automatic reload, where it is offered, and wherever it is on so it can be turned off. */
export const shownAutoReload = (billing: ProviderBillingSnapshot) =>
  billing.autoReload &&
  (billing.autoReload.enabled ||
    billing.autoReload.inFlightReload ||
    billing.reloadUnsure ||
    (billing.autoReload.eligible && hasBoughtCredits(billing)))
    ? billing.autoReload
    : null;

const REFUND_RESULT_SHOWN_MS = 30 * 86_400_000;

/** Refunds, while one can be asked for, is being reviewed, or was decided in the last 30 days. */
export function shownRefund(billing: ProviderBillingSnapshot): BillingRefundSummary | null {
  const refund = billing.refundSummary;
  if (!refund?.enabled) return null;
  const result = refund.latestResult;
  const latestResult =
    result &&
    ['resolved', 'declined'].includes(result.status) &&
    Date.now() - result.resolvedAtMs < REFUND_RESULT_SHOWN_MS
      ? result
      : null;
  return refund.eligible || refund.openRequest || latestResult ? { ...refund, latestResult } : null;
}

function sanitizePlan(raw: unknown): BillingPlanView | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Partial<BillingPlanView>;
  const [planId, displayName] = [str(c.planId), str(c.displayName)];
  if (!planId || !displayName) return null;
  const cents = int(c.unitAmountCents);
  const traceNotice = str(c.traceNotice);
  return {
    planId,
    displayName,
    priceKind: str(c.priceKind) ?? 'free',
    unitAmountCents: cents !== null && cents >= 0 ? cents : null,
    billingInterval: str(c.billingInterval),
    products: Array.isArray(c.products) ? c.products.map(str).filter((p): p is string => !!p) : [],
    includedCreditsMicroUsd: Math.max(0, int(c.includedCreditsMicroUsd) ?? 0),
    allowPaygOverage: Boolean(c.allowPaygOverage),
    checkoutEnabled: Boolean(c.checkoutEnabled),
    ...(traceNotice && { traceNotice }),
  };
}

/** A part the daemon has read and checked, or null where it sent none. */
const part = <T extends object>(raw: T | null | undefined): T | null =>
  raw && typeof raw === 'object' ? raw : null;

/** Each account's last try to turn automatic reload on that got no answer. */
const unanswered = new Map<string, { signIn: number; revision: number; order: number }>();
/** Changes to automatic reload are numbered as they are made: answers can come in another order. */
let made = 0;
/** The number of each account's last one that was taken, or settled by a read. */
const taken = new Map<string, number>();

/**
 * Whether such a try may still be taken. Only a new revision settles it, and turning automatic
 * reload off gives one: neither closing the controls nor a service that sends none does. After
 * another sign-in it may be someone else who looks, who tried nothing.
 */
function mayStillTurnOn(account: string, signIn: number, reload: BillingAutoReload | null) {
  const tried = unanswered.get(account);
  if (!tried) return false;
  const revision = reload?.revision ?? tried.revision;
  if (tried.signIn === signIn && tried.revision === revision) return true;
  // An answer to what was made before it still comes too late.
  taken.set(account, tried.order);
  unanswered.delete(account);
  return false;
}

/** A try to turn automatic reload off, by its number, and what came of it once that is known. */
interface TurnOff {
  order: number;
  wasOn: boolean;
  failed?: { reason: string; refused: boolean };
}
/**
 * Each account's tries to turn automatic reload off, from the last one that worked, or from when
 * the account was last read as off. They are compared only with each other: what else is changed
 * in between does not make one that failed any less so. The last to fail is what is said.
 */
const turnOffs = new Map<string, { signIn: number; tries: TurnOff[] }>();

/** The account, with what is said of those. After another sign-in it may be someone else. */
function withStillOn(billing: ProviderBillingSnapshot): ProviderBillingSnapshot {
  const { account, signIn, autoReload, reloadUnsure } = billing;
  const kept = turnOffs.get(account);
  const tries = kept?.signIn === signIn ? kept.tries : [];
  const last = tries.findLast(({ failed }) => failed);
  const off = autoReload?.enabled === false && !reloadUnsure;
  return {
    ...billing,
    stillOn:
      last?.failed && !off
        ? {
            reason: last.failed.reason,
            // One without an answer, or still waiting for it, may have turned it off.
            certain: last.wasOn && tries.every(({ failed }) => failed?.refused),
          }
        : undefined,
  };
}

/** Automatic reload where it is not offered: all that can be done is to turn it off. */
const NOT_OFFERED: BillingAutoReload = {
  eligible: false,
  enabled: false,
  thresholdMicroUsd: null,
  reloadAmountMicroUsd: null,
  card: null,
  pausedReason: null,
  consecutiveFailures: 0,
  nextAttemptAtMs: null,
  inFlightReload: false,
  limits: null,
};

/**
 * What an account it is not open to may see of it: nothing, or what turns it off for one that has
 * it on or may have. Nobody may be charged with no way here to stop it.
 */
const onlyToTurnOff = (reload: BillingAutoReload | null, unsure: boolean) =>
  unsure || reload?.enabled || reload?.inFlightReload
    ? {
        ...NOT_OFFERED,
        ...(reload && {
          enabled: reload.enabled,
          revision: reload.revision,
          thresholdMicroUsd: reload.thresholdMicroUsd,
          reloadAmountMicroUsd: reload.reloadAmountMicroUsd,
          inFlightReload: reload.inFlightReload,
        }),
      }
    : null;

let readings = 0;

function sanitizeSnapshot(raw: unknown): ProviderBillingSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Partial<ProviderBillingSnapshot>;
  if (typeof c.account !== 'string' || !c.account || typeof c.name !== 'string' || !c.name)
    return null;
  const minTopup = int(c.minTopupUsd);
  const s = c.subscription && typeof c.subscription === 'object' ? c.subscription : null;
  const subEnd = int(s?.currentPeriodEndMs);
  const subscription: BillingSubscriptionView | null =
    s && str(s.id) && str(s.planId) && str(s.status)
      ? {
          id: str(s.id)!,
          planId: str(s.planId)!,
          rail: str(s.rail) ?? '',
          status: str(s.status)!,
          currentPeriodEndMs: subEnd && subEnd > 0 ? subEnd : null,
          graceUntilMs: s.graceUntilMs,
          cancelAtPeriodEnd: Boolean(s.cancelAtPeriodEnd),
          products: Array.isArray(s.products)
            ? s.products.map(str).filter((p): p is string => !!p)
            : [],
          planDisplayName: str(s.planDisplayName),
        }
      : null;
  const open = c.billingControlsEnabled === true;
  const reload = part(c.autoReload);
  const signIn = int(c.signIn) ?? 0;
  const unsure = mayStillTurnOn(c.account, signIn, reload);
  if (reload?.enabled === false && !unsure) turnOffs.delete(c.account);
  const billingCountryGate = part(c.billingCountryGate);
  const plan = sanitizePlan(c.plan);
  const traceNotice = str(c.traceNotice) ?? plan?.traceNotice;
  // A service that gives no revision could take a late try to turn it on after it was turned off,
  // or charge twice.
  const autoReload =
    open && typeof reload?.revision === 'number' ? reload : onlyToTurnOff(reload, unsure);
  return {
    account: c.account,
    name: c.name,
    signIn,
    reading: ++readings,
    checkoutEnabled: Boolean(c.checkoutEnabled),
    paygEligible: Boolean(c.paygEligible),
    minTopupUsd: minTopup && minTopup >= 1 ? minTopup : 10,
    plan,
    ...(traceNotice && { traceNotice }),
    subscription,
    credits: {
      balanceMicroUsd: Math.max(0, int(c.credits?.balanceMicroUsd) ?? 0),
      overagePaused: Boolean(c.credits?.overagePaused),
      ...(typeof c.credits?.purchasedBalanceMicroUsd === 'number' && {
        purchasedBalanceMicroUsd: Math.max(0, int(c.credits.purchasedBalanceMicroUsd) ?? 0),
      }),
      ...(typeof c.credits?.hasPurchasedCredits === 'boolean' && {
        hasPurchasedCredits: c.credits.hasPurchasedCredits,
      }),
    },
    availablePlans: Array.isArray(c.availablePlans)
      ? c.availablePlans.map(sanitizePlan).filter((p): p is BillingPlanView => !!p)
      : [],
    canCheckoutSubscription: Boolean(c.canCheckoutSubscription),
    canChangeSubscription: Boolean(c.canChangeSubscription),
    canCheckoutTopup: Boolean(c.canCheckoutTopup),
    canOpenPortal: Boolean(c.canOpenPortal),
    ...(typeof c.hasBillingHistory === 'boolean' && { hasBillingHistory: c.hasBillingHistory }),
    ...(isSafeHttpsUrl(c.supportUrl) && { supportUrl: c.supportUrl }),
    billingCountryGate,
    ...(open && {
      billingControlsEnabled: true,
      spendLimit: part(c.spendLimit),
      refundSummary: part(c.refundSummary),
    }),
    autoReload,
    // Only where it can be turned on again does it say to try.
    reloadUnsure: !unsure
      ? undefined
      : autoReload?.eligible && !buyingBlocked({ billingCountryGate })
        ? 'pending'
        : 'unread',
  };
}

/**
 * The plan each account was last read on, and the sign-in it was read under. Kept while nothing
 * shows billing: a plan changed meanwhile, as in the browser, still counts at the next read.
 */
const plansRead = new Map<string, { signIn: number; plan: string }>();

/**
 * Reads the data sharing again once an account is on another plan, which can turn sharing off or
 * offer none: the model menu, the status bar and Settings → Privacy show it from there. An
 * account's first read says nothing changed, and a new sign-in has it read anyway.
 */
function notePlans(entries: readonly ProviderBillingSnapshot[]) {
  let changed = false;
  for (const { account, signIn, plan: on, subscription } of entries) {
    const plan = JSON.stringify([on?.planId, subscription?.planId, subscription?.status]);
    const last = plansRead.get(account);
    if (last?.signIn === signIn && last.plan !== plan) changed = true;
    plansRead.set(account, { signIn, plan });
  }
  if (changed) void refreshSharing();
}

const store = createProviderStore<ProviderBillingSnapshot>({
  label: 'provider_billing',
  method: 'provider_billing',
  forceMethod: 'refresh_provider_billing',
  forceWhenMissing: true,
  forceWhile: () => unanswered.size > 0,
  pollMs: POLL_MS,
  visibilityStaleMs: VISIBILITY_STALE_MS,
  requireWatching: true,
  filterUnknownSignIn: true,
  clearOnStop: true,
  // Nobody may lose the way to turn automatic reload off because billing cannot be read.
  keepHeld: true,
  listenResync: true,
  clearListenersOnReset: true,
  onPublish: notePlans,
  parseRead(raw) {
    const read = raw as Partial<ProviderBillingList> | undefined;
    return {
      accounts: parseAccountsList(read?.accounts),
      entries: Array.isArray(read?.billing)
        ? read.billing
            .map(sanitizeSnapshot)
            .filter((s): s is ProviderBillingSnapshot => !!s)
            .map(withStillOn)
        : [],
      transient: parseTransientMap(read?.transient),
    };
  },
});

/** Reads every account because its owner asked, or changed something. */
export const refreshProviderBilling = (): Promise<void> => store.refresh(true);

async function checkedRedirect(
  method: string,
  params: Record<string, unknown>,
): Promise<BillingRedirectView> {
  const view = await backend<BillingRedirectView>(method, params);
  if (!isSafeHttpsUrl(view?.url))
    throw new Error('Provider returned an unsafe or invalid billing URL.');
  return view;
}

export const checkoutProviderSubscription = (account: string, signIn: number, planId: string) =>
  checkedRedirect('provider_billing_checkout_subscription', { account, signIn, planId });
export const changeProviderSubscription = (
  account: string,
  signIn: number,
  planId: string,
  expectedUnitAmountCents: number,
  expectedBillingInterval: string,
  expectedQuantity: number,
) =>
  backend<BillingSubscriptionView>('provider_billing_change_subscription', {
    account,
    signIn,
    planId,
    expectedUnitAmountCents,
    expectedBillingInterval,
    expectedQuantity,
  });
export const checkoutProviderBillingTopup = (
  account: string,
  signIn: number,
  amountCents: number,
) => checkedRedirect('provider_billing_checkout_topup', { account, signIn, amountCents });
export const openProviderBillingPortal = (account: string, signIn: number) =>
  checkedRedirect('provider_billing_portal', { account, signIn });

export function useAccountBilling(
  account: string | undefined,
): ProviderBillingSnapshot | undefined {
  const all = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  useEffect(() => store.watch(), []);
  return account && all ? all.find((entry) => entry.account === account) : undefined;
}

export function resetProviderBillingForTests() {
  unanswered.clear();
  turnOffs.clear();
  plansRead.clear();
  store.resetForTest();
}

/** Opens the page that saves a card for automatic reload. It charges nothing. */
export const setupProviderAutoReload = (account: string, signIn: number) =>
  checkedRedirect('provider_billing_auto_reload_setup', { account, signIn });

const changes: Record<BillingChange['kind'], (params: object) => Promise<unknown>> = {
  set_spend_limit: (params) => backend('provider_billing_set_spend_limit', params),
  set_auto_reload: (params) => backend('provider_billing_set_auto_reload', params),
  request_refund: (params) => backend('provider_billing_request_refund', params),
};

/** The account once the service has taken `change`, as far as can be told without reading it. */
function afterChange(
  billing: ProviderBillingSnapshot,
  change: Exclude<BillingChange, { kind: 'request_refund' }>,
  answered: number | null,
  newest: { limit: boolean; reload: boolean },
): ProviderBillingSnapshot {
  const { spendLimit, autoReload } = billing;
  const limited = (monthlyLimitMicroUsd: number | null) =>
    spendLimit && {
      ...spendLimit,
      monthlyLimitMicroUsd,
      remainingMicroUsd:
        monthlyLimitMicroUsd === null
          ? null
          : Math.max(0, monthlyLimitMicroUsd - spendLimit.monthSpentMicroUsd),
    };
  if (newest.limit && 'monthlyLimitMicroUsd' in change)
    billing = {
      ...billing,
      limitRevision: answered ?? billing.limitRevision,
      spendLimit: limited(change.monthlyLimitMicroUsd),
    };
  if (change.kind === 'set_spend_limit' || !newest.reload) return billing;
  // The controls may have closed while it was on its way.
  const reload = autoReload ?? NOT_OFFERED;
  const answeredRevision = answered ?? billing.answeredRevision;
  if (!change.enabled)
    return {
      ...billing,
      answeredRevision,
      reloadUnsure: undefined,
      autoReload: { ...reload, enabled: false },
    };
  const { thresholdMicroUsd, reloadAmountMicroUsd } = change;
  return {
    ...billing,
    answeredRevision,
    reloadUnsure: undefined,
    autoReload: {
      ...reload,
      enabled: true,
      thresholdMicroUsd,
      reloadAmountMicroUsd,
      pausedReason: null,
    },
  };
}

/** The account once the service has taken a refund request, sent when it was as `before`. */
function afterRefundRequest(
  billing: ProviderBillingSnapshot,
  requestedMicroUsd: number,
  newest: boolean,
  before: ProviderBillingSnapshot | undefined,
): ProviderBillingSnapshot {
  const { autoReload, refundSummary } = billing;
  const resultOf = (held: typeof before) => held?.refundSummary?.latestResult?.resolvedAtMs;
  // A read since may have found it already, and even what was decided.
  const found = refundSummary?.openRequest || resultOf(billing) !== resultOf(before);
  return {
    ...billing,
    ...(refundSummary &&
      !found && {
        refundSummary: {
          ...refundSummary,
          eligible: false,
          openRequest: { requestedMicroUsd, createdAtMs: Date.now() },
        },
      }),
    // The service turns automatic reload off with the request.
    ...(newest && {
      reloadUnsure: undefined,
      offForRefund: true,
      autoReload: autoReload?.enabled
        ? {
            ...autoReload,
            enabled: false,
            // Nothing is said of refunds once the controls are closed.
            pausedReason: billing.billingControlsEnabled ? 'refund_requested' : null,
          }
        : autoReload,
    }),
  };
}

const revisionOf = (billing: ProviderBillingSnapshot | undefined) =>
  billing?.autoReload?.revision ?? null;

/** The service did not turn automatic reload on, and will not. After any other error it may. */
export class ReloadRefused extends Error {}

/** Makes one of the changes an account's owner can make to how it buys credits, and shows it. */
export async function changeProviderBilling(
  account: string,
  signIn: number,
  change: BillingChange,
): Promise<void> {
  const { kind, ...values } = change;
  const turns = change.kind === 'set_auto_reload';
  const turnsOn = change.kind === 'set_auto_reload' && change.enabled;
  const stops = turns && !turnsOn;
  const before = store.snapshot()?.find((held) => held.account === account);
  let answered: number | null = null;
  const order = ++made;
  const attempt: TurnOff | null = stops
    ? { order, wasOn: Boolean(before?.autoReload?.enabled) }
    : null;
  if (attempt) {
    const kept = turnOffs.get(account);
    const tries = kept?.signIn === signIn ? kept.tries : [];
    turnOffs.set(account, { signIn, tries: [...tries, attempt] });
    // Only what is read from now on can say that it is off after all.
    store.overtake();
    store.patch(account, signIn, withStillOn);
  }
  // Whether one made after it was taken, or may be: its answer then says nothing of now.
  const outdone = () =>
    turns && Math.max(unanswered.get(account)?.order ?? 0, taken.get(account) ?? 0) > order;
  try {
    const answer = await changes[kind]({ account, signIn, ...values });
    const { refused, revision } = (answer ?? {}) as { refused?: unknown; revision?: unknown };
    if (typeof refused === 'string') throw new ReloadRefused(refused);
    answered = int(revision);
  } catch (error) {
    if (turnsOn && !(error instanceof ReloadRefused) && !outdone())
      unanswered.set(account, { signIn, revision: change.revision, order });
    if (attempt) {
      const reason = error instanceof Error ? error.message : String(error);
      attempt.failed = { reason, refused: error instanceof ReloadRefused };
      store.patch(account, signIn, withStillOn);
    }
    throw error;
  }
  const kept = turnOffs.get(account);
  // Asking for a refund turns it off as well. Neither says anything of a try made since.
  if (kept && (attempt || change.kind === 'request_refund'))
    kept.tries = kept.tries.filter((later) => later.order > order);
  const late = outdone();
  if (turns && !late) {
    unanswered.delete(account);
    taken.set(account, order);
  }
  void store.reread(account, signIn, (held) => {
    // Every change to automatic reload or the limit raises the revision, whichever computer makes
    // it, and the highest one shows. An answer that names none is newer only while no read has
    // brought another since it was sent. Where the account names none, any read since may be the
    // newer one, and the answer may only say that automatic reload is on.
    const read = revisionOf(held);
    const unread = read === null ? held.reading === before?.reading : read === revisionOf(before);
    if (change.kind === 'request_refund') {
      // Without a revision, it may have been turned on again since.
      const newest = unread && read !== null;
      return withStillOn(afterRefundRequest(held, change.requestedMicroUsd, newest, before));
    }
    const newerThan = (shown = read, orElse = false) =>
      answered !== null && shown !== null ? answered > shown : !late && (unread || orElse);
    return withStillOn(
      afterChange(held, change, answered, {
        limit: newerThan(held.limitRevision),
        // The service refuses to turn it on from a revision before a refund request.
        reload:
          newerThan(held.answeredRevision, turnsOn && read === null) &&
          !(turnsOn && held.offForRefund),
      }),
    );
  });
}

/** Reads an account again after turning automatic reload on got no answer. */
export async function checkReload(account: string, signIn: number) {
  await store.reread(account, signIn, (held) => ({
    ...held,
    autoReload: held.autoReload ?? NOT_OFFERED,
    reloadUnsure: 'checking',
  }));
  store.patch(account, signIn, (held) =>
    held.reloadUnsure === 'checking' ? { ...held, reloadUnsure: 'unread' } : held,
  );
}

/** Reads every account once more a little later: a change without an answer may still be taken. */
export const lookAgainSoon = () => void setTimeout(() => void refreshProviderBilling(), LATE_MS);

/** Reads an account again before its card is named in terms to agree to. */
export const checkCard = (account: string, signIn: number) =>
  store.reread(account, signIn, (held) => ({ ...held, cardUnchecked: true }));
