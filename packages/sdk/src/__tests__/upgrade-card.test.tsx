// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../hooks.js', () => ({ useSubscription: () => ({ upgrade: vi.fn() }) }));
const { UpgradeCard } = await import('../ui-pro-components.js');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function render(props: Parameters<typeof UpgradeCard>[0]): string {
  const el = document.createElement('div');
  act(() => createRoot(el).render(<UpgradeCard {...props} />));
  return el.querySelector('button')?.textContent ?? '';
}

/** #718: PAS has no subscription, so the card never invents a price. */
describe('UpgradeCard price', () => {
  it('renders no price when priceLabel is not passed', () => {
    const text = render({});
    expect(text).toBe('Subscribe');
    expect(text).not.toMatch(/\$|—/);
  });

  it('renders the price only when the caller passes one', () => {
    expect(render({ priceLabel: '$9/month' })).toBe('Subscribe — $9/month');
  });
});
