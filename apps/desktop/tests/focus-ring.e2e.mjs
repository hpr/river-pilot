import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { browser, $ } from '@wdio/globals';
import { describe, it } from 'mocha';
import { contrast } from './contrast.mjs';
import { startDecisionFixture } from './needs-decision-fixture.mjs';
import { setTheme } from './theme.mjs';
import { seedLongTranscript } from './transcript-fixture.mjs';

async function invoke(command, args = {}) {
  const response = await browser.executeAsync(
    (command, args, done) => {
      window.__TAURI__.core.invoke(command, args).then(
        (value) => done({ value }),
        (error) => done({ error: String(error) }),
      );
    },
    command,
    args,
  );
  assert.equal(response.error, undefined, `invoke ${command}`);
  return response.value;
}

const railFocus = () =>
  browser.execute(() => {
    const rail = document.querySelector('.chat-scrollbar');
    const style = window.getComputedStyle(rail);
    return {
      focused: document.activeElement === rail,
      active: document.activeElement?.className,
      scrolled: document.querySelector('.messages').scrollTop,
      outline: `${style.outlineStyle} ${style.outlineWidth}`,
      pane: window.getComputedStyle(document.querySelector('.messages')).outlineStyle,
      input: document.documentElement.dataset.input ?? null,
      windowFocused: document.hasFocus(),
    };
  });

/** WebDriver key code points: a bare string would type its letters. */
const ALT = '\uE00A';
const ARROW_DOWN = '\uE015';

