/* global innerWidth, devicePixelRatio, getComputedStyle */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { $, browser } from '@wdio/globals';
import { describe, it } from 'mocha';

const account = 'synthetic-usage';
const provider = {
  id: account,
  name: 'Synthetic provider',
  api: 'responses',
  baseUrl: process.env.RIVER_PILOT_TEST_MODEL_URL,
  credential: `session:${account}`,
  models: { fixed: ['gpt-5.5'] },
};
const available = {
  currentBuildId: 'synthetic-installed',
  development: false,
  installedChannel: 'release',
  channel: 'release',
  phase: 'ready',
  received: 100,
  total: 100,
  error: null,
  available: { buildId: 'synthetic-update', channel: 'release', notes: 'Synthetic fixture.' },
};

async function invoke(command, args = {}) {
  const answer = await browser.executeAsync(
    (command, args, done) => {
      window.__TAURI_INTERNALS__.invoke(command, args).then(
        (result) => done({ result }),
        (error) => done({ error: String(error) }),
      );
    },
    command,
    args,
  );
  assert.equal(answer.error, undefined, `${command}: ${answer.error}`);
  return answer.result;
}
const act = (action) => invoke('act', { action });

async function emit(name, payload) {
  const error = await browser.executeAsync(
    (name, payload, done) => {
      window.__TAURI__.event.emit(name, payload).then(
        () => done(null),
        (error) => done(String(error)),
      );
    },
    name,
    payload,
  );
  assert.equal(error, null);
}

async function resizeMeasured(height) {
  const before = await browser.getWindowSize();
  const beforeCss = await browser.execute(() => innerWidth);
  const native = { width: Math.max(420, before.width - 10), height };
  await browser.setWindowSize(native.width, native.height);
  await browser.waitUntil(
    async () => {
      const state = await browser.execute(() => ({
        width: document.querySelector('.app')?.clientWidth,
        viewport: innerWidth,
        layout: document.querySelector('.app')?.dataset.layout,
      }));
      const expectedLayout =
        state.viewport < 720 ? 'narrow' : state.viewport < 1100 ? 'medium' : 'wide';
      return (
        state.width === state.viewport &&
        state.viewport !== beforeCss &&
        state.layout === expectedLayout
      );
    },
    {
      timeout: 10_000,
      interval: 50,
      timeoutMsg: `CSS viewport did not change from ${beforeCss} after native ${before.width} to ${native.width}`,
    },
  );
}

