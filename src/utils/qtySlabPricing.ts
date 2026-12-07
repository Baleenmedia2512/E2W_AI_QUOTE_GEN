/**
 * Qty slab pricing (Bus Semi etc. from RMS).
 *
 * Rule:
 * - Prefer metadata.qty_slabs.<key> commercial values when enabled
 * - Default key = slab_1 when present; else first available
 * - If no usable qty slabs / qty_slabs_enabled === false → keep old top-level pricing
 * - Does NOT touch Theatre metadata.slabs (multi_rate_slabs)
 */

function isNaLike(value: unknown): boolean {
  if (value == null || value === '') return true;
  if (typeof value === 'string' && value.trim().toUpperCase() === 'NA') return true;
  return false;
}

function hasUsableAmount(value: unknown): boolean {
  if (isNaLike(value)) return false;
  const n = Number(
    typeof value === 'string'
      ? value.replace(/,/g, '').replace(/^₹\s*/u, '').replace(/^Rs\.?\s*/i, '').trim()
      : value,
  );
  return Number.isFinite(n) && n > 0;
}

function firstUsable(...values: unknown[]): unknown {
  for (const v of values) {
    if (hasUsableAmount(v)) return v;
    if (typeof v === 'string') {
      const s = v.trim();
      if (s && s.toUpperCase() !== 'NA') return s;
    }
  }
  return undefined;
}

function coerceQtySlabs(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function normalizeQtySlabKey(key: string): string {
  const k = key.trim().toLowerCase();
  if (k === 'slab1') return 'slab_1';
  if (k === 'slab2') return 'slab_2';
  return k;
}

export interface QtySlabInfo {
  key: string;
  slab: Record<string, unknown>;
  label: string;
  minQty?: number;
}

function readPositiveNumber(...values: unknown[]): number | undefined {
  for (const v of values) {
    if (isNaLike(v)) continue;
    const n = Number(
      typeof v === 'string' ? v.replace(/,/g, '').replace(/^₹\s*/u, '').trim() : v,
    );
    if (Number.isFinite(n) && n > 0) return n;
  }
  return undefined;
}

function formatChipMoney(value: unknown): string | null {
  const n = readPositiveNumber(value);
  if (n == null) return null;
  return `₹${Math.round(n).toLocaleString('en-IN')}`;
}

/** Enabled qty_slabs map, or null. */
export function getQtySlabsMap(
  meta: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!meta) return null;
  if (meta.qty_slabs_enabled === false) return null;
  return coerceQtySlabs(meta.qty_slabs);
}

/** List usable qty slab keys in stable order (slab_1, slab_2, …). */
export function listQtySlabKeys(
  meta: Record<string, unknown> | null | undefined,
): string[] {
  const slabs = getQtySlabsMap(meta);
  if (!slabs) return [];
  const keys = Object.keys(slabs)
    .map(normalizeQtySlabKey)
    .filter((k) => {
      const raw = slabs[k] ?? slabs[k.replace('_', '')];
      return raw && typeof raw === 'object' && !Array.isArray(raw);
    });
  const unique = [...new Set(keys)];
  return unique.sort((a, b) => {
    const na = Number(a.replace(/\D/g, '')) || 0;
    const nb = Number(b.replace(/\D/g, '')) || 0;
    return na - nb;
  });
}

/** Return one qty slab object when enabled + present. */
export function getQtySlab(
  meta: Record<string, unknown> | null | undefined,
  slabKey: string,
): Record<string, unknown> | null {
  const slabs = getQtySlabsMap(meta);
  if (!slabs) return null;
  const key = normalizeQtySlabKey(slabKey);
  const slab = slabs[key] ?? slabs[key.replace('_', '')];
  if (!slab || typeof slab !== 'object' || Array.isArray(slab)) return null;
  return slab as Record<string, unknown>;
}

/** @deprecated Prefer getQtySlab(meta, 'slab_1') */
export function getQtySlab1(
  meta: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  return getQtySlab(meta, 'slab_1');
}

export function listQtySlabs(
  meta: Record<string, unknown> | null | undefined,
): QtySlabInfo[] {
  return listQtySlabKeys(meta).map((key) => {
    const slab = getQtySlab(meta, key)!;
    const pricing =
      slab.pricing && typeof slab.pricing === 'object' && !Array.isArray(slab.pricing)
        ? (slab.pricing as Record<string, unknown>)
        : {};
    const minQty = readPositiveNumber(slab.min_qty, pricing.min_qty);
    const label = formatQtySlabChipLabel(key, slab);
    return { key, slab, label, minQty };
  });
}

/** Chip label — avoid bare "Slab 1"; prefer RMS label / min + rate. */
export function formatQtySlabChipLabel(
  key: string,
  slab: Record<string, unknown>,
): string {
  const pricing =
    slab.pricing && typeof slab.pricing === 'object' && !Array.isArray(slab.pricing)
      ? (slab.pricing as Record<string, unknown>)
      : {};
  const rawLabel = String(slab.label || slab.name || '').trim();
  if (rawLabel && rawLabel.toUpperCase() !== 'NA') return rawLabel;

  const minQty = readPositiveNumber(slab.min_qty, pricing.min_qty);
  const money = formatChipMoney(
    firstUsable(
      pricing.display_unit_price_per_day,
      slab.display_unit_price_per_day,
      pricing.display_price,
      slab.display_cost,
    ),
  );
  const parts: string[] = [];
  if (minQty != null) parts.push(`Min ${minQty}`);
  if (money) parts.push(money);
  if (parts.length) return parts.join(' · ');
  return key.replace(/_/g, ' ');
}

/**
 * Overlay the chosen qty slab commercial fields onto metadata.
 * Missing/NA slab fields fall back to existing top-level values (old structure).
 * Unknown / missing slab → metadata unchanged.
 */