describe('Focus rings', () => {
  it('draws none when the transcript scrollbar is dragged and a subtle one from the keyboard', async () => {
    await $('.status-bar').waitForExist();
    const id = randomUUID();
    await invoke('workflow', {
      threadId: id,
      operation: 'create',
      input: { title: 'Focus ring', cwd: process.env.RIVER_PILOT_TEST_WORKSPACE },
    });
    seedLongTranscript(id);
    await $(`.thread-row[data-thread="${id}"] .thread-select`).click();
    await $('.messages[data-history-loaded="true"]').waitForExist();
    await $('.chat-scrollbar-thumb').waitForDisplayed();
    await $('[aria-label="Message"]').click();
    await browser.execute(() => {
      const rail = document.querySelector('.chat-scrollbar');
      const thumb = rail.querySelector('.chat-scrollbar-thumb');
      const { left, top, width, height } = thumb.getBoundingClientRect();
      const at = (type, y) =>
        new window.PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          button: 0,
          clientX: left + width / 2,
          clientY: y,
        });
      thumb.dispatchEvent(at('pointerdown', top + height / 2));
      rail.dispatchEvent(at('pointermove', top + height / 2 - 120));
      rail.dispatchEvent(at('pointerup', top + height / 2 - 120));
    });
    await browser.saveScreenshot(
      join(process.env.RIVER_PILOT_TEST_RESULTS, 'scrollbar-dragged.png'),
    );
    const dragged = await railFocus();
    assert.equal(dragged.focused, true, `the drag focuses the rail: ${JSON.stringify(dragged)}`);
    assert.equal(dragged.input, 'pointer', JSON.stringify(dragged));
    assert.match(dragged.outline, /^none/, `a drag drew a ring: ${JSON.stringify(dragged)}`);
    assert.equal(dragged.pane, 'none');
    await browser.keys('ArrowDown');
    await browser.saveScreenshot(
      join(process.env.RIVER_PILOT_TEST_RESULTS, 'scrollbar-keyboard.png'),
    );
    const keyboard = await railFocus();
    assert.equal(
      keyboard.input,
      null,
      `a key press clears pointer input: ${JSON.stringify(keyboard)}`,
    );
    // `:focus` matches only in a focused window, and the harness keeps the app from taking focus on macOS.
    if (keyboard.windowFocused)
      assert.equal(
        keyboard.outline,
        'solid 1px',
        `keyboard focus ring: ${JSON.stringify(keyboard)}`,
      );
    await browser.execute(() => document.activeElement?.blur());
  });

  it('keeps a clicked reply ringless through Option, and rings it from the keyboard', async () => {
    const id = randomUUID();
    await invoke('workflow', {
      threadId: id,
      operation: 'create',
      input: { title: 'Option ring', cwd: process.env.RIVER_PILOT_TEST_WORKSPACE },
    });
    seedLongTranscript(id);
    await $(`.thread-row[data-thread="${id}"] .thread-select`).click();
    await $('.messages[data-history-loaded="true"]').waitForExist();
    const replyFocus = () =>
      browser.execute(() => {
        const focused = document.activeElement;
        const style = window.getComputedStyle(focused);
        return {
          reply: focused.matches('.message.assistant'),
          outline: `${style.outlineStyle} ${style.outlineWidth}`,
          input: document.documentElement.dataset.input ?? null,
          windowFocused: document.hasFocus(),
        };
      });
    for (const theme of ['light', 'dark']) {
      await setTheme(theme);
      await $('.message.assistant').waitForExist();
      await browser.execute(() =>
        [...document.querySelectorAll('.message.assistant')]
          .at(-1)
          .scrollIntoView({ block: 'center' }),
      );
      // The embedded WebDriver's click sends no pointerdown, so press the reply the way a pointer does.
      await browser.execute(() => {
        const reply = [...document.querySelectorAll('.message.assistant')].at(-1);
        const { left, top, width, height } = reply.getBoundingClientRect();
        reply.dispatchEvent(
          new window.PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            pointerId: 1,
            button: 0,
            clientX: left + width / 2,
            clientY: top + height / 2,
          }),
        );
        reply.focus();
      });
      await browser.keys(ALT);
      const option = await replyFocus();
      assert.equal(option.reply, true, `the click focuses the reply: ${JSON.stringify(option)}`);
      assert.equal(
        option.input,
        'pointer',
        `Option keeps pointer input: ${JSON.stringify(option)}`,
      );
      assert.match(option.outline, /^none/, `Option drew a ring: ${JSON.stringify(option)}`);
      await browser.saveScreenshot(
        join(process.env.RIVER_PILOT_TEST_RESULTS, `reply-option-${theme}.png`),
      );
      await browser.keys(ARROW_DOWN);
      const keyboard = await replyFocus();
      assert.equal(
        keyboard.input,
        null,
        `a real key shows keyboard focus: ${JSON.stringify(keyboard)}`,
      );
      if (keyboard.windowFocused)
        assert.equal(
          keyboard.outline,
          'solid 1px',
          `keyboard focus ring: ${JSON.stringify(keyboard)}`,
        );
      await browser.saveScreenshot(
        join(process.env.RIVER_PILOT_TEST_RESULTS, `reply-keyboard-${theme}.png`),
      );
      await browser.execute(() => document.activeElement?.blur());
    }
    await setTheme('light');
  });

  it('tells a field with the focus from the same field at rest by its edge', async () => {
    const fields = (place) =>
      browser.execute((place) => {
        // The nearest solid ground, which shows where an edge is transparent.
        const ground = (item) => {
          const { backgroundColor } = window.getComputedStyle(item);
          return /^rgb\(/.test(backgroundColor) ? backgroundColor : ground(item.parentElement);
        };
        const edge = (field) => {
          const { borderTopColor, borderTopWidth } = window.getComputedStyle(field);
          const shows = borderTopWidth !== '0px' && !/, 0\)$/.test(borderTopColor);
          return shows ? borderTopColor : ground(field.parentElement);
        };
        const typed =
          "input:not([type='checkbox'], [type='radio'], [type='range'], [type='color'], [type='file']), textarea";
        return [...document.querySelector(place).querySelectorAll(typed)]
          .filter((field) => field.checkVisibility() && !field.disabled)
          .map((field) => {
            document.activeElement?.blur();
            const rest = edge(field);
            field.focus();
            const seen = { rest, now: edge(field), focused: field.matches(':focus') };
            field.blur();
            return { name: field.ariaLabel || field.placeholder || field.id, ...seen };
          });
      }, place);
    const told = async (place) => {
      const seen = await fields(place);
      assert.ok(seen.length > 0, `${place} shows no field`);
      for (const { name, rest, now, focused } of seen) {
        // `:focus` matches only in a focused window, and the harness keeps the app from taking focus on macOS.
        if (process.platform === 'darwin' && !focused) continue;
        const ratio = contrast(rest, now);
        assert.ok(ratio >= 3, `${place} ${name}: the edge changes by ${ratio.toFixed(2)} to 1`);
      }
    };
    const id = randomUUID();
    await invoke('workflow', {
      threadId: id,
      operation: 'create',
      input: { title: 'Decision to answer', cwd: process.env.RIVER_PILOT_TEST_WORKSPACE },
    });
    await $(`.thread-row[data-thread="${id}"] .thread-select`).click();
    const release = await startDecisionFixture(invoke, id, [
      {
        kind: 'decision',
        title: 'Release channel',
        question: 'Which release channel should receive this build?',
        blocked_on: 'Choose a release channel.',
        options: ['Canary', 'Stable'],
        url: `thread:${id}`,
      },
    ]);
    const dock = $('.conversation .decision-dock .dock-heading');
    await dock.waitForDisplayed();
    if ((await dock.getAttribute('aria-expanded')) === 'false') await dock.click();
    await $('.dock-form textarea').waitForDisplayed();
    for (const theme of ['light', 'dark']) {
      await setTheme(theme);
      await told('.dock-form');
    }
    await release();

    await $('[data-destination="history"]').click();
    await $('.work-filters input').waitForDisplayed();
    for (const theme of ['light', 'dark']) {
      await setTheme(theme);
      await told('.work-filters');
    }
    await browser.executeAsync((done) =>
      window.__TAURI__.event.emit('river-pilot-open-settings', null).then(done),
    );
    await $('.settings-body input').waitForDisplayed();
    for (const theme of ['light', 'dark']) {
      await setTheme(theme);
      await told('.settings-window');
    }
    await setTheme('light');
  });
});