function measure() {
  return browser.execute(() => {
    const rect = (element) => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        text: element.textContent,
        left: box.left,
        right: box.right,
        top: box.top,
        bottom: box.bottom,
        width: box.width,
        height: box.height,
        display: style.display,
        visibility: style.visibility,
        overflow: style.overflow,
        maxWidth: style.maxWidth,
        boxSizing: style.boxSizing,
        padding: `${style.paddingLeft} ${style.paddingRight}`,
        minWidth: style.minWidth,
        flexShrink: style.flexShrink,
      };
    };
    const pixels = (a, b) => Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
    // A text span's layout rectangle includes content clipped by its button.
    // Measure the intersection with each non-visible overflow ancestor too,
    // so clipping cannot turn invisible overflow into a false failure.
    const painted = (element, bounds) => {
      let result = { ...bounds };
      for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
        const style = getComputedStyle(ancestor);
        const clip = ancestor.getBoundingClientRect();
        if (style.overflowX !== 'visible') {
          result.left = Math.max(result.left, clip.left);
          result.right = Math.min(result.right, clip.right);
        }
        if (style.overflowY !== 'visible') {
          result.top = Math.max(result.top, clip.top);
          result.bottom = Math.min(result.bottom, clip.bottom);
        }
      }
      result.width = Math.max(0, result.right - result.left);
      result.height = Math.max(0, result.bottom - result.top);
      return result;
    };
    const percentages = [...document.querySelectorAll('.status-bar .usage-limits-pct')].map(
      (element) => {
        const bounds = rect(element);
        return { ...bounds, painted: painted(element, bounds) };
      },
    );
    const all = [
      ...document.querySelectorAll(
        '.status-bar .backend, .status-bar .status-update, .status-bar .copy-value, .status-bar .status-build, .status-bar .host-chip',
      ),
    ].map((element) => ({
      other: element.dataset.widget ?? element.getAttribute('aria-label') ?? element.className,
      bounds: rect(element),
    }));
    const usageChip = document.querySelector('.status-bar .usage-limits-chip');
    const usageChipBounds = rect(usageChip);
    const pairs = [];
    for (const percent of percentages) {
      for (const other of all) {
        const horizontal = pixels(percent.painted, other.bounds);
        const vertical = Math.max(
          0,
          Math.min(percent.painted.bottom, other.bounds.bottom) -
            Math.max(percent.painted.top, other.bounds.top),
        );
        if (horizontal > 0 && vertical > 0) {
          pairs.push({
            percentage: percent.text,
            other: other.other,
            horizontal,
            vertical,
            percent,
            otherBounds: other.bounds,
          });
        }
      }
    }
    const updateControls = [
      ...document.querySelectorAll('.status-update .update-step, .status-update button'),
    ].map((element) => {
      const bounds = rect(element);
      return { ...bounds, painted: painted(element, bounds) };
    });
    return {
      viewport: {
        innerWidth,
        appWidth: document.querySelector('.app').clientWidth,
        devicePixelRatio,
        layout: document.querySelector('.app').dataset.layout,
      },
      uiZoom: getComputedStyle(document.documentElement).getPropertyValue('--ui-zoom'),
      bar: rect(document.querySelector('.status-bar')),
      usageAnchor: rect(document.querySelector('.status-bar .usage-limits-anchor')),
      usageChip: usageChipBounds,
      visibleUsageChip: painted(usageChip, usageChipBounds),
      updateWrapper: rect(document.querySelector('.status-bar .status-updates')),
      update: rect(document.querySelector('.status-bar .status-update')),
      updateState: document.querySelector('.status-bar .status-update')?.dataset.state,
      updateControls,
      percentages,
      collisions: pairs,
      neighbors: all,
      flexItems: Array.from(document.querySelector('.status-bar').querySelectorAll('*'))
        .filter((element) => getComputedStyle(element.parentElement).display === 'flex')
        .map((element) => ({ ...rect(element), name: element.className })),
    };
  });
}

