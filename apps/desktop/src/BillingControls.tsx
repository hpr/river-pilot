import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { formatCardSummary, formatMicroUsd } from './providerWallets';
import { PageLink } from './PageLink';
import {
  boughtMicroUsd,
  boughtUnclear,
  buyingBlocked,
  canBuyCredits,
  checkCard,
  hasBoughtCredits,
  shownAutoReload,
  shownRefund,
  shownSpendLimit,
} from './providerBilling';
import type { BillingAutoReload, BillingChange, ProviderBillingSnapshot } from './types';

export type ChangeMark = BillingChange['kind'] | 'turn_off';

/** A change the service did not take, or gave no answer to. */
export interface RefusedChange {
  kind: BillingChange['kind'];
  message: string;
  /** Whether automatic reload was on, for a change to it: once it is turned, this is moot. */
  was?: boolean;
}

interface ControlProps {
  billing: ProviderBillingSnapshot;
  /** Something is on its way: nothing else starts but turning automatic reload off. */
  busy: boolean;
  /** The changes that are. Turning automatic reload off never waits for another. */
  changing: readonly ChangeMark[];
  refused: RefusedChange | null;
  /** Takes back what `refused` says. */
  dismiss(): void;
  /** Makes a change, and says whether the service took it: a form stays open until it does. */
  change(change: BillingChange): Promise<boolean>;
  /** Opens the page that saves a card. */
  setUpCard(): void;
}

type ReloadProps = ControlProps & { raiseLimit(): void };

const DOLLAR = 1_000_000;
const MAX_LIMIT = 1_000_000 * DOLLAR;
/** What the daemon takes. */
const MAX_NOTE = 500;
const BACK_ON = ' You can turn it back on at any time.';
const NOT_SOLD_HERE = 'Buying credits is only available in the United States for now.';

/** `$25` for whole dollars, `$7.40` otherwise. */
export const dollars = (microUsd: number) => formatMicroUsd(microUsd).replace(/\.00$/, '');

/** The amount typed in a field, in whole cents, or null when it is not one. */
export function parseDollars(text: string): number | null {
  const match = /^\s*(\d{1,7})(?:\.(\d{1,2}))?\s*$/.exec(text);
  if (!match) return null;
  return Number(match[1]) * DOLLAR + Number((match[2] ?? '').padEnd(2, '0')) * 10_000;
}

const typed = (microUsd: number) => dollars(microUsd).replace(/[$,]/g, '');

/** The day a UTC month starts, in UTC, where the service counts it. */
const utcDay = (ms: number) =>
  `${new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })} (UTC)`;

/** Gives the focus back to what a form was opened from, or left in its place, once it closes. */
function useReturnFocus<T extends HTMLElement & { disabled?: boolean }>(
  open: boolean,
  busy: boolean,
) {
  const opener = useRef<T>(null);
  const wasOpen = useRef(open);
  const owed = useRef(false);
  useEffect(() => {
    if (wasOpen.current !== open) owed.current = !open;
    wasOpen.current = open;
    if (!owed.current) return;
    const ready = opener.current && !opener.current.disabled;
    // What closed the form may still be on its way, and hold the control until it is done.
    if (!ready && busy) return;
    owed.current = false;
    // The focus is not taken from wherever the owner has gone on to since.
    if (ready && (!document.activeElement || document.activeElement === document.body))
      opener.current!.focus();
  });
  return opener;
}

/** Words that say to contact support, linked to where the service gives it. */
export function Support({ billing, label }: { billing: ProviderBillingSnapshot; label: string }) {
  return billing.supportUrl ? <PageLink url={billing.supportUrl} label={label} /> : label;
}

function Amount({
  label,
  value,
  change,
  suffix,
  first,
  error,
}: {
  label: string;
  value: string;
  change(value: string): void;
  suffix?: string;
  /** Takes the focus as its form opens. */
  first?: boolean;
  /** The id of what is wrong with it. */
  error?: string | false;
}) {
  const id = useId();
  return (
    <div className="billing-field">
      <label htmlFor={id}>{label}</label>
      <span className="wallet-custom-amount">
        <span aria-hidden="true">$</span>
        <input
          id={id}
          type="text"
          inputMode="decimal"
          value={value}
          autoFocus={first}
          aria-invalid={error ? true : undefined}
          aria-describedby={error || undefined}
          onChange={(event) => change(event.target.value)}
        />
        {suffix && <span>{suffix}</span>}
      </span>
    </div>
  );
}

