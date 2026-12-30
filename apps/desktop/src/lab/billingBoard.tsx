import { createRoot } from 'react-dom/client';
import { applyPalette, currentPalette } from '../colorTheme';
import { BillingControls, PrepaidCredits } from '../BillingControls';
import { billingBoards, type BillingState } from './fixtures/billing';
import '../style.css';
import '../settings.css';
import '../controls.css';
import './billingBoard.css';

const still = {
  busy: false,
  changing: [],
  refused: null,
  dismiss: () => {},
  change: async () => true,
  setUpCard: () => {},
};

function State({ state }: { state: BillingState }) {
  const { billing, balance, only, title } = state;
  const props = {
    ...still,
    billing,
    changing: state.sending ? ['set_auto_reload' as const] : [],
  };
  return (
    <figure data-press={state.press?.join('|')}>
      <figcaption>{title}</figcaption>
      <div className="modal">
        <div className="settings-body">
          <section className="provider-limits-card provider-billing-card">
            {balance && (
              <PrepaidCredits
                {...still}
                billing={billing}
                add={state.only || billing.refundSummary ? { open: false, toggle: () => {} } : null}
              />
            )}
            {!only && <BillingControls {...props} />}
          </section>
        </div>
      </div>
    </figure>
  );
}

export function mountBillingBoard(root: HTMLElement, params: URLSearchParams) {
  document.documentElement.dataset.theme = params.get('theme') === 'light' ? 'light' : 'dark';
  applyPalette(currentPalette());
  const names = (params.get('billing') ?? '').split(',').filter((name) => billingBoards[name]);
  createRoot(root).render(
    <main className="billing-board">
      {(names.length ? names : Object.keys(billingBoards)).map((name) => (
        <div key={name}>
          {billingBoards[name].map((state) => (
            <State key={state.title} state={state} />
          ))}
        </div>
      ))}
    </main>,
  );
}
