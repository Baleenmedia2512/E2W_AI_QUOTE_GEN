import { describe, expect, it } from 'vitest';
import { hasMultipleQtySlabs, listQtySlabKeys } from './qtySlabPricing';
import {
  normalizeVendorRateRow,
  vendorRatesToDbServices,
} from '../services/vendorRateService';
import type { VendorRateRow } from '../types/vendorRate';

describe('qty_slabs vendor to catalog pass-through', () => {
  it('keeps qty_slabs through normalize to catalog metadata', () => {
    const row = normalizeVendorRateRow({
      service_id: 'bus-semi-branding-rotn',
      service_name: 'Bus Semi Branding',
      metadata: {
        city: 'Rotn',
        medium: 'Bus Semi Branding',
        qty_slabs_enabled: true,
        pricing: {
          display_price: 11500,
          printing_and_mounting_price: 5000,
        },
        qty_slabs: {
          slab_1: {
            label: '5 bus',
            min_qty: 5,
            display_cost: 10000,
            printing_and_mounting_cost: 4000,
          },
          slab_2: {
            label: '2 bus',
            min_qty: 2,
            display_cost: 16000,
            printing_and_mounting_cost: 3500,
          },
        },
      },
    });
    expect(row?.qty_slabs?.slab_1).toBeTruthy();
    expect(row?.qty_slabs?.slab_2).toBeTruthy();
    expect(row?.qty_slabs_enabled).toBe(true);

    const catalog = vendorRatesToDbServices([row as VendorRateRow]);
    const meta = (catalog[0].metadata || {}) as Record<string, unknown>;
    expect(listQtySlabKeys(meta)).toEqual(['slab_1', 'slab_2']);
    expect(hasMultipleQtySlabs(meta)).toBe(true);
  });
});