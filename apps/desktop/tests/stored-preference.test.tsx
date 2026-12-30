// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { storedPreference } from '../src/storedPreference';

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

it('follows its own key as another window writes it, and no other', () => {
  localStorage.setItem('size', 'small');
  const parse = vi.fn((saved: string | null) => saved ?? 'none');
  const size = storedPreference('size', parse);
  const Size = () => <p>{size.use()}</p>;
  const container = document.createElement('div');
  const root = createRoot(container);
  act(() => root.render(<Size />));
  const written = (key: string | null) =>
    act(() => void window.dispatchEvent(new StorageEvent('storage', { key })));

  parse.mockClear();
  written('a-draft');
  expect(parse).not.toHaveBeenCalled();
  localStorage.setItem('size', 'large');
  written('size');
  expect(container.textContent).toBe('large');
  localStorage.clear();
  written(null);
  expect(container.textContent).toBe('none');
  act(() => root.unmount());
});