/** Something only the account's owner can put right, and the button that does it. */
function Attention({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="billing-warning billing-attention" role="status">
      <div>
        <strong>{title}</strong>
        <p>{children}</p>
      </div>
      {action}
    </div>
  );
}

function Refusal({
  kind,
  refused,
}: {
  kind: BillingChange['kind'];
  refused: RefusedChange | null;
}) {
  return refused?.kind === kind ? (
    <p className="wallet-inline-error" role="alert">
      {refused.message}
    </p>
  ) : null;
}

/** What was bought and not yet used, with the way to add more and to ask for it back. */
export function PrepaidCredits({
  add,
  ...props
}: ControlProps & { add?: { open: boolean; toggle(): void } | null }) {
  const { billing, busy } = props;
  const blockedId = useId();
  const paused = billing.credits.overagePaused;
  const bought = hasBoughtCredits(billing) ? boughtMicroUsd(billing) : null;
  const blocked = Boolean(add) && buyingBlocked(billing);
  return (
    <section className="billing-control" aria-label="Prepaid credits">
      <div className="billing-row">
        <div className="billing-meta">
          <span className="billing-control-title">Prepaid credits</span>
          {(bought !== null || paused) && (
            <span className="billing-credits-val">
              {bought !== null && (
                <strong className="billing-balance">{formatMicroUsd(bought)}</strong>
              )}
              {paused && <span className="billing-paused-badge">Overage paused</span>}
            </span>
          )}
        </div>
        {add && (
          <button
            type="button"
            disabled={busy || blocked}
            aria-describedby={blocked ? blockedId : undefined}
            onClick={add.toggle}
          >
            {add.open && !blocked ? 'Hide top-up' : 'Add credits…'}
          </button>
        )}
      </div>
      {boughtUnclear(billing) && (
        <p className="muted billing-sub">Your prepaid balance can’t be shown right now.</p>
      )}
      {blocked && (
        <p id={blockedId} className="muted billing-sub">
          {NOT_SOLD_HERE}
        </p>
      )}
      <Refund {...props} />
    </section>
  );
}

function SpendLimit({
  billing,
  busy,
  changing,
  refused,
  dismiss,
  change,
  draft,
  setDraft,
}: ControlProps & { draft: string | null; setDraft(draft: string | null): void }) {
  const limit = shownSpendLimit(billing);
  const opener = useReturnFocus<HTMLButtonElement>(draft !== null, busy);
  const errorId = useId();
  if (!limit) return null;
  const set = limit.monthlyLimitMicroUsd;
  const reload = billing.autoReload?.enabled ? billing.autoReload : null;
  const minimum = Math.max(
    10 * DOLLAR,
    billing.minTopupUsd * DOLLAR,
    reload?.reloadAmountMicroUsd ?? 0,
  );
  const amount = draft === null ? null : parseDollars(draft);
  const valid = amount !== null && amount >= minimum && amount <= MAX_LIMIT;
  const wrong = draft?.trim() !== '' && !valid;
  const saving = changing.includes('set_spend_limit');
  const save = async (monthlyLimitMicroUsd: number | null) => {
    if (await change({ kind: 'set_spend_limit', monthlyLimitMicroUsd })) setDraft(null);
  };
  return (
    <section className="billing-control" aria-label="Monthly spend limit">
      <div className="billing-row">
        <div className="billing-meta">
          <span className="billing-control-title">Monthly spend limit</span>
          <span className="muted billing-sub">
            {set === null
              ? 'Cap how much you can spend on credits each month.'
              : `${formatMicroUsd(limit.monthSpentMicroUsd)} of credits bought this month · Resets ${utcDay(limit.resetsAtMs)}`}
          </span>
        </div>
        {draft === null && (
          <div className="billing-confirm-actions">
            {set !== null && <span className="billing-amount">{dollars(set)}/month</span>}
            <button
              ref={opener}
              type="button"
              aria-label={set === null ? undefined : 'Edit monthly spend limit'}
              disabled={busy}
              onClick={() => setDraft(set === null ? '' : typed(set))}
            >
              {set === null ? 'Set limit…' : 'Edit…'}
            </button>
          </div>
        )}
      </div>
      {draft !== null && (
        <fieldset className="billing-panel" aria-label="Change the limit" disabled={saving}>
          <div className="billing-fields">
            <Amount
              first
              label="Monthly limit"
              value={draft}
              change={setDraft}
              suffix="/month"
              error={wrong && errorId}
            />
          </div>
          <p className="muted">
            Counts all the credits you buy, yourself or by automatic reload, before tax. Your plan’s
            price isn’t included.
            {reload &&
              ' Automatic reload needs a limit, so turn it off before you remove this one.'}
          </p>
          {wrong && (
            <p id={errorId} role="alert">
              Enter an amount from {dollars(minimum)} to {dollars(MAX_LIMIT)}.
            </p>
          )}
          <div className="billing-confirm-actions">
            <button
              type="button"
              className="primary"
              disabled={busy || !valid}
              onClick={() => void save(amount)}
            >
              {saving ? 'Saving…' : 'Save limit'}
            </button>
            {set !== null && !reload && (
              <button type="button" disabled={busy} onClick={() => void save(null)}>
                Remove limit
              </button>
            )}
            <button
              type="button"
              className="subtle"
              onClick={() => {
                setDraft(null);
                dismiss();
              }}
            >
              Cancel
            </button>
          </div>
        </fieldset>
      )}
      <Refusal kind="set_spend_limit" refused={refused} />
    </section>
  );
}