describe('status-bar usage bounds', () => {
  it('keeps usage details clear of staged restart and restart progress at narrow widths', async () => {
    await $('.status-bar').waitForExist();
    const originalSize = await browser.getWindowSize();
    const initialHeight = originalSize.height;
    const { config } = await invoke('snapshot');
    const scale = await browser.executeAsync((done) => {
      const current = window.__TAURI__.window.getCurrentWindow();
      Promise.all([current.innerSize(), current.scaleFactor()]).then(
        ([size, scaleFactor]) =>
          done({ physical: { width: size.width, height: size.height }, scaleFactor }),
        (error) => done({ error: String(error) }),
      );
    });
    const originalCssWidth = await browser.execute(() => innerWidth);
    const samples = [];
    const resizeErrors = [];
    let collisions;
    let ready = false;
    const captured = new Set();
    let installError;
    await browser.execute((account) => {
      const original = window.fetch;
      const url = (command) => window.__TAURI_INTERNALS__.convertFileSrc(command, 'ipc');
      const response = (body) =>
        Promise.resolve(
          new window.Response(JSON.stringify(body), {
            headers: { 'Content-Type': 'application/json', 'Tauri-Response': 'ok' },
          }),
        );
      const fixture = { original, turns: 3 };
      window.__overlapFixture = fixture;
      window.fetch = (input, options) => {
        if (input === url('restart_drain')) return response(fixture.turns);
        if (input === url('restart_turns')) return response(fixture.turns);
        if (input === url('release_restart')) return response(null);
        if (input === url('install_update')) return response(null);
        if (input === url('backend')) {
          const { method } = JSON.parse(options.body);
          if (method === 'provider_limits' || method === 'refresh_provider_limits') {
            return response({
              accounts: [account],
              limits: [
                {
                  account,
                  name: 'Synthetic provider',
                  signIn: 1,
                  checkedAt: new Date().toISOString(),
                  windows: [
                    {
                      id: 'five_hour',
                      label: '5h',
                      remainingPercent: 93,
                      usedPercent: 7,
                      resetsAt: null,
                    },
                    {
                      id: 'seven_day',
                      label: '7d',
                      remainingPercent: 97,
                      usedPercent: 3,
                      resetsAt: null,
                    },
                  ],
                },
              ],
            });
          }
          if (method === 'provider_wallets' || method === 'refresh_provider_wallets') {
            return response({ accounts: [account], wallets: [] });
          }
        }
        return original(input, options);
      };
    }, account);
    try {
      await act({
        action: 'set_config',
        patch: {
          providers: [...config.providers, provider],
          signIns: {
            [account]: {
              name: 'Synthetic provider',
              issuer: 'https://issuer.example.invalid',
              clientId: 'synthetic',
            },
          },
        },
      });
      const id = randomUUID();
      await invoke('workflow', {
        threadId: id,
        operation: 'create',
        input: {
          title: 'Synthetic overlap fixture',
          model: `${account}/gpt-5.5`,
          cwd: process.env.RIVER_PILOT_TEST_WORKSPACE,
        },
      });
      await $(`.thread-row[data-thread="${id}"] .thread-select`).click();
      await browser.waitUntil(
        async () => (await $('.usage-limits-chip').getText()).includes('97%'),
        {
          timeout: 20_000,
          timeoutMsg: 'Synthetic 97% limit never reached the status bar',
        },
      );
      await emit('river-pilot-update', available);
      await $('.status-bar .update-available').click();
      await browser.waitUntil(
        async () => (await $('.status-update').getAttribute('data-state')) === 'waiting',
        {
          timeout: 10_000,
          timeoutMsg: 'Synthetic restart never entered its three-turn waiting state',
        },
      );
      assert.match(await $('.status-update').getText(), /Restarts when 3 turns finish/);
      ready = true;
      const sweep = async (state) => {
        // `resizeMeasured` supplies the next native size and records its actual
        // result; DOM widths below remain the only source of responsive geometry.
        for (let step = 0; step < 100; step += 1) {
          try {
            if (step > 0) await resizeMeasured(initialHeight);
            const native = await browser.getWindowSize();
            const sample = await measure();
            samples.push({ nativeWidth: native.width, ...sample });
            assert.equal(sample.updateState, state);
            assert.equal(sample.percentages.length, 2, 'Both synthetic readings must be present');
            assert.equal(sample.updateControls.length, state === 'waiting' ? 3 : 1);
            for (const control of sample.updateControls) {
              const label = control.text.trim() || 'Cancel restart';
              for (const dimension of ['width', 'height']) {
                assert.ok(
                  Math.abs(control.painted[dimension] - control[dimension]) <= 0.01,
                  `${label} has clipped ${dimension}: ${JSON.stringify(control)}`,
                );
              }
            }
            for (const percent of sample.percentages) {
              assert.ok(
                Math.abs(percent.painted.width - percent.width) <= 0.01,
                `Clipping must not cut off the ${percent.text} reading at ${sample.viewport.innerWidth} CSS px`,
              );
            }
            assert.ok(
              sample.visibleUsageChip.width <= sample.usageAnchor.width + 0.01,
              'The visible chip, including its padding, must stay within its allocated width',
            );
            if (
              !captured.has(state) &&
              sample.viewport.innerWidth <= 760 &&
              process.env.RIVER_PILOT_TEST_RESULTS
            ) {
              // The entire runner is synthetic. These raw captures stay private:
              // publish only reviewed title/status derivatives, which mask
              // the other content even if WebKit captures the whole window.
              await browser.saveScreenshot(
                join(process.env.RIVER_PILOT_TEST_RESULTS, `status-bar-overlap-${state}-fixed.png`),
              );
              captured.add(state);
            }
            if (sample.viewport.innerWidth <= 420) break;
          } catch (error) {
            resizeErrors.push({ state, step, error: String(error) });
            break;
          }
        }
      };
      await sweep('waiting');
      // Overflow clipping must affect only the compact chip, not the portalled details.
      await $('.usage-limits-chip').click();
      await $('.usage-limits-menu').waitForExist();
      assert.equal(await $('.usage-limits-chip').getAttribute('aria-expanded'), 'true');
      assert.ok(
        await browser.execute(() => {
          const bounds = document.querySelector('.usage-limits-menu').getBoundingClientRect();
          return bounds.left >= 0 && bounds.right <= innerWidth;
        }),
        'The usage details popover must remain inside the viewport',
      );
      await browser.keys('Escape');
      await $('.usage-limits-menu').waitForExist({ reverse: true });
      assert.equal(await $('.usage-limits-chip').getAttribute('aria-expanded'), 'false');
      await browser.waitUntil(
        async () =>
          browser.execute(() => document.activeElement.classList.contains('usage-limits-chip')),
        { timeout: 5_000, timeoutMsg: 'Closing usage details must restore focus to their button' },
      );
      await $('.status-update [aria-label="Cancel restart"]').click();
      await browser.waitUntil(
        async () => (await $('.status-update').getAttribute('data-state')) === 'ready',
        { timeout: 5_000, timeoutMsg: 'Cancelling the staged restart must release its drain' },
      );
      await emit('river-pilot-update', { ...available, phase: 'installing' });
      await browser.waitUntil(
        async () => (await $('.status-update').getAttribute('data-state')) === 'restarting',
        { timeout: 5_000, timeoutMsg: 'The synthetic restart must enter its progress state' },
      );
      assert.match(await $('.status-update').getText(), /Restarting…/);
      await browser.setWindowSize(originalSize.width, originalSize.height);
      await browser.waitUntil(
        () =>
          browser.execute(
            (width) =>
              innerWidth === width && document.querySelector('.app')?.clientWidth === width,
            originalCssWidth,
          ),
        { timeout: 5_000, timeoutMsg: 'The app must settle after restoring its initial size' },
      );
      assert.equal(await browser.execute(() => innerWidth), originalCssWidth);
      ready = true;
      await sweep('restarting');
    } catch (error) {
      installError = error;
    } finally {
      collisions = samples.flatMap((sample) =>
        sample.collisions.map((collision) => ({
          nativeWidth: sample.nativeWidth,
          viewport: sample.viewport,
          ...collision,
        })),
      );
      const result = {
        samples,
        collisions,
        resizeErrors,
        phaseReady: ready,
        webDriverSize: originalSize,
        tauriSize: scale,
      };
      if (process.env.RIVER_PILOT_TEST_RESULTS) {
        await writeFile(
          join(process.env.RIVER_PILOT_TEST_RESULTS, 'status-bar-overlap.json'),
          JSON.stringify(result, null, 2),
        );
      }
      process.stdout.write(
        `[status-bar-overlap] ${JSON.stringify({ samples: samples.length, collisions, resizeErrors }, null, 2)}\n`,
      );
      if (await $('.status-update[data-state="waiting"]').isExisting()) {
        await $('.status-update [aria-label="Cancel restart"]')
          .click()
          .catch(() => {});
      }
      await browser.execute(() => {
        if (window.__overlapFixture) window.fetch = window.__overlapFixture.original;
        delete window.__overlapFixture;
      });
      await act({
        action: 'set_config',
        patch: { providers: config.providers, signIns: { [account]: null } },
      }).catch(() => {});
      await emit('river-pilot-update', { ...available, phase: 'idle', available: null }).catch(
        () => {},
      );
      await browser.setWindowSize(originalSize.width, originalSize.height).catch(() => {});
    }
    if (installError) throw installError;
    assert.ok(ready, 'The fixture must reach both synthetic 97% and the three-turn state');
    assert.equal(
      resizeErrors.length,
      0,
      'Width failures are fixture failures, not product evidence',
    );
    for (const state of ['waiting', 'restarting']) {
      assert.ok(
        samples.some((sample) => sample.updateState === state && sample.viewport.innerWidth <= 720),
        `The fixture must measure ${state} at a narrow width`,
      );
      assert.ok(
        samples.some((sample) => sample.updateState === state && sample.viewport.innerWidth <= 420),
        `The ${state} fixture must complete the sweep through 420 CSS px`,
      );
    }
    assert.equal(
      collisions.length,
      0,
      'Painted usage percentages must not overlap a neighboring status-bar control',
    );
  });
});
