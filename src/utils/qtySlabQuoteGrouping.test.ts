import { describe, expect, it } from 'vitest';
import { buildExecutiveSummaryRows, splitItemsByQtySlabPackage } from './quoteGrouping';
import type { QuoteItem } from '../types/quote';

function item(partial: Partial<QuoteItem> & Pick<QuoteItem, 'id' | 'description'>): QuoteItem {
  return {
    quantity: 1,
    rate: 100,
    total: 100,
    ...partial,
  };
}

describe('qty slab executive / breakdown grouping', () => {
  it('builds two executive rows with rowspan on same service', () => {
    const items: QuoteItem[] = [
      item({
        id: '1',
        description: 'Bus Semi Branding - Display Price',
        serviceId: 'bus-semi',
        serviceName: 'Bus Semi Branding',
        qtySlabKey: 'slab_1',
        quantity: 5,
        rate: 500,
        total: 75000,
        duration: 30,
        durationUnit: 'days',
      }),
      item({
        id: '2',
        description: 'Bus Semi Branding - Printing & Fixing Price',
        serviceId: 'bus-semi',
        serviceName: 'Bus Semi Branding',
        qtySlabKey: 'slab_1',
        quantity: 5,
        rate: 4000,
        total: 20000,
      }),
      item({
        id: '3',
        description: 'Bus Semi Branding - Display Price',
        serviceId: 'bus-semi',
        serviceName: 'Bus Semi Branding',
        qtySlabKey: 'slab_2',
        quantity: 2,
        rate: 600,
        total: 36000,
        duration: 30,
        durationUnit: 'days',
      }),
      item({
        id: '4',
        description: 'Bus Semi Branding - Printing & Fixing Price',
        serviceId: 'bus-semi',
        serviceName: 'Bus Semi Branding',
        qtySlabKey: 'slab_2',
        quantity: 2,
        rate: 3500,
        total: 7000,
      }),
    ];

    const rows = buildExecutiveSummaryRows(items);
    expect(rows).toHaveLength(2);
    expect(rows[0].serviceRowSpan).toBe(2);
    expect(rows[1].serviceRowSpan).toBe(0);
    expect(rows[0].serviceId).toBe(rows[1].serviceId);

    const packages = splitItemsByQtySlabPackage(items);
    expect(packages).toHaveLength(2);
    expect(packages[0].every((i) => i.qtySlabKey === 'slab_1')).toBe(true);
    expect(packages[1].every((i) => i.qtySlabKey === 'slab_2')).toBe(true);
  });
});