/** ` after 2:45 PM`, with the day unless it is today, for a time yet to come. */
function after(ms: number | null) {
  if (ms === null || ms <= Date.now()) return '';
  const at = new Date(ms);
  const today = at.toDateString() === new Date().toDateString();
  return ` after ${at.toLocaleString('en-US', {
    ...(!today && { month: 'short', day: 'numeric' }),
    hour: 'numeric',
    minute: '2-digit',
  })}`;
}

/** Off until staff clear it. */
const HELD_BY_STAFF = 'needs_reconciliation';
/**
 * What the owner cannot turn it back on after: first staff clear it, or a new card is saved,
 * which the notice with each has the button for. After anything else the service judges.
 */
const HELD = [
  HELD_BY_STAFF,
  'authentication_required',
  'payment_failed',
  'card_removed',
  'country_card_not_supported',
  'country_address_not_supported',
];

/** Why automatic reload is off or waiting, in the words and with the button that fit it. */
function ReloadAttention({
  billing,
  reload,
  cardName,
  busy,
  setUpCard,
  raiseLimit,
}: ReloadProps & { reload: BillingAutoReload; cardName: string }) {
  const blocked = buyingBlocked(billing);
  const card = (label: string) => (
    <button type="button" className="primary" disabled={busy || blocked} onClick={setUpCard}>
      {label}
    </button>
  );
  if (!reload.enabled) {
    switch (reload.pausedReason) {
      case null:
        return null;
      case 'authentication_required':
        return (
          <Attention
            title="Your bank wants you to confirm this card"
            action={card('Confirm card…')}
          >
            Automatic reload is off because your bank asked for your approval to charge {cardName}.
            Enter the card again in your browser to confirm it, then turn automatic reload back on.
          </Attention>
        );
      case 'payment_failed':
        return (
          <Attention title="Your card was declined" action={card('Update card…')}>
            {cardName} was declined {reload.consecutiveFailures} times, so automatic reload is off.
            Update your card, then turn automatic reload back on.
          </Attention>
        );
      case 'card_removed':
        return (
          <Attention title="Your saved card was removed" action={card('Add card…')}>
            Add a card, then turn automatic reload back on.
          </Attention>
        );
      // Either reason also covers a country the service could not read, so neither names one.
      case 'country_card_not_supported':
        // Where nothing is sold, no other card helps.
        return blocked ? null : (
          <Attention title="Automatic reload is off" action={card('Change card…')}>
            Buying credits is only available in the United States for now. Add a card issued there,
            then turn automatic reload back on.
          </Attention>
        );
      case 'country_address_not_supported':
        return blocked ? null : (
          <Attention title="Automatic reload is off" action={card('Enter card again…')}>
            Buying credits is only available in the United States for now. If your billing address
            is there, enter your card again with that address, then turn automatic reload back on.
          </Attention>
        );
      // The service gives these two to an account that never had it on as well.
      case 'refund_requested':
        return reload.thresholdMicroUsd === null ? null : (
          <p className="muted">
            Automatic reload was turned off when you asked for a refund.{!blocked && BACK_ON}
          </p>
        );
      case 'refunded':
        return reload.thresholdMicroUsd === null ? null : (
          <p className="muted">
            Automatic reload was turned off when a payment was refunded.{!blocked && BACK_ON}
          </p>
        );
      case 'dispute':
        return (
          <Attention title="Automatic reload is off">
            One of your payments is disputed. <Support billing={billing} label="Contact support" />,
            then turn it back on once that’s settled.
          </Attention>
        );
      default:
        return (
          <Attention title="Automatic reload is off">
            There’s a problem with billing on this account.{' '}
            <Support billing={billing} label="Contact support" />
            {reload.pausedReason === HELD_BY_STAFF
              ? ' to turn it back on.'
              : ', then turn it back on.'}
          </Attention>
        );
    }
  }
  const limit = billing.spendLimit;
  const amount = reload.reloadAmountMicroUsd ?? 0;
  if (limit && limit.monthlyLimitMicroUsd !== null && (limit.remainingMicroUsd ?? 0) < amount)
    return (
      <Attention
        title="Monthly limit reached"
        action={
          <button type="button" className="primary" disabled={busy} onClick={raiseLimit}>
            Raise limit…
          </button>
        }
      >
        Another {dollars(amount)} reload would go over your {dollars(limit.monthlyLimitMicroUsd)}{' '}
        monthly spend limit. Reloads are paused until {utcDay(limit.resetsAtMs)}, or until you raise
        the limit.
      </Attention>
    );
  if (reload.consecutiveFailures > 0)
    return (
      <Attention title="Your card was declined" action={card('Update card…')}>
        {cardName} was declined. {billing.name} will try it again when you next use credits
        {after(reload.nextAttemptAtMs)}.
      </Attention>
    );
  return null;
}

