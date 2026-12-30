import assert from 'node:assert/strict';
import { $, $$, browser } from '@wdio/globals';
import { after, describe, it } from 'mocha';
import { resizeWindow } from './pane-width.mjs';

/** Where the open Settings page stands, and what of the window around it is out of reach. */
const layout = () =>
  browser.execute(() => {
    const box = (selector) => document.querySelector(selector).getBoundingClientRect();
    const dialog = box('.settings-window');
    const side = box('.settings-side');
    const main = box('.settings-main');
    const body = document.querySelector('.settings-body');
    return {
      above: side.bottom <= main.top + 1,
      beside: side.right <= main.left + 1,
      // Past the edge of its part, the dialog or the window, a control is cut off.
      cut: [
        ...document.querySelectorAll(
          ':is(.settings-side, .settings-head, .settings-footer) :is(button, input, h2, h3)',
        ),
      ]
        .filter((control) => {
          const { left, top, right, bottom, width, height } = control.getBoundingClientRect();
          // The list of pages scrolls when it is short of room; here it must not need to.
          const part = control
            .closest('.settings-side, .settings-head, .settings-footer')
            .getBoundingClientRect();
          return (
            !width ||
            !height ||
            left < Math.max(0, dialog.left, part.left) - 1 ||
            top < Math.max(0, dialog.top, part.top) - 1 ||
            right > Math.min(window.innerWidth, dialog.right, part.right) + 1 ||
            bottom > Math.min(window.innerHeight, dialog.bottom, part.bottom) + 1
          );
        })
        .map((control) => control.getAttribute('aria-label') ?? control.textContent),
      sideways: body.scrollWidth - body.clientWidth,
      room: body.clientHeight,
    };
  });

/** Resizes the window, and waits for its height as `resizeWindow` does for its width. */
async function resize(width, height) {
  await resizeWindow(width, height);
  await browser.waitUntil(
    () =>
      browser.execute(
        (width, height) =>
          Math.abs(window.innerWidth - width) <= 40 && Math.abs(window.innerHeight - height) <= 60,
        width,
        height,
      ),
    { timeoutMsg: `the window never became ${width} x ${height}` },
  );
}

async function assertAbove(what) {
  const { above, cut, sideways, room } = await layout();
  assert.equal(above, true, `${what}: the list is above the page`);
  assert.deepEqual(cut, [], `${what}: nothing is cut off`);
  assert.ok(sideways <= 1, `${what}: the page scrolls sideways by ${sideways}px`);
  assert.ok(room >= 150, `${what}: only ${room}px are left for the settings`);
}

describe('Settings in a narrow window', () => {
  let size;
  after(async () => {
    if (await $('.settings-window').isExisting()) await $('[aria-label="Close settings"]').click();
    if (size) await browser.setWindowSize(size.width, size.height);
  });

  it('lists its pages above the open one, which fits, with every page, Close and Done in reach', async () => {
    await $('.status-bar').waitForExist();
    size = await browser.getWindowSize();
    await browser.executeAsync((done) =>
      window.__TAURI__.event.emit('river-pilot-open-settings', null).then(done),
    );
    await $('.settings-window').waitForDisplayed();
    for (const width of [1180, 700]) {
      await resize(width, 760);
      await $('.settings-nav button[data-page="hosts"]').click();
      await $('.settings-page[data-page="hosts"]').waitForDisplayed();
      const { beside, sideways } = await layout();
      assert.equal(beside, true, `${width}px keeps the list beside the page`);
      assert.ok(sideways <= 1, `${width}px: Hosts scrolls sideways by ${sideways}px`);
    }

    // The smallest window the app allows (`tauri.conf.json`).
    await resize(420, 620);
    const pages = await $$('.settings-nav button').map((page) => page.getAttribute('data-page'));
    assert.ok(pages.length > 1);
    for (const page of pages) {
      const button = $(`.settings-nav button[data-page="${page}"]`);
      // An extension may take its page away once it has asked its service.
      if (!(await button.isExisting())) continue;
      await button.click();
      await $(`.settings-page[data-page="${page}"]`).waitForDisplayed();
      await assertAbove(page);
    }

    // A search puts a count beside each page, which can take the list another row.
    await $('[aria-label="Search settings"]').setValue('e');
    await $('.settings-result-count').waitForDisplayed();
    await assertAbove('search');
    await $('[aria-label="Clear search"]').click();

    await $('.settings-footer').$('button=Done').click();
    await $('.settings-window').waitForExist({ reverse: true });
  });
});
