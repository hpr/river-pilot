import assert from 'node:assert/strict';
import { browser, $ } from '@wdio/globals';
import { describe, it } from 'mocha';

const HEADING = '.add-provider h2';

/** Where `selector`'s element is, and whether each of its corners shows. */
const placed = (selector) =>
  browser.execute((selector) => {
    const item = document.querySelector(selector);
    const { left, top, right, bottom } = item.getBoundingClientRect();
    const shows = [
      [left + 6, top + 6],
      [right - 6, top + 6],
      [left + 6, bottom - 6],
      [right - 6, bottom - 6],
    ].map(([x, y]) => item.contains(document.elementFromPoint(x, y)));
    return { left, top, right, bottom, shows };
  }, selector);

const ALL = [true, true, true, true];

async function openAddProvider(palette) {
  await browser.execute((palette) => {
    window.localStorage.setItem('river-pilot-palette', palette);
  }, palette);
  await browser.refresh();
  await browser.waitUntil(() =>
    browser.execute(
      (palette) =>
        document.documentElement.dataset.palette === palette &&
        'glass' in document.documentElement.dataset &&
        document.querySelector('.status-bar') !== null,
      palette,
    ),
  );
  await browser.executeAsync((done) =>
    window.__TAURI__.event.emit('river-pilot-open-settings', null).then(done),
  );
  await $('.settings-window').waitForDisplayed();
  await $('.settings-window').$('button=Providers').click();
  await $('.settings-window').$('button=Add provider').click();
  await $(HEADING).waitForDisplayed();
}

/** Right-clicks the sheet's heading, selected, and says where. */
async function openMenu() {
  const pointer = await browser.execute((heading) => {
    const text = document.querySelector(heading);
    const { left, bottom } = text.getBoundingClientRect();
    const at = { x: Math.round(left + 5), y: Math.round(bottom - 5) };
    document.getSelection().selectAllChildren(text);
    text.dispatchEvent(
      new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: at.x,
        clientY: at.y,
      }),
    );
    return at;
  }, HEADING);
  await $('.add-provider .context-menu').waitForExist();
  return pointer;
}

describe('A menu and a toast in a dialog', () => {
  // Each built-in theme on glass, which blurs what is behind a dialog.
  for (const palette of ['mac', 'sakura'])
    it(`show whole and where they belong in ${palette}`, async () => {
      await openAddProvider(palette);
      const pointer = await openMenu();
      const menu = await placed('.add-provider .context-menu');
      assert.deepEqual(
        { x: Math.round(menu.left), y: Math.round(menu.top), shows: menu.shows },
        { ...pointer, shows: ALL },
        'the menu opens at the pointer',
      );

      await $('.add-provider .context-menu').$('button*=Copy').click();
      await $('.add-provider .toast').waitForExist();
      const toast = await placed('.add-provider .toast');
      const heading = await placed(HEADING);
      const middle = ({ left, right }) => (left + right) / 2;
      assert.deepEqual(
        {
          above: Math.round(heading.top - toast.bottom),
          centered: Math.abs(middle(heading) - middle(toast)) <= 1,
          shows: toast.shows,
        },
        { above: 8, centered: true, shows: ALL },
        'the toast is just above what was copied',
      );
    });

  it('leaves the dialog and what was typed when Escape closes the menu', async () => {
    await openAddProvider('mac');
    const typed = $('.add-provider input[type="search"]');
    await typed.setValue('open');
    await openMenu();
    await browser.keys('Escape');
    assert.equal(await typed.getValue(), 'open', 'what was typed is still there');
    await $('.context-menu').waitForExist({ reverse: true });
    assert.equal(await $(HEADING).isDisplayed(), true, 'the dialog is still open');

    // The next presses are the dialog's own: its search, then itself. Settings stays under it.
    await browser.keys('Escape');
    assert.equal(await typed.getValue(), '');
    await browser.keys('Escape');
    await $('.add-provider').waitForExist({ reverse: true });
    assert.equal(await $('.settings-window').isDisplayed(), true, 'Settings is still open');
  });
});
