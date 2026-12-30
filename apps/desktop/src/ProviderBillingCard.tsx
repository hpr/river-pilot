import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { openWebUrl } from './openLink';
import {
  buyingBlocked,
  canBuyCredits,
  canManageBillingPortal,
  changeProviderBilling,
  checkReload,
  ReloadRefused,
  lookAgainSoon,
  changeProviderSubscription,
  checkoutProviderBillingTopup,
  checkoutProviderSubscription,
  eligibleSwitchPlans,
  eligibleUpgradePlans,
  formatPlanPrice,
  formatSubscriptionSubtitle,
  openProviderBillingPortal,
  paymentWarning,
  refreshProviderBilling,
  setupProviderAutoReload,
} from './providerBilling';
import {
  BillingControls,
  PrepaidCredits,
  showsPrepaid,
  type ChangeMark,
  Support,
  type RefusedChange,
} from './BillingControls';
import { isSafeHttpsUrl, topupPresetsUsd } from './providerWallets';
import { refreshSharing } from './sharingOffers';
import type { BillingChange, BillingPlanView, ProviderBillingSnapshot } from './types';

/**
 * What the service says a plan means for recording conversations, only ever in its own words:
 * without them the window claims nothing.
 */
function TraceNotice({ of }: { of: { traceNotice?: string } }) {
  return of.traceNotice ? (
    <span className="muted billing-sub billing-trace-notice">{of.traceNotice}</span>
  ) : null;
}

