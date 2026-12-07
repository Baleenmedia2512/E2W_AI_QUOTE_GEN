import { describe, expect, it } from 'vitest';
import {
  applyQtySlab1ToMetadata,
  applyQtySlabToMetadata,
  getQtySlab1,
  listQtySlabKeys,
} from './qtySlabPricing';

const sampleMeta = {
  qty_slabs_enabled: true,
  min_qty: 1,
  pricing: {
    display_price: 11500,
    printing_and_mounting_price: 5000,
  },
  qty_slabs: {
    slab_1: {
      label: '5 bus',
      min_qty: 5,
      min_days: 30,
      display_cost: 10000,
      printing_and_mounting_cost: 4000,
      pricing: {
        display_price: 'NA',
        printing_and_mounting_price: 'NA',
      },
    },
    slab_2: {
      label: '2 bus',
      min_qty: 2,
      display_cost: 16000,
      printing_and_mounting_cost: 3500,
    },
  },
};

describe('qtySlabPricing', () => {
  it('returns null when qty_slabs_enabled is false', () => {
    expect(
      getQtySlab1({
        qty_slabs_enabled: false,
        qty_slabs: { slab_1: { min_qty: 5, display_cost: 10000 } },
      }),
    ).toBeNull();
  });

  it('returns null when slab_1 missing', () => {
    expect(
      getQtySlab1({
        qty_slabs_enabled: true,
        qty_slabs: { slab_2: { min_qty: 2, display_cost: 16000 } },
      }),
    ).toBeNull();
  });

  it('lists both slab keys', () => {
    expect(listQtySlabKeys(sampleMeta)).toEqual(['slab_1', 'slab_2']);
  });

  it('prefers slab_1 display_cost / P&M over top-level when enabled', () => {
    const next = applyQtySlab1ToMetadata({ ...sampleMeta });
    expect(next.qty_slab_applied).toBe('slab_1');
    expect(Number(next.min_qty)).toBe(5);
    expect(Number(next.min_days)).toBe(30);
    const p = next.pricing as Record<string, unknown>;
    expect(Number(p.display_price)).toBe(10000);
    expect(Number(p.printing_and_mounting_price)).toBe(4000);
  });

  it('applies slab_2 when requested', () => {
    const next = applyQtySlabToMetadata({ ...sampleMeta }, 'slab_2');
    expect(next.qty_slab_applied).toBe('slab_2');
    expect(Number(next.min_qty)).toBe(2);
    const p = next.pricing as Record<string, unknown>;
    expect(Number(p.display_price)).toBe(16000);
    expect(Number(p.printing_and_mounting_price)).toBe(3500);
  });

  it('keeps old pricing when slabs empty', () => {
    const meta = {
      qty_slabs_enabled: false,
      qty_slabs: {},
      pricing: {
        display_price: 11500,
        printing_and_mounting_price: 5000,
      },
      min_qty: 5,
    };
    const next = applyQtySlab1ToMetadata(meta);
    expect(next.qty_slab_applied).toBeUndefined();
    expect(next.pricing).toEqual(meta.pricing);
    expect(next.min_qty).toBe(5);
  });
});
