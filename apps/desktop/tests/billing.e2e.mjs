import assert from 'node:assert/strict';
import { $, browser } from '@wdio/globals';
import { after, before, describe, it } from 'mocha';
import { resizeWindow } from './pane-width.mjs';

const act = (action) =>
  browser.executeAsync((action, done) => {
    window.__TAURI_INTERNALS__.invoke('act', { action }).then(
      () => done(null),
      (error) => done(String(error)),
    );
  }, action);

const example = {
  id: 'example-billing',
  name: 'Example',
  api: 'responses',
  baseUrl: 'https://models.example.invalid/v1',
  credential: 'session:example-billing',
};

/** Answers for a signed-in account's service, and keeps the changes the window sends it. */
const standIn = () =>
  browser.execute((account) => {
    const usd = (dollars) => dollars * 1_000_000;
    const original = window.fetch;
    const url = (command) => window.__TAURI_INTERNALS__.convertFileSrc(command, 'ipc');
    const response = (body) =>
      Promise.resolve(
        new window.Response(JSON.stringify(body), {
          headers: { 'Content-Type': 'application/json', 'Tauri-Response': 'ok' },
        }),
      );
    const billing = {
      account,
      name: 'Example',
      signIn: 1,
      checkoutEnabled: true,
      paygEligible: true,
      minTopupUsd: 10,
      plan: { planId: 'free', displayName: 'Free plan', priceKind: 'free' },
      credits: {
        balanceMicroUsd: usd(20),
        purchasedBalanceMicroUsd: usd(15),
        hasPurchasedCredits: true,
        overagePaused: false,
      },
      canCheckoutTopup: true,
      canOpenPortal: true,
      hasBillingHistory: true,
      billingControlsEnabled: false,
      spendLimit: {
        monthlyLimitMicroUsd: usd(100),
        monthSpentMicroUsd: usd(25),
        remainingMicroUsd: usd(75),
        resetsAtMs: Date.UTC(2032, 5, 1),
      },
      autoReload: {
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
        limits: {
          minThresholdMicroUsd: usd(1),
          minReloadMicroUsd: usd(10),
          maxReloadMicroUsd: usd(500),
        },
      },
      refundSummary: {
        enabled: true,
        eligible: true,
        refundableMicroUsd: usd(15),
        minRefundMicroUsd: usd(1),
        openRequest: null,
        latestResult: null,
      },
    };
    window.billingFixture = { original, billing, changes: [] };
    window.fetch = (input, options) => {
      const args = () => JSON.parse(options.body);
      if (input === url('sign_in_status') && args().account === account)
        return response({
          signedIn: true,
          ready: true,
          requiresReauth: false,
          email: 'sam@example.com',
          plan: null,
          pending: false,
          error: null,
        });
      if (input !== url('backend')) return original(input, options);
      const { method, params } = args();
      if (method === 'provider_billing' || method === 'refresh_provider_billing')
        return response({ accounts: [account], billing: [billing] });
      const { wallet } = window.billingFixture;
      if (wallet && ['provider_wallets', 'refresh_provider_wallets'].includes(method))
        return response({ accounts: [account], wallets: [wallet] });
      if (!method.startsWith('provider_billing_')) return original(input, options);
      window.billingFixture.changes.push([method, params]);
      if (method === 'provider_billing_set_spend_limit') {
        const monthlyLimitMicroUsd = params.monthlyLimitMicroUsd;
        Object.assign(billing.spendLimit, { monthlyLimitMicroUsd });
      }
      if (method === 'provider_billing_set_auto_reload')
        Object.assign(billing.autoReload, {
          enabled: params.enabled,
          ...(params.enabled && {
            thresholdMicroUsd: params.thresholdMicroUsd,
            reloadAmountMicroUsd: params.reloadAmountMicroUsd,
          }),
        });
      if (method === 'provider_billing_request_refund')
        Object.assign(billing.refundSummary, {
          eligible: false,
          openRequest: { requestedMicroUsd: params.requestedMicroUsd, createdAtMs: Date.now() },
        });
      return response({});
    };
  }, example.id);

const changes = () => browser.execute(() => window.billingFixture.changes.splice(0));
const card = '.provider-billing-card';
const wallet = '.provider-wallet-card';
const limit = `${card} [aria-label="Monthly spend limit"]`;
const reload = `${card} [aria-label="Automatic reload"]`;

async function openCard() {
  await browser.executeAsync((done) =>
    window.__TAURI__.event.emit('river-pilot-open-settings', null).then(done),
  );
  await $('.settings-window').waitForDisplayed();
  await $('.settings-nav button[data-page="endpoints"]').click();
  const row = $(`[data-provider="${example.id}"] .provider-summary`);
  await row.waitForDisplayed();
  await row.click();
  await $(card).waitForDisplayed();
}
async function closeSettings() {
  await $('.settings-footer').$('button=Done').click();
  await $('.settings-window').waitForExist({ reverse: true });
}

