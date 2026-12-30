import { useSyncExternalStore } from 'react';
import { ProviderIcon } from './ProviderIcon';
import { usePresets } from './ProviderSettings';
import type { Config, ProviderPreset } from './types';

/** Set once the user has dismissed the model list's "Add more providers" line, or used it. */
export const PROMO_KEY = 'river-pilot-provider-promo-dismissed';
const listeners = new Set<() => void>();
/** Dismissed in this window, should its storage refuse the write. */
let dismissedHere = false;

function dismissed(): boolean {
  if (dismissedHere) return true;
  try {
    return localStorage.getItem(PROMO_KEY) !== null;
  } catch {
    return false;
  }
}

function dismiss() {
  dismissedHere = true;
  try {
    localStorage.setItem(PROMO_KEY, '1');
  } catch {
    // Not kept: gone from this window only.
  }
  for (const listener of listeners) listener();
}

/** Shows the card again, as on a new install. */
export function resetProviderPromoForTest() {
  dismissedHere = false;
  for (const listener of listeners) listener();
}

/**
 * A line in the composer's model list that says more providers can be added, beside the logos
 * of two that are not there yet, and opens "Add provider". It shows until it is dismissed or
 * used, then never again.
 */
export function ProviderPromo({
  config,
  disabled,
  add,
}: {
  config: Config;
  disabled: boolean;
  add(): void;
}) {
  const gone = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dismissed,
    dismissed,
  );
  if (gone) return null;
  return (
    <div className="quick-promo" role="group" aria-label="Add a provider">
      <button
        type="button"
        className="quick-promo-add"
        disabled={disabled}
        onClick={() => {
          dismiss();
          add();
        }}
      >
        <Pile config={config} />
        <span>Add more providers</span>
      </button>
      <button
        type="button"
        className="quick-promo-dismiss"
        aria-label="Dismiss"
        title="Dismiss"
        onClick={dismiss}
      >
        <svg viewBox="0 0 12 12" aria-hidden="true">
          <path d="m3 3 6 6M9 3l-6 6" />
        </svg>
      </button>
    </div>
  );
}

/** How many logos the line shows. */
const PILE = 2;

/**
 * The logos of the first providers that are not connected yet, read only while the line
 * shows. They only decorate it: where the presets cannot be read, it stands without them.
 */
function Pile({ config }: { config: Config }) {
  const presets = usePresets(() => {});
  const connected = new Set(config.providers.map((provider) => provider.preset));
  // A vendor with two ways in has one logo: connected either way, it is not among these.
  const taken = new Set(
    presets?.filter((preset) => connected.has(preset.id)).map((preset) => preset.icon),
  );
  const pile: ProviderPreset[] = [];
  for (const preset of presets ?? []) {
    if (pile.length === PILE) break;
    if (!preset.icon || preset.firstRun || taken.has(preset.icon)) continue;
    taken.add(preset.icon);
    pile.push(preset);
  }
  if (!pile.length) return null;
  return (
    <span className="quick-promo-pile" aria-hidden="true">
      {pile.map((preset) => (
        <ProviderIcon key={preset.id} preset={preset} name={preset.name} />
      ))}
    </span>
  );
}