/** What turning automatic reload on allows, in full: the amounts, when, the cap, tax and how to stop. */
function ReloadConsent({
  name,
  card,
  threshold,
  amount,
  limit,
  id,
}: {
  name: string;
  card: string;
  threshold: number;
  amount: number;
  limit: number;
  id: string;
}) {
  return (
    <div id={id} className="billing-consent">
      <p>
        When using your credits takes your balance below <strong>{dollars(threshold)}</strong>,{' '}
        {name} automatically charges <strong>{dollars(amount)}, plus applicable tax</strong>, to
        your <strong>{card}</strong> and adds {dollars(amount)} in credits. This can happen more
        than once a month, up to your monthly spend limit of <strong>{dollars(limit)}</strong>. The
        limit counts all the credits you buy and doesn’t include tax.
      </p>
      <p>
        Turn this switch off at any time to stop future reloads right away. A reload already in
        progress may still go through.
      </p>
    </div>
  );
}

function ReloadSetup({
  billing,
  reload,
  limits,
  cardName,
  busy,
  changing,
  dismiss,
  change,
  close,
}: ControlProps & {
  reload: BillingAutoReload;
  limits: NonNullable<BillingAutoReload['limits']>;
  cardName: string;
  close(): void;
}) {
  const { account, signIn, spendLimit } = billing;
  const [threshold, setThreshold] = useState(typed(reload.thresholdMicroUsd ?? 10 * DOLLAR));
  const [amount, setAmount] = useState(typed(reload.reloadAmountMicroUsd ?? 25 * DOLLAR));
  const [limit, setLimit] = useState(typed(spendLimit?.monthlyLimitMicroUsd ?? 100 * DOLLAR));
  /** The terms “Add $25 now” was ticked for. */
  const [nowFor, setNowFor] = useState<string | null>(null);
  const id = useId();
  // The text names the card that will be charged, which may have been changed in the browser.
  const [checking, setChecking] = useState(true);
  useEffect(() => {
    let open = true;
    void checkCard(account, signIn).finally(() => open && setChecking(false));
    return () => {
      open = false;
    };
  }, [account, signIn]);
  const { minThresholdMicroUsd, minReloadMicroUsd, maxReloadMicroUsd } = limits;
  const below = parseDollars(threshold);
  const add = parseDollars(amount);
  const cap = parseDollars(limit);
  const [wrong, error] =
    below === null || below < minThresholdMicroUsd || below > maxReloadMicroUsd
      ? [
          'below',
          `Enter a balance from ${dollars(minThresholdMicroUsd)} to ${dollars(maxReloadMicroUsd)}.`,
        ]
      : add === null || add < minReloadMicroUsd || add > maxReloadMicroUsd
        ? [
            'add',
            `Enter a reload from ${dollars(minReloadMicroUsd)} to ${dollars(maxReloadMicroUsd)}.`,
          ]
        : cap === null || cap < add
          ? ['cap', `Enter a monthly limit of at least ${dollars(add)}, the amount of one reload.`]
          : cap > MAX_LIMIT
            ? ['cap', `Enter a monthly limit of at most ${dollars(MAX_LIMIT)}.`]
            : [null, ''];
  const spent = spendLimit?.monthSpentMicroUsd ?? 0;
  const full = add !== null && cap !== null && cap - spent < add;
  // Once it is on, a low balance is reloaded by the next use without asking here.
  const low =
    !reload.enabled &&
    !full &&
    !reload.inFlightReload &&
    below !== null &&
    billing.credits.balanceMicroUsd < below;
  // Between two reloads, and before a refused card is tried again, the service charges nothing.
  const wait = after(reload.nextAttemptAtMs);
  // It forgets that once these terms leave more room, or what turned it off is settled.
  const roomier =
    (add !== null && add < (reload.reloadAmountMicroUsd ?? 0)) ||
    (cap !== null && cap > (spendLimit?.monthlyLimitMicroUsd ?? Infinity));
  const forgotten = reload.pausedReason !== null || (roomier && reload.consecutiveFailures === 0);
  // Whatever changes what would be charged, or that it would be, takes the tick back.
  const terms = [reload.revision, cardName, below, add, cap].join();
  const now = low && !wait && nowFor === terms;
  if (nowFor !== null && !now) setNowFor(null);
  const confirm = reload.enabled
    ? 'Save changes'
    : now && add !== null
      ? `Turn on and add ${dollars(add)} now`
      : 'Turn on';
  const saving = changing.includes('set_auto_reload');
  const doing = saving
    ? reload.enabled
      ? 'Saving…'
      : 'Turning on…'
    : checking && 'Checking your card…';
  return (
    <fieldset className="billing-panel" aria-label="Set up automatic reload" disabled={saving}>
      <div className="billing-fields">
        <Amount
          first
          label="When balance is below"
          value={threshold}
          change={setThreshold}
          error={wrong === 'below' && `${id}-error`}
        />
        <Amount
          label="Add"
          value={amount}
          change={setAmount}
          error={wrong === 'add' && `${id}-error`}
        />
        <Amount
          label="Monthly spend limit"
          value={limit}
          change={setLimit}
          suffix="/month"
          error={wrong === 'cap' && `${id}-error`}
        />
      </div>
      {wrong || below === null || add === null || cap === null ? (
        <p id={`${id}-error`} role="alert">
          {error}
        </p>
      ) : (
        <>
          <ReloadConsent
            id={`${id}-consent`}
            name={billing.name}
            card={cardName}
            threshold={below}
            amount={add}
            limit={cap}
          />
          {full && spendLimit && (
            <p id={`${id}-now`}>
              You’ve already bought {formatMicroUsd(spent)} of credits this month, so another{' '}
              {dollars(add)} would go over this limit. Reloads can start on{' '}
              {utcDay(spendLimit.resetsAtMs)}, or once you raise the limit.
            </p>
          )}
          {low && (
            <div className="billing-now">
              {!wait && (
                <label>
                  <input
                    type="checkbox"
                    checked={now}
                    onChange={(event) => setNowFor(event.target.checked ? terms : null)}
                  />
                  <span>Add {dollars(add)} now</span>
                </label>
              )}
              <p id={`${id}-now`}>
                {now ? (
                  <strong>You’ll be charged {dollars(add)} (plus applicable tax) now.</strong>
                ) : (
                  `Your balance is already below ${dollars(below)}, so the first charge will be the next time you use credits${forgotten ? '' : wait}.`
                )}
              </p>
            </div>
          )}
          <p className="muted">By choosing “{confirm}”, you agree to these charges.</p>
          {!checking && billing.cardUnchecked && (
            <p role="alert">Your card couldn’t be checked just now. Refresh, then try again.</p>
          )}
        </>
      )}
      <div className="billing-confirm-actions">
        <button
          type="button"
          className="primary"
          aria-describedby={
            wrong ? `${id}-error` : `${id}-consent${full || low ? ` ${id}-now` : ''}`
          }
          disabled={
            busy || checking || billing.cardUnchecked || readingReload(billing) || wrong !== null
          }
          onClick={async () => {
            const { revision } = reload;
            if (below === null || add === null || cap === null || revision == null) return;
            const taken = await change({
              kind: 'set_auto_reload',
              enabled: true,
              thresholdMicroUsd: below,
              reloadAmountMicroUsd: add,
              monthlyLimitMicroUsd: cap,
              consentAccepted: true,
              chargeImmediately: now,
              revision,
            });
            if (taken) close();
          }}
        >
          {doing || confirm}
        </button>
        <button
          type="button"
          className="subtle"
          onClick={() => {
            close();
            dismiss();
          }}
        >
          Cancel
        </button>
      </div>
    </fieldset>
  );
}

