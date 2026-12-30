import type { ModelOffer } from './types';

/** What the model picker shows of a model's offer. */
export interface OfferView {
  /** The service's own badge, or what marks the model where it gives none. */
  badge?: string;
  /** What its row says beside its name. */
  note: string;
  /** All of it: the row's tooltip, and the side's line. */
  details: string;
}

const BILLING: Record<ModelOffer['billingMode'], { note?: string; details?: string }> = {
  included: {},
  included_with_payg: { details: 'Included in your plan, then pay as you go' },
  payg: { note: 'Pay as you go', details: 'Pay as you go' },
};

const DAY = 86_400_000;

/** `Ends Jan 28`: the last day it runs, here, with its year once that could be another. */
function endsOn(endsAt: number, now: number): string {
  const date = new Date(endsAt - 1).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(endsAt - now > 300 * DAY && { year: 'numeric' }),
  });
  return `Ends ${date}`;
}

/**
 * `offer` as the picker words it at `now`. Nothing for a model with none, for
 * a promotion that has ended, whose terms the next listing gives, or for a
 * billing mode this build does not know, as a newer linked host's may be.
 * Never an amount: only the service's own words and these.
 */
export function offerView(
  offer: ModelOffer | null | undefined,
  now: number,
): OfferView | undefined {
  const billing = offer && Object.hasOwn(BILLING, offer.billingMode) && BILLING[offer.billingMode];
  if (!offer || !billing) return undefined;
  const { badge, offerLabel, promoEndsAtMs, isFree, isPromo } = offer;
  // Past, or beyond what a date can hold.
  if (promoEndsAtMs !== undefined && !(promoEndsAtMs > now && promoEndsAtMs < 8.64e15))
    return undefined;
  const ends = promoEndsAtMs !== undefined && endsOn(promoEndsAtMs, now);
  const join = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join(' · ');
  return {
    badge: badge ?? (isPromo ? 'Promo' : isFree ? 'Free' : undefined),
    note: join(ends, !isFree && billing.note),
    details: join(
      offerLabel,
      ends,
      offer.requiresTraceSharing && 'Requires data sharing',
      !isFree && billing.details,
    ),
  };
}