/** Plan, credit balance, and self-serve billing card shown inside Settings → Providers. */
export function ProviderBillingCard({ billing }: { billing: ProviderBillingSnapshot }) {
  const [busy, setBusy] = useState<string | null>(null);
  // Apart from `busy`: nothing else on its way may keep automatic reload from being turned off.
  const [changing, setChanging] = useState<ChangeMark[]>([]);
  const [refused, setRefused] = useState<RefusedChange | null>(null);
  const pending = busy !== null || changing.length > 0;
  const upgradeNoticeId = useId();
  const [confirmSwitch, setConfirmSwitch] = useState<{
    subPlanId: string | null;
    targetPlanId: string;
  } | null>(null);
  const [showTopup, setShowTopup] = useState(false);
  const [customUsd, setCustomUsd] = useState('');
  const [notice, setNotice] = useState('');
  const [noticeUrl, setNoticeUrl] = useState<string | null>(null);
  const [error, setError] = useState('');
  const idRef = useRef({ account: billing.account, signIn: billing.signIn });
  const disposed = useRef(false);

  useEffect(() => {
    disposed.current = false;
    return () => {
      disposed.current = true;
    };
  }, []);

  const upgrades = useMemo(() => eligibleUpgradePlans(billing), [billing]);
  const switches = useMemo(() => eligibleSwitchPlans(billing), [billing]);
  const warning = paymentWarning(billing);
  // Updating an existing payment method doesn't require new checkouts.
  const updatePayment = warning?.update;
  const showPortal = !updatePayment && canManageBillingPortal(billing);
  const showTopupAction = canBuyCredits(billing);
  const presets = useMemo(() => topupPresetsUsd(billing.minTopupUsd), [billing.minTopupUsd]);
  const sameId = (account: string, signIn: number) =>
    !disposed.current && idRef.current.account === account && idRef.current.signIn === signIn;

  const runSwitch = async (plan: BillingPlanView) => {
    const { account, signIn } = billing;
    const expectedCents = plan.unitAmountCents;
    const expectedInterval = plan.billingInterval?.trim();
    if (typeof expectedCents !== 'number' || expectedCents <= 0 || !expectedInterval) return;
    setBusy(`switch-${plan.planId}`);
    setError('');
    setNotice('');
    setNoticeUrl(null);
    try {
      await changeProviderSubscription(
        account,
        signIn,
        plan.planId,
        expectedCents,
        expectedInterval,
        1,
      );
      // The new plan can change what is shared, also once this card is closed and reads no billing.
      void refreshSharing();
      if (!sameId(account, signIn)) return;
      setConfirmSwitch(null);
      setNotice(`Switched to ${plan.displayName}.`);
      await refreshProviderBilling();
    } catch (err) {
      if (sameId(account, signIn)) {
        setError(err instanceof Error ? err.message : String(err));
        await refreshProviderBilling();
      }
    } finally {
      if (sameId(account, signIn)) setBusy(null);
    }
  };

  const runRedirect = async (key: string, call: () => Promise<{ url: string }>, okText: string) => {
    const { account, signIn } = billing;
    setBusy(key);
    setError('');
    setNotice('');
    setNoticeUrl(null);
    let fallback: string | undefined;
    try {
      const view = await call();
      if (!sameId(account, signIn)) return;
      if (!isSafeHttpsUrl(view.url)) throw new Error('Provider returned an invalid billing URL.');
      // Preserve the existing checkout if the browser doesn't start. Never
      // render the payment update URL or an opener error that may contain it.
      if (key !== 'payment') {
        fallback = view.url;
        setNoticeUrl(fallback);
      }
      await openWebUrl(view.url);
      if (sameId(account, signIn)) setNotice(okText);
    } catch (err) {
      if (!sameId(account, signIn)) return;
      if (fallback) setNotice('Could not open your browser automatically. Use this link instead.');
      else if (key === 'payment') setError('Could not open billing. Refresh and try again.');
      else setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (sameId(account, signIn)) setBusy(null);
    }
  };

  const change = async (change: BillingChange): Promise<boolean> => {
    const { account, signIn } = billing;
    const { kind } = change;
    const wasOn = Boolean(billing.autoReload?.enabled);
    const reload = kind === 'set_auto_reload';
    const stops = reload && !change.enabled;
    const mark = stops ? 'turn_off' : kind;
    setChanging((now) => [...now, mark]);
    setRefused(null);
    setNotice('');
    setNoticeUrl(null);
    try {
      await changeProviderBilling(account, signIn, change);
      return true;
    } catch (err) {
      // Without an answer it may have gone through all the same: only the account can say, and
      // what it says is shown instead.
      const unsure = reload && !stops && !wasOn && !(err instanceof ReloadRefused);
      const message = err instanceof Error ? err.message : String(err);
      // A turning off that failed is said by the account, for as long as it is on.
      if (sameId(account, signIn) && !stops && !unsure)
        setRefused({ kind, message, ...(reload && { was: wasOn }) });
      void (unsure ? checkReload(account, signIn) : refreshProviderBilling());
      lookAgainSoon();
      return false;
    } finally {
      if (sameId(account, signIn)) setChanging((now) => now.filter((item) => item !== mark));
    }
  };
  const controls = {
    billing,
    busy: pending,
    changing,
    refused,
    dismiss: (kind: BillingChange['kind']) =>
      setRefused((now) => (now?.kind === kind ? null : now)),
    change,
    setUpCard: () =>
      void runRedirect(
        'card',
        () => setupProviderAutoReload(billing.account, billing.signIn),
        'Opened card setup in your browser. Click Refresh once your card is saved.',
      ),
  };

  const handleCustomTopup = () => {
    const parsed = Number(customUsd.trim());
    if (!Number.isInteger(parsed) || parsed < billing.minTopupUsd) {
      setError(`Enter a whole dollar amount of at least $${billing.minTopupUsd}.`);
      return;
    }
    void runRedirect(
      'topup-custom',
      () => checkoutProviderBillingTopup(billing.account, billing.signIn, parsed * 100),
      `Opened $${parsed} credit checkout in your browser. Click Refresh once payment completes.`,
    );
    setCustomUsd('');
  };

  const portalButton = (
    <button
      type="button"
      className={updatePayment ? 'primary' : undefined}
      disabled={pending}
      onClick={() =>
        void runRedirect(
          updatePayment ? 'payment' : 'portal',
          () => openProviderBillingPortal(billing.account, billing.signIn),
          'Opened billing in your browser. Refresh after you finish.',
        )
      }
    >
      {busy === 'portal' || busy === 'payment'
        ? 'Opening…'
        : updatePayment
          ? 'Update payment method'
          : 'Manage billing…'}
    </button>
  );
  const matchingSub =
    !warning &&
    billing.subscription &&
    billing.plan &&
    billing.subscription.planId === billing.plan.planId
      ? billing.subscription
      : null;

  return (
    <section
      className="provider-limits-card provider-billing-card"
      aria-label={`${billing.name} plan and billing`}
    >
      <div className="provider-limits-card-head">
        <div className="billing-meta">
          <span className="provider-limits-card-title">Plan &amp; billing</span>
          {billing.plan && (
            <>
              <span className="billing-plan-name muted">{billing.plan.displayName}</span>
              {matchingSub && (
                <span className="muted billing-sub">{formatSubscriptionSubtitle(matchingSub)}</span>
              )}
            </>
          )}
        </div>
        {billing.plan && billing.plan.priceKind !== 'free' && (
          <span className="billing-price-badge">{formatPlanPrice(billing.plan)}</span>
        )}
        {showPortal && portalButton}
      </div>
      {billing.plan && <TraceNotice of={billing} />}

      {warning && (
        <div className="billing-warning" role="status">
          <span>
            {warning.text}
            {warning.support && (
              <>
                {' '}
                <Support billing={billing} label="Contact support" /> {warning.support}
              </>
            )}
          </span>
          {updatePayment && portalButton}
        </div>
      )}

      {upgrades.length > 0 && (
        <div className="billing-upgrade-list">
          <span className="muted billing-sub">Upgrade plan</span>
          {upgrades.map((plan) => (
            <div key={plan.planId} className="billing-plan-item">
              <div className="billing-row">
                <div className="billing-meta">
                  <span>{plan.displayName}</span>
                  <span className="muted billing-sub">{formatPlanPrice(plan)}</span>
                </div>
                <button
                  type="button"
                  className="primary"
                  disabled={pending || buyingBlocked(billing)}
                  aria-describedby={buyingBlocked(billing) ? upgradeNoticeId : undefined}
                  onClick={() =>
                    void runRedirect(
                      `sub-${plan.planId}`,
                      () =>
                        checkoutProviderSubscription(billing.account, billing.signIn, plan.planId),
                      `Opened ${plan.displayName} checkout in your browser. Click Refresh once payment completes.`,
                    )
                  }
                >
                  {busy === `sub-${plan.planId}` ? 'Opening…' : 'Upgrade'}
                </button>
              </div>
              <TraceNotice of={plan} />
            </div>
          ))}
          {buyingBlocked(billing) && (
            <p id={upgradeNoticeId} className="muted billing-sub">
              Upgrading is only available in the United States for now.
            </p>
          )}
        </div>
      )}

      {switches.length > 0 && (
        <div className="billing-upgrade-list">
          <span className="muted billing-sub">Switch plan</span>
          {switches.map((plan) => {
            const confirming =
              confirmSwitch?.subPlanId === (billing.subscription?.planId ?? null) &&
              confirmSwitch.targetPlanId === plan.planId;
            const switching = busy === `switch-${plan.planId}`;
            const replacedPlanName =
              billing.subscription?.planDisplayName ||
              (billing.plan?.planId === billing.subscription?.planId
                ? billing.plan?.displayName
                : null) ||
              'your current subscription';
            return (
              <div key={plan.planId} className="billing-plan-item">
                <div className="billing-row">
                  <div className="billing-meta">
                    <span>{plan.displayName}</span>
                    <span className="muted billing-sub">{formatPlanPrice(plan)}</span>
                  </div>
                  {confirming ? (
                    <div className="billing-confirm-actions">
                      <button
                        type="button"
                        className="primary"
                        aria-label={`Confirm switch to ${plan.displayName}`}
                        disabled={pending}
                        onClick={() => void runSwitch(plan)}
                      >
                        {switching ? 'Switching…' : 'Confirm switch'}
                      </button>
                      <button
                        type="button"
                        aria-label={`Cancel switch to ${plan.displayName}`}
                        disabled={pending}
                        onClick={() => setConfirmSwitch(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      aria-label={`Switch to ${plan.displayName}`}
                      disabled={pending}
                      onClick={() => {
                        setError('');
                        setNotice('');
                        setNoticeUrl(null);
                        setConfirmSwitch({
                          subPlanId: billing.subscription?.planId ?? null,
                          targetPlanId: plan.planId,
                        });
                      }}
                    >
                      Switch
                    </button>
                  )}
                </div>
                <TraceNotice of={plan} />
                {confirming && (
                  <p className="muted billing-sub billing-switch-note">
                    Switch from {replacedPlanName} to {plan.displayName} ({formatPlanPrice(plan)})
                    now? Changes take effect immediately: a lower price on the same billing period
                    is credited to your next invoice, while upgrades and billing-period changes are
                    invoiced now on your saved payment method.
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}

      {(showsPrepaid(billing) ||
        billing.credits.overagePaused ||
        (billing.billingControlsEnabled && refused?.kind === 'request_refund')) && (
        <PrepaidCredits
          {...controls}
          add={
            showTopupAction
              ? {
                  open: showTopup,
                  toggle: () => {
                    setShowTopup((open) => !open);
                    setError('');
                  },
                }
              : null
          }
        />
      )}

      {showTopup && showTopupAction && !buyingBlocked(billing) && (
        <div className="wallet-presets" role="group" aria-label="Add billing credits">
          {presets.map((usd) => (
            <button
              key={usd}
              type="button"
              disabled={pending}
              onClick={() =>
                void runRedirect(
                  `topup-${usd}`,
                  () => checkoutProviderBillingTopup(billing.account, billing.signIn, usd * 100),
                  `Opened $${usd} credit checkout in your browser. Click Refresh once payment completes.`,
                )
              }
            >
              ${usd}
            </button>
          ))}
          <label className="wallet-custom-amount">
            <span aria-hidden="true">$</span>
            <input
              aria-label="Custom USD amount"
              type="number"
              inputMode="numeric"
              min={billing.minTopupUsd}
              step="1"
              placeholder={`${billing.minTopupUsd}+`}
              value={customUsd}
              disabled={pending}
              onChange={(e) => {
                setCustomUsd(e.target.value);
                setError('');
              }}
            />
          </label>
          <button
            type="button"
            className="primary"
            disabled={pending || !customUsd.trim()}
            onClick={handleCustomTopup}
          >
            Buy
          </button>
        </div>
      )}

      <BillingControls {...controls} />

      {notice && (
        <p className="muted wallet-status-note" role="status">
          {notice}
          {noticeUrl && isSafeHttpsUrl(noticeUrl) && (
            <>
              {' '}
              <a
                href={noticeUrl}
                rel="noopener noreferrer"
                onClick={(e) => {
                  e.preventDefault();
                  void openWebUrl(noticeUrl).catch((err: unknown) =>
                    console.debug('provider_billing open url failed:', err),
                  );
                }}
              >
                Open in browser
              </a>
            </>
          )}
        </p>
      )}
      {error && (
        <p className="wallet-inline-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