export function applyQtySlabToMetadata(
  meta: Record<string, unknown>,
  slabKey: string,
): Record<string, unknown> {
  const key = normalizeQtySlabKey(slabKey);
  const slab = getQtySlab(meta, key);
  if (!slab) return meta;

  const slabPricing =
    slab.pricing && typeof slab.pricing === 'object' && !Array.isArray(slab.pricing)
      ? (slab.pricing as Record<string, unknown>)
      : {};
  const basePricing =
    meta.pricing && typeof meta.pricing === 'object' && !Array.isArray(meta.pricing)
      ? { ...(meta.pricing as Record<string, unknown>) }
      : {};

  const displayPrice = firstUsable(
    slabPricing.display_price,
    slab.display_cost,
    basePricing.display_price,
  );
  const displayUnitPricePerDay = firstUsable(
    slabPricing.display_unit_price_per_day,
    slab.display_unit_price_per_day,
    basePricing.display_unit_price_per_day,
    meta.display_unit_price_per_day,
  );
  const pfPrice = firstUsable(
    slabPricing.printing_and_mounting_price,
    slab.printing_and_mounting_cost,
    basePricing.printing_and_mounting_price,
  );
  const designPrice = firstUsable(
    slabPricing.design_price,
    slab.design_cost,
    basePricing.design_price,
  );
  const printingPrice = firstUsable(
    slabPricing.printing_price,
    slab.printing_cost,
    basePricing.printing_price,
  );
  const mountingPrice = firstUsable(
    slabPricing.mounting_price,
    slab.mounting_cost,
    basePricing.mounting_price,
  );
  const officialPrice = firstUsable(
    slabPricing.official_and_incidental_price,
    slab.official_and_incidental_cost,
    basePricing.official_and_incidental_price,
  );
  const totalPrice = firstUsable(
    slabPricing.total_price,
    slab.total_cost,
    basePricing.total_price,
  );

  const nextPricing: Record<string, unknown> = {
    ...basePricing,
  };
  if (displayPrice !== undefined) nextPricing.display_price = displayPrice;
  if (displayUnitPricePerDay !== undefined) {
    nextPricing.display_unit_price_per_day = displayUnitPricePerDay;
  }
  if (pfPrice !== undefined) nextPricing.printing_and_mounting_price = pfPrice;
  if (designPrice !== undefined) nextPricing.design_price = designPrice;
  if (printingPrice !== undefined) nextPricing.printing_price = printingPrice;
  if (mountingPrice !== undefined) nextPricing.mounting_price = mountingPrice;
  if (officialPrice !== undefined) {
    nextPricing.official_and_incidental_price = officialPrice;
  }
  if (totalPrice !== undefined) nextPricing.total_price = totalPrice;

  const qtyUnit = firstUsable(
    slab.qty_measurement_unit,
    slabPricing.qty_measurement_unit,
    meta.qty_measurement_unit,
  );
  if (qtyUnit !== undefined) {
    nextPricing.qty_measurement_unit = qtyUnit;
  }

  const minQty = firstUsable(slab.min_qty, slabPricing.min_qty, meta.min_qty, meta.min_quantity);
  const minDays = firstUsable(
    slab.min_days,
    slabPricing.min_duration,
    meta.min_days,
    meta.min_duration,
  );

  const next: Record<string, unknown> = {
    ...meta,
    pricing: nextPricing,
    qty_slab_applied: key,
  };

  if (minQty !== undefined) {
    next.min_qty = minQty;
    next.min_quantity = minQty;
  }
  if (minDays !== undefined) {
    next.min_days = minDays;
    next.min_duration = minDays;
    next.duration = `${minDays} days`;
  }
  if (qtyUnit !== undefined) {
    next.qty_measurement_unit = qtyUnit;
    next.unit_label = String(qtyUnit).replace(/^per\s+/i, '');
  }

  const displayCost = firstUsable(slab.display_cost, meta.display_cost);
  if (displayCost !== undefined) next.display_cost = displayCost;

  const pfCost = firstUsable(
    slab.printing_and_mounting_cost,
    meta.printing_and_mounting_cost,
  );
  if (pfCost !== undefined) next.printing_and_mounting_cost = pfCost;

  const designCost = firstUsable(slab.design_cost, meta.design_cost);
  if (designCost !== undefined) next.design_cost = designCost;

  const unitCostDay = firstUsable(
    slab.display_unit_cost_per_day,
    meta.display_unit_cost_per_day,
  );
  if (unitCostDay !== undefined) next.display_unit_cost_per_day = unitCostDay;

  const costUnit = firstUsable(
    slab.display_cost_measurement_unit,
    meta.display_cost_measurement_unit,
  );
  if (costUnit !== undefined) next.display_cost_measurement_unit = costUnit;

  return next;
}

/**
 * Default overlay: slab_1 when present, else first usable qty slab.
 * Respects meta.qty_slab_applied when already set.
 * No usable slabs → metadata unchanged (old top-level pricing).
 */
export function applyQtySlab1ToMetadata(
  meta: Record<string, unknown>,
): Record<string, unknown> {
  const keys = listQtySlabKeys(meta);
  if (!keys.length) return meta;
  const preferred =
    typeof meta.qty_slab_applied === 'string' && meta.qty_slab_applied.trim()
      ? normalizeQtySlabKey(String(meta.qty_slab_applied))
      : keys.includes('slab_1')
        ? 'slab_1'
        : keys[0];
  return applyQtySlabToMetadata(meta, preferred);
}

/** True when catalog row has 2+ selectable qty packages. */
export function hasMultipleQtySlabs(
  meta: Record<string, unknown> | null | undefined,
): boolean {
  return listQtySlabKeys(meta).length >= 2;
}