const UNSURE = {
  checking: 'Checking whether your change went through…',
  unread:
    'We couldn’t check whether your change went through. Refresh to check, or turn it off to be sure.',
  pending:
    'Billing didn’t confirm your change, and it hasn’t gone through yet. Try again in a few minutes, or turn it off to be sure.',
};
/**
 * Whether what automatic reload is now is not known. Once it is, trying again is safe: from one
 * revision the service takes one try.
 */
const readingReload = ({ reloadUnsure }: ProviderBillingSnapshot) =>
  reloadUnsure === 'checking' || reloadUnsure === 'unread';

function AutomaticReload(props: ReloadProps) {
  const { billing, busy, changing, refused, change, setUpCard } = props;
  /** The control the form was opened from. */
  const [setup, setSetup] = useState<'switch' | 'edit' | null>(null);
  // Once the form closes, never to a switch that is on: the next key press would turn it off.
  const opener = useReturnFocus<HTMLInputElement & HTMLButtonElement>(setup !== null, busy);
  const reload = shownAutoReload(billing);
  const blocked = buyingBlocked(billing);
  const held = !reload?.enabled && HELD.includes(reload?.pausedReason ?? '');
  const usable = Boolean(reload?.eligible && reload.card && reload.limits && !held && !blocked);
  // What allowed the form can go while it is open, and what it was opened to do be done.
  if (setup && (!usable || (setup === 'edit') !== reload?.enabled)) setSetup(null);
  if (!reload) return null;
  const { enabled, card, limits, thresholdMicroUsd, reloadAmountMicroUsd } = reload;
  const cardName = card ? formatCardSummary({ brand: card.brand, last4: card.last4 }) : 'your card';
  const amount = dollars(reloadAmountMicroUsd ?? 0);
  const turning = changing.includes('turn_off');
  const turnOff = () => {
    setSetup(null);
    void change({ kind: 'set_auto_reload', enabled: false });
  };
  return (
    <section className="billing-control" aria-label="Automatic reload">
      <label className="check">
        <span className="billing-meta">
          <span className="billing-control-title">Automatic reload</span>
          <span className="muted billing-sub">
            {enabled && thresholdMicroUsd && reloadAmountMicroUsd
              ? `Adds ${amount} when your balance drops below ${dollars(thresholdMicroUsd)}. You pay ${amount} plus applicable tax each time.`
              : 'Buy more credits automatically when your balance runs low.'}
          </span>
        </span>
        <input
          ref={enabled ? undefined : opener}
          type="checkbox"
          checked={enabled}
          disabled={enabled ? turning : busy || !usable || readingReload(billing)}
          onChange={() => {
            if (enabled) turnOff();
            else setSetup('switch');
          }}
        />
      </label>
      {refused?.was !== !enabled && <Refusal kind="set_auto_reload" refused={refused} />}
      {billing.reloadUnsure && !enabled && (
        <Attention
          title={
            billing.reloadUnsure === 'pending'
              ? 'Automatic reload may still turn on'
              : 'Automatic reload may be on'
          }
          action={
            <button type="button" className="primary" disabled={turning} onClick={turnOff}>
              Turn off
            </button>
          }
        >
          {UNSURE[billing.reloadUnsure]}
        </Attention>
      )}
      <ReloadAttention {...props} reload={reload} cardName={cardName} />
      {blocked && billing.billingControlsEnabled && (
        <p className="muted billing-sub">{NOT_SOLD_HERE}</p>
      )}
      {/* Not how much: it may have started before the amount was changed. */}
      {reload.inFlightReload && (
        <p className="muted" role="status">
          {enabled
            ? 'A reload is in progress.'
            : 'Automatic reload is off. A reload had already started and may still go through.'}
        </p>
      )}
      {setup && usable && limits ? (
        <ReloadSetup
          {...props}
          reload={reload}
          limits={limits}
          cardName={cardName}
          close={() => setSetup(null)}
        />
      ) : (
        !held &&
        reload.eligible && (
          <div className="billing-row">
            {card ? (
              <span className="muted billing-sub">{formatCardSummary(card)}</span>
            ) : (
              <span className="muted billing-sub">
                Add a card first. Saving it doesn’t charge it or turn on automatic reload.
              </span>
            )}
            <div className="billing-confirm-actions">
              {enabled && (
                <button
                  ref={opener}
                  type="button"
                  aria-label="Edit automatic reload"
                  disabled={busy || !usable}
                  onClick={() => setSetup('edit')}
                >
                  Edit…
                </button>
              )}
              {/* After a decline, the notice above has this button. */}
              {!(enabled && reload.consecutiveFailures > 0) && (
                <button type="button" disabled={busy || blocked} onClick={setUpCard}>
                  {card ? 'Change card…' : 'Add card…'}
                </button>
              )}
            </div>
          </div>
        )
      )}
    </section>
  );
}

