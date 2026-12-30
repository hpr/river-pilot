// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { showToast, Toast } from '../src/Toast';

let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(document.body.appendChild(document.createElement('div')));
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it('shows in the dialog it is about, and nowhere once that has closed', async () => {
  const dialog = document.body.appendChild(document.createElement('dialog'));
  const copied = dialog.appendChild(document.createElement('p'));
  dialog.setAttribute('open', '');
  await act(async () => root.render(<Toast />));
  await act(async () => showToast('Copied', copied));
  expect(dialog.querySelector<HTMLElement>('.toast')?.hidden).toBe(false);

  // The dialog leaves the page, and the window is drawn again while the toast's moment lasts.
  dialog.removeAttribute('open');
  dialog.remove();
  await act(async () => root.render(<Toast />));
  expect(document.querySelector<HTMLElement>('body > .toast')?.hidden).toBe(true);
});