describe('Billing controls', () => {
  let config;
  let size;
  before(async () => {
    await $('.status-bar').waitForExist();
    size = await browser.getWindowSize();
    config = await browser.executeAsync((done) =>
      window.__TAURI_INTERNALS__.invoke('snapshot', {}).then(({ config }) => done(config)),
    );
    await standIn();
    assert.equal(
      await act({
        action: 'set_config',
        patch: {
          providers: [...config.providers, example],
          signIns: {
            [example.id]: {
              name: 'Example',
              issuer: 'https://auth.example.invalid',
              clientId: 'river-pilot',
            },
          },
        },
      }),
      null,
    );
  });
  after(async () => {
    if (await $('.settings-window').isExisting()) await $('[aria-label="Close settings"]').click();
    await browser.setWindowSize(size.width, size.height);
    await browser.execute(() => {
      window.fetch = window.billingFixture.original;
    });
    await act({
      action: 'set_config',
      patch: { providers: config.providers, signIns: { [example.id]: null } },
    });
  });

  it('keep out of sight until the service opens them', async () => {
    await openCard();
    const text = await $(card).getText();
    assert.match(text, /Prepaid credits/);
    assert.match(text, /\$15\.00/);
    assert.doesNotMatch(text, /reload|spend limit|refund/i);
    await closeSettings();
  });

  it('change the monthly limit, and remove it', async () => {
    await browser.execute(() => {
      window.billingFixture.billing.billingControlsEnabled = true;
    });
    await openCard();
    // The account is read again as Settings opens; until then the first answer may still show.
    await $(limit).waitForExist();
    const shows = (text) =>
      browser.waitUntil(async () => (await $(limit).getText()).includes(text));
    await shows('$100/month');
    await $(limit).$('button=Edit…').click();
    await $(`${limit} input`).setValue('50');
    await $(limit).$('button=Save limit').click();
    await shows('$50/month');
    await $(limit).$('button=Edit…').click();
    await $(limit).$('button=Remove limit').click();
    await shows('Set limit…');
    const sent = (monthlyLimitMicroUsd) => [
      'provider_billing_set_spend_limit',
      { account: example.id, signIn: 1, monthlyLimitMicroUsd },
    ];
    assert.deepEqual(await changes(), [sent(50_000_000), sent(null)]);
  });

  it('turn automatic reload on by agreeing to its charges, and off in one step', async () => {
    const toggle = $(`${reload} .check input`);
    await toggle.waitForExist();
    await toggle.click();
    const consent = $(`${reload} .billing-consent`);
    await consent.waitForDisplayed();
    assert.match(await consent.getText(), /automatically charges \$25, plus applicable tax/);
    assert.deepEqual(await changes(), [], 'the switch alone changes nothing');
    assert.equal(await toggle.isSelected(), false);
    await $(reload).$('button=Turn on').click();
    await consent.waitForExist({ reverse: true });
    await browser.waitUntil(() => toggle.isSelected());
    const [[method, sent], ...more] = await changes();
    assert.deepEqual(more, []);
    assert.equal(method, 'provider_billing_set_auto_reload');
    assert.deepEqual(sent, {
      account: example.id,
      signIn: 1,
      enabled: true,
      thresholdMicroUsd: 10_000_000,
      reloadAmountMicroUsd: 25_000_000,
      monthlyLimitMicroUsd: 100_000_000,
      consentAccepted: true,
      chargeImmediately: false,
      revision: 41,
    });
    await toggle.click();
    await browser.waitUntil(async () => !(await toggle.isSelected()));
    assert.deepEqual(await changes(), [
      ['provider_billing_set_auto_reload', { account: example.id, signIn: 1, enabled: false }],
    ]);
  });

  it('ask for a refund, and show it waiting', async () => {
    await $(card).$('button=Request a refund').click();
    // All of it unless told otherwise.
    assert.equal(await $(`${card} .billing-refund input`).getValue(), '15.00');
    await $(`${card} .billing-refund textarea`).setValue('Bought by mistake');
    await $(card).$('button=Send request').click();
    await browser.waitUntil(async () =>
      (await $(card).getText()).includes('Refund request pending · $15.00'),
    );
    assert.deepEqual(await changes(), [
      [
        'provider_billing_request_refund',
        {
          account: example.id,
          signIn: 1,
          requestedMicroUsd: 15_000_000,
          note: 'Bought by mistake',
        },
      ],
    ]);
    assert.equal(await $(card).$('button=Request a refund').isExisting(), false);
  });

  it('name the amount to buy without showing the name, here and in a wallet', async () => {
    await closeSettings();
    await browser.execute((account) => {
      const usd = (dollars) => dollars * 1_000_000;
      window.billingFixture.wallet = {
        account,
        name: 'Example',
        signIn: 1,
        walletId: '11111111-2222-3333-4444-555555555555',
        walletLabel: 'Personal',
        isTeam: false,
        balanceMicroUsd: usd(25),
        creditLimitMicroUsd: 0,
        heldMicroUsd: 0,
        availableMicroUsd: usd(25),
        lowBalance: false,
        canTopUp: true,
        billingRail: 'stripe',
        hasSavedCard: false,
        cardSummary: null,
        minTopupUsd: 10,
        billingUrl: null,
      };
    }, example.id);
    await openCard();
    await $(card).$('button=Add credits…').click();
    await $(wallet).waitForExist();
    if (!(await $(`${wallet} .wallet-custom-amount`).isExisting()))
      await $(wallet).$('button=Add credits').click();
    for (const place of [card, wallet]) {
      await $(`${place} .wallet-custom-amount input`).waitForDisplayed();
      const seen = await browser.execute((place) => {
        const box = document.querySelector(`${place} .wallet-custom-amount`);
        const input = box.querySelector('input');
        const middle = (item) => {
          const { top, bottom } = item.getBoundingClientRect();
          return (top + bottom) / 2;
        };
        return {
          shown: box.innerText.trim(),
          name: input.ariaLabel,
          apart: Math.abs(middle(box.querySelector('span')) - middle(input)),
        };
      }, place);
      assert.deepEqual(
        { ...seen, apart: 0 },
        { shown: '$', name: 'Custom USD amount', apart: 0 },
        place,
      );
      assert.ok(seen.apart <= 2, `${place}: $ and the field are ${seen.apart}px off one line`);
    }
  });

  it('show where typing goes in the amount to buy', async () => {
    const edges = () =>
      browser.execute(
        (places) =>
          places.map((place) => {
            const color = (item) => window.getComputedStyle(item).borderTopColor;
            const box = document.querySelector(`${place} .wallet-custom-amount`);
            return { box: color(box), button: color(box.parentElement.querySelector('button')) };
          }),
        [card, wallet],
      );
    const luminance = (color) => {
      const [red, green, blue] = color.match(/\d+/g).map((part) => {
        const value = part / 255;
        return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    };
    const contrast = (one, other) => {
      const [dark, light] = [luminance(one), luminance(other)].toSorted((a, b) => a - b);
      return (light + 0.05) / (dark + 0.05);
    };
    await browser.execute(() => document.activeElement?.blur());
    const rest = await edges();
    assert.equal(rest[0].box, rest[0].button, 'the box has the edge of the buttons beside it');
    for (const [index, place] of [card, wallet].entries()) {
      const field = $(`${place} .wallet-custom-amount input`);
      await field.click();
      // `:focus` matches only in a focused window, and the harness keeps the app from taking focus on macOS.
      if (
        process.platform === 'darwin' &&
        !(await browser.execute((field) => field.matches(':focus'), await field))
      )
        continue;
      const focused = await edges();
      const seen = contrast(focused[index].box, rest[index].box);
      assert.ok(seen >= 3, `${place}: the edge changes by ${seen.toFixed(2)} to 1 with the focus`);
      assert.equal(focused[1 - index].box, rest[1 - index].box, 'the other box is as it was');
    }
  });

  it('scroll to the amount to buy in the smallest window, and move nothing else', async () => {
    await resizeWindow(420, 620);
    // From the end of the page the field is out of view, so only scrolling brings it back.
    for (const [place, from] of [
      [card, 'top'],
      [wallet, 'bottom'],
    ]) {
      const field = `${place} .wallet-custom-amount input`;
      const inView = () =>
        browser.execute((field) => {
          const page = document.querySelector('.settings-body').getBoundingClientRect();
          const { top, bottom } = document.querySelector(field).getBoundingClientRect();
          const middle = (top + bottom) / 2;
          return middle >= page.top && middle <= page.bottom;
        }, field);
      await browser.execute((from) => {
        document.activeElement?.blur();
        const page = document.querySelector('.settings-body');
        page.scrollTop = from === 'top' ? 0 : page.scrollHeight;
      }, from);
      assert.equal(await inView(), false, `${place}: starts out of view`);
      await browser.execute((field) => document.querySelector(field).focus(), field);
      // The first scroll after a resize can come late.
      await browser.waitUntil(inView, {
        timeoutMsg: `${place}: focusing the field does not scroll to it`,
      });
      const around = await browser.execute(() => {
        const { scrollHeight, clientHeight, scrollTop } =
          document.querySelector('.settings-window');
        return { overflow: scrollHeight - clientHeight, moved: scrollTop };
      });
      assert.deepEqual(around, { overflow: 0, moved: 0 }, place);
    }
    await browser.execute(() => {
      delete window.billingFixture.wallet;
    });
  });

  it('fit the smallest window with a form open', async () => {
    await resizeWindow(420, 620);
    await $(`${reload} .check input`).click();
    await $(`${reload} .billing-consent`).waitForExist();
    const { sideways, cut } = await browser.execute((card) => {
      const edge = document.querySelector(card).getBoundingClientRect();
      const body = document.querySelector('.settings-body');
      return {
        sideways: body.scrollWidth - body.clientWidth,
        cut: [...document.querySelectorAll(`${card} :is(button, input, p, strong)`)]
          .filter((item) => {
            const { left, right, width } = item.getBoundingClientRect();
            return width && (left < edge.left - 1 || right > edge.right + 1);
          })
          .map((item) => item.textContent || item.type),
      };
    }, card);
    assert.ok(sideways <= 1, `the page scrolls sideways by ${sideways}px`);
    assert.deepEqual(cut, []);
    await $(reload).$('button=Cancel').click();
    await closeSettings();
  });
});