const day = (ms: number) =>
  new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

/** Under the balance: a request being reviewed, how the last one ended, and the link to ask. */
function Refund({ billing, busy, changing, refused, dismiss, change }: ControlProps) {
  const refund = shownRefund(billing);
  const [draft, setDraft] = useState<{ amount: string; note: string } | null>(null);
  const id = useId();
  const opener = useReturnFocus<HTMLButtonElement & HTMLDivElement>(draft !== null, busy);
  // One may be asked for, or decided, elsewhere while the form is open.
  if (draft && !refund?.eligible) setDraft(null);
  const told = refused?.kind === 'request_refund';
  useEffect(() => {
    // Whatever a try ran into, there is a request now.
    if (told && refund?.openRequest) dismiss();
  });
  // It outlives the form, which closes when there is nothing left to ask for.
  const refusal = billing.billingControlsEnabled && (
    <Refusal kind="request_refund" refused={refused} />
  );
  if (!refund) return refusal;
  const { openRequest: open, latestResult: result, refundableMicroUsd: most } = refund;
  if (open)
    return (
      <div ref={opener} tabIndex={-1} className="billing-refund" role="status">
        <p>Refund request pending · {formatMicroUsd(open.requestedMicroUsd)}</p>
        <p className="muted">
          Sent {day(open.createdAtMs)}. {billing.name} is reviewing it. Credits you use in the
          meantime can’t be refunded. To change or cancel the request,{' '}
          <Support billing={billing} label="contact support" />.
        </p>
      </div>
    );
  const amount = draft ? parseDollars(draft.amount) : null;
  const valid = amount !== null && amount >= refund.minRefundMicroUsd && amount <= most;
  const sending = changing.includes('request_refund');
  const message = result?.customerMessage;
  return (
    <div className="billing-refund">
      {result && (
        <p>
          Refund {result.status === 'resolved' ? 'approved' : 'declined'} on{' '}
          {day(result.resolvedAtMs)}.{' '}
          {result.status === 'resolved' ? (
            message && `Message from ${billing.name}: ${message}`
          ) : message ? (
            `Reason: ${message}`
          ) : (
            <>
              To find out why, <Support billing={billing} label="contact support" />.
            </>
          )}
        </p>
      )}
      {refund.eligible &&
        (draft ? (
          <fieldset className="billing-panel" aria-label="Request a refund" disabled={sending}>
            <p>
              You can ask for a refund of up to {formatMicroUsd(most)} in credits you bought and
              haven’t used.
            </p>
            <div className="billing-fields">
              <Amount
                first
                label="Amount"
                value={draft.amount}
                change={(value) => setDraft({ ...draft, amount: value })}
                error={!valid && `${id}-error`}
              />
            </div>
            <div className="billing-field">
              <label htmlFor={`${id}-note`}>Note (optional)</label>
              <textarea
                id={`${id}-note`}
                rows={2}
                maxLength={MAX_NOTE}
                placeholder="Anything that helps us review your request"
                value={draft.note}
                onChange={(event) => setDraft({ ...draft, note: event.target.value })}
              />
            </div>
            {!valid && (
              <p id={`${id}-error`} role="alert">
                Enter an amount from {formatMicroUsd(refund.minRefundMicroUsd)} to{' '}
                {formatMicroUsd(most)}.
              </p>
            )}
            <p id={`${id}-terms`}>
              {billing.name} reviews each request. If yours is approved, the money goes back to the
              payment method you used, including the tax you paid on it. Credits you use in the
              meantime can’t be refunded.
              {(billing.autoReload?.enabled || billing.reloadUnsure) &&
                ` Sending this request also turns off automatic reload.${
                  billing.autoReload?.eligible && !buyingBlocked(billing) ? BACK_ON : ''
                }`}
            </p>
            <div className="billing-confirm-actions">
              <button
                type="button"
                className="primary"
                aria-describedby={`${id}-terms`}
                disabled={busy || !valid}
                onClick={async () => {
                  if (amount === null) return;
                  const taken = await change({
                    kind: 'request_refund',
                    requestedMicroUsd: amount,
                    note: draft.note.trim(),
                  });
                  if (taken) setDraft(null);
                }}
              >
                {sending ? 'Sending…' : 'Send request'}
              </button>
              <button
                type="button"
                className="subtle"
                onClick={() => {
                  setDraft(null);
                  dismiss();
                }}
              >
                Cancel
              </button>
            </div>
          </fieldset>
        ) : (
          <button
            ref={opener}
            type="button"
            className="link"
            disabled={busy}
            onClick={() =>
              setDraft({ amount: formatMicroUsd(most).replace(/[$,]/g, ''), note: '' })
            }
          >
            Request a refund
          </button>
        ))}
      {refusal}
    </div>
  );
}

/** Whether the prepaid balance has a row: there is or may be money in it, or a way to add some. */
export const showsPrepaid = (billing: ProviderBillingSnapshot) =>
  (boughtMicroUsd(billing) ?? 0) > 0 ||
  boughtUnclear(billing) ||
  canBuyCredits(billing) ||
  shownRefund(billing) !== null;

/** The limit and automatic reload, each only where the account can use it. */
export function BillingControls(props: ControlProps) {
  const [limitDraft, setLimitDraft] = useState<string | null>(null);
  const limit = props.billing.spendLimit?.monthlyLimitMicroUsd ?? null;
  return (
    <>
      <SpendLimit {...props} draft={limitDraft} setDraft={setLimitDraft} />
      <AutomaticReload
        {...props}
        raiseLimit={() => setLimitDraft((draft) => draft ?? (limit === null ? '' : typed(limit)))}
      />
    </>
  );
}
