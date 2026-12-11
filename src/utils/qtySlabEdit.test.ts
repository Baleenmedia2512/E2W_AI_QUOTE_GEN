import { describe, expect, it } from 'vitest';
import { applyExecutiveSummaryFieldEdit } from './quoteEditValidation';
import { buildExecutiveSummaryRows } from './quoteGrouping';
import { measureExecutiveSummaryRows } from '../pdf/templates/corporateMinimalSummary';
import type { QuoteItem } from '../types/quote';

function line(
  id: string,
  slab: string | undefined,
  kind: 'display' | 'pf',
  quantity: number,
): QuoteItem {
  return {
    id,
    description:
      kind === 'display'
        ? 'Auto Semi Branding - Display Price'
        : 'Auto Semi Branding - Printing & Fixing Price',
    serviceId: 'auto-semi',
    serviceName: 'Auto Semi Branding',
    city: 'Chennai',
    qtySlabKey: slab,
    quantity,
    rate: kind === 'display' ? 10 : 100,
    total: 0,
    duration: kind === 'display' ? 30 : undefined,
    durationUnit: kind === 'display' ? 'days' : undefined,
  };
}

describe('qty package edits stay isolated', () => {
  const items: QuoteItem[] = [
    line('a1', 'slab_1', 'display', 500),
    line('a2', 'slab_1', 'pf', 500),
    line('b1', 'slab_2', 'display', 1000),
    line('b2', 'slab_2', 'pf', 1000),
    line('c1', 'slab_3', 'display', 2000),
    line('c2', 'slab_3', 'pf', 2000),
  ];

  it('qty edit on one package does not touch other packages', () => {
    const next = applyExecutiveSummaryFieldEdit(items, 'b1', 'quantity', 1200);
    expect(next.find((i) => i.id === 'b1')?.quantity).toBe(1200);
    expect(next.find((i) => i.id === 'b2')?.quantity).toBe(1200); // Display + P&F stay in sync
    expect(next.find((i) => i.id === 'a1')?.quantity).toBe(500);
    expect(next.find((i) => i.id === 'a2')?.quantity).toBe(500);
    expect(next.find((i) => i.id === 'c1')?.quantity).toBe(2000);
    expect(next.find((i) => i.id === 'c2')?.quantity).toBe(2000);
  });

  it('non-slab service still syncs Display + P&F qty', () => {
    const plain = [line('x1', undefined, 'display', 5), line('x2', undefined, 'pf', 5)];
    const next = applyExecutiveSummaryFieldEdit(plain, 'x1', 'quantity', 25);
    expect(next.every((i) => i.quantity === 25)).toBe(true);
  });
});

describe('PDF summary measuring keeps one unit per package row', () => {
  it('does not merge package rows and tags them with a group key', () => {
    const rows = buildExecutiveSummaryRows([
      line('a1', 'slab_1', 'display', 500),
      line('a2', 'slab_1', 'pf', 500),
      line('b1', 'slab_2', 'display', 1000),
      line('b2', 'slab_2', 'pf', 1000),
    ]);
    const units = measureExecutiveSummaryRows(rows);
    expect(units).toHaveLength(rows.length);
    expect(units.every((u) => u.height > 0)).toBe(true);
    const keys = new Set(units.map((u) => u.data.pdfGroupKey));
    expect(keys.size).toBe(1);
    expect([...keys][0]).toBeTruthy();
  });
});
