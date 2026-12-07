import type { ConfirmationRow } from './cloudQuoteValidation';
import { getMinQuantityFromDbService } from './cloudQuoteValidation';
import { vendorMinDays, isOneTimeLineDescription } from './durationUtils';
import { canonicalizeServiceName } from './serviceNameUtils';
import {
  DbService,
  formatServiceDisplayName,
} from './serviceResolver';
import type { Quote } from '../types/quote';
import type { ReviewDraft, ReviewDraftItem, ReviewDraftSource } from '../types/review';
import {
  formatSlabChipLabel,
  isSlabPricingService,
  listRateSlabs,
} from './slabPricingUtils';
import { listQtySlabs } from './qtySlabPricing';

function newId(): string {
  return `rev-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

/** Split catalog city blobs like "madurai, trichy, tanjore" into separate labels. */
export function splitCityLabels(raw: string): string[] {
  return String(raw || '')
    .split(/[,;/|]+/)
    .map((part) => part.trim())
    .filter((part) => {
      if (!part) return false;
      const upper = part.toUpperCase();
      return upper !== 'NA' && part !== '—';
    });
}

/** City / place labels from a catalog row (city, else area_name, else locations[]). */
export function reviewCitiesFromDb(svc: DbService): string[] {
  const meta = (svc.metadata || {}) as {
    city?: unknown;
    area_name?: unknown;
    area?: unknown;
    locations?: unknown;
  };
  const out: string[] = [];
  const push = (value: string) => {
    for (const part of splitCityLabels(value)) {
      out.push(part);
    }
  };

  const city = String(meta.city ?? '').trim();
  if (city && city.toUpperCase() !== 'NA' && city !== '—') {
    push(city);
  } else {
    const area = String(meta.area_name ?? meta.area ?? '').trim();
    if (area && area.toUpperCase() !== 'NA' && area !== '—') {
      push(area);
    }
  }

  if (Array.isArray(meta.locations)) {
    for (const loc of meta.locations) {
      const s = String(loc ?? '').trim();
      if (s) push(s);
    }
  }

  return out;
}

/** First city label from a catalog row (compat helper). */
export function reviewCityFromDb(svc: DbService): string | null {
  return reviewCitiesFromDb(svc)[0] || null;
}

function minsForService(
  services: DbService[],
  service: string,
  serviceId?: string,
  cityHint?: string,
): { minimumQuantity?: number; minimumDurationDays?: number } {
  let svc: DbService | undefined;
  if (serviceId) {
    svc = services.find((s) => s.service_id === serviceId);
  }
  if (!svc && service) {
    const key = canonicalizeServiceName(service);
    svc = services.find(
      (s) =>
        canonicalizeServiceName(formatServiceDisplayName(s)) === key
        || canonicalizeServiceName(s.service_name) === key,
    );
  }
  if (!svc && cityHint) {
    const cityKey = canonicalizeServiceName(cityHint);
    svc = services.find((s) => {
      const c = reviewCityFromDb(s);
      return c && canonicalizeServiceName(c) === cityKey
        && canonicalizeServiceName(formatServiceDisplayName(s)).includes(
          canonicalizeServiceName(service).split(/\s+/)[0] || '',
        );
    });
  }
  if (!svc) return {};
  const minQty = getMinQuantityFromDbService(svc) ?? undefined;
  // One-time printing/fixing: never show campaign days on Review.
  if (isOneTimeLineDescription(service) || isOneTimeLineDescription(svc.service_name || '')) {
    return { minimumQuantity: minQty, minimumDurationDays: undefined };
  }
  const days = vendorMinDays(svc.metadata as { min_days?: number | string });
  // Rule: min_days NA / missing / 0 → do not set minimumDurationDays (no badge).
  return {
    minimumQuantity: minQty,
    minimumDurationDays: Number.isFinite(days) && days > 0 ? days : undefined,
  };
}

/** Group confirmation rows into review cards (multi-city → one card). */
export function confirmationRowsToReviewItems(
  rows: ConfirmationRow[],
  services: DbService[] = [],
): ReviewDraftItem[] {
  const groups = new Map<string, ReviewDraftItem>();

  for (const row of rows) {
    const qty = typeof row.qty === 'number' ? row.qty : parseInt(String(row.qty), 10) || 1;
    const city = row.city && row.city !== '—' ? row.city.trim() : '';
    const cityParts = city ? splitCityLabels(city) : [];
    const durationDays = row.durationDays && row.durationDays > 0 ? row.durationDays : 0;
    const svcKey = (row.serviceId || '').trim().toLowerCase()
      || canonicalizeServiceName(row.service)
      || row.service.toLowerCase().trim();
    const groupKey = `${svcKey}|${qty}|${durationDays || 'na'}`;

    const existing = groups.get(groupKey);
    if (existing) {
      for (const part of cityParts) {
        if (!existing.cities.some((c) => canonicalizeServiceName(c) === canonicalizeServiceName(part))) {
          existing.cities.push(part);
        }
      }
      continue;
    }

    const mins = minsForService(services, row.service, row.serviceId, cityParts[0]);
    // If DB min_days is NA → durationDays 0 and no minimumDurationDays (hide badge).
    const dbMinDays =
      mins.minimumDurationDays && mins.minimumDurationDays > 0
        ? mins.minimumDurationDays
        : 0;
    const resolvedDays = dbMinDays > 0
      ? (durationDays > 0 ? durationDays : dbMinDays)
      : 0;

    const slabKeys = row.slabKeys?.length
      ? [...new Set(row.slabKeys.map((k) => String(k).trim().toLowerCase()).filter(Boolean))]
      : undefined;

    groups.set(groupKey, {
      id: newId(),
      service: row.service,
      serviceId: row.serviceId,
      cities: cityParts,
      quantity: qty,
      durationDays: resolvedDays,
      minimumQuantity: mins.minimumQuantity,
      minimumDurationDays: dbMinDays > 0 ? dbMinDays : undefined,
      slabKeys,
    });
  }

  return Array.from(groups.values());
}

export function createReviewDraft(
  rows: ConfirmationRow[],
  source: ReviewDraftSource,
  originalUserText?: string,
  services: DbService[] = [],
): ReviewDraft {
  return {
    items: confirmationRowsToReviewItems(rows, services),
    source,
    originalUserText,
  };
}

/** Expand review cards back to confirmation rows for the existing quote builder. */
export function reviewItemsToConfirmationRows(items: ReviewDraftItem[]): ConfirmationRow[] {
  const rows: ConfirmationRow[] = [];
  for (const item of items) {
    const cities = item.cities.filter((c) => c && c !== '—');
    const targets = cities.length > 0 ? cities : ['—'];
    for (const city of targets) {
      rows.push({
        service: item.service.trim(),
        serviceId: item.serviceId,
        qty: item.quantity,
        city,
        durationDays: item.durationDays > 0 ? item.durationDays : undefined,
        slabKeys: item.slabKeys?.length ? [...item.slabKeys] : undefined,
      });
    }
  }
  return rows;
}

/** Convert an already-built quote into review cards (legacy / Gemini paths). */
export function quoteToReviewDraft(
  quote: Quote,
  source: ReviewDraftSource,
  originalUserText?: string,
  services: DbService[] = [],
): ReviewDraft {
  const rows: ConfirmationRow[] = quote.items.map((item) => {
    const days = item.durationUnit === 'months' && item.duration
      ? item.duration * 30
      : (item.duration || undefined);
    return {
      service: item.serviceName || item.description || item.title || 'Service',
      serviceId: item.serviceId,
      qty: item.quantity,
      city: item.city || '—',
      durationDays: days,
    };
  });
  return createReviewDraft(rows, source, originalUserText, services);
}

export function emptyReviewItem(partial?: Partial<ReviewDraftItem>): ReviewDraftItem {
  return {
    id: newId(),
    service: '',
    cities: [],
    quantity: 1,
    /** 0 = no DB min_days / no user duration — badge hidden on Review. */
    durationDays: 0,
    ...partial,
  };
}

/** Distinct catalog service labels for autocomplete. */
export function listCatalogServiceOptions(services: DbService[]): Array<{
  label: string;
  serviceId: string;
  serviceName: string;
}> {
  const seen = new Map<string, { label: string; serviceId: string; serviceName: string }>();
  for (const svc of services) {
    const label = formatServiceDisplayName(svc);
    if (!label) continue;
    const key = canonicalizeServiceName(label);
    if (!key || seen.has(key)) continue;
    seen.set(key, {
      label,
      serviceId: svc.service_id,
      serviceName: svc.service_name,
    });
  }
  return Array.from(seen.values()).sort((a, b) =>
    a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }),
  );
}

/**
 * Sort / filter catalog services by typed query:
 * exact → prefix → contains → rest (alphabetical within tier).
 */
export function sortServicesByTypedQuery(
  options: Array<{ label: string; serviceId: string; serviceName: string }>,
  typed: string,
): Array<{ label: string; serviceId: string; serviceName: string }> {
  const q = canonicalizeServiceName(typed || '');
  if (!q) {
    return [...options].sort((a, b) =>
      a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }),
    );
  }

  const scored = options.map((opt) => {
    const label = canonicalizeServiceName(opt.label);
    const name = canonicalizeServiceName(opt.serviceName);
    let score = 99;
    if (label === q || name === q) score = 0;
    else if (label.startsWith(q) || name.startsWith(q)) score = 1;
    else if (label.includes(q) || name.includes(q)) score = 2;
    else {
      const tokens = q.split(/\s+/).filter(Boolean);
      const hit = tokens.every((t) => label.includes(t) || name.includes(t));
      score = hit ? 3 : 50;
    }
    return { opt, score };
  });

  return scored
    .filter((s) => s.score < 50)
    .sort((a, b) => {
      if (a.score !== b.score) return a.score - b.score;
      return a.opt.label.localeCompare(b.opt.label, undefined, { sensitivity: 'base' });
    })
    .map((s) => s.opt);
}

/** Rate packages for Review (Theatre slabs or RMS qty_slabs). Empty when none / single auto. */
export function listReviewRatePackages(
  services: DbService[],
  serviceId?: string,
): Array<{ key: string; label: string }> {
  if (!serviceId) return [];
  const svc = services.find((s) => s.service_id === serviceId);
  if (!svc) return [];
  if (isSlabPricingService(svc)) {
    return listRateSlabs(svc).map((slab) => ({
      key: slab.key,
      label: formatSlabChipLabel(slab),
    }));
  }
  return listQtySlabs((svc.metadata || {}) as Record<string, unknown>).map((slab) => ({
    key: slab.key,
    label: slab.label,
  }));
}

/** True when Review must ask the user to pick packages (2+ options). */
export function reviewRequiresRatePackage(
  services: DbService[],
  serviceId?: string,
): boolean {
  return listReviewRatePackages(services, serviceId).length >= 2;
}

/** Distinct city/place labels available for a service (optionally scoped by serviceId). */
export function citiesForService(
  services: DbService[],
  service: string,
  serviceId?: string,
): string[] {
  const key = canonicalizeServiceName(service);
  let familyKey = key;
  if (serviceId) {
    const selected = services.find((s) => s.service_id === serviceId);
    if (selected) {
      familyKey = canonicalizeServiceName(formatServiceDisplayName(selected));
    }
  }

  const cities = new Map<string, string>();
  for (const svc of services) {
    const label = canonicalizeServiceName(formatServiceDisplayName(svc));
    const name = canonicalizeServiceName(svc.service_name);
    if (familyKey) {
      if (label !== familyKey && name !== familyKey) continue;
    } else if (key) {
      if (label !== key && name !== key && !label.includes(key) && !name.includes(key)) {
        continue;
      }
    }

    for (const city of reviewCitiesFromDb(svc)) {
      const cKey = canonicalizeServiceName(city);
      if (cKey && !cities.has(cKey)) cities.set(cKey, city);
    }
  }

  return Array.from(cities.values()).sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: 'base' }),
  );
}

/** Refresh mins after user picks a service from autocomplete. */
export function enrichReviewItemFromCatalog(
  item: ReviewDraftItem,
  services: DbService[],
): ReviewDraftItem {
  const mins = minsForService(services, item.service, item.serviceId, item.cities[0]);
  const availableCities = citiesForService(services, item.service, item.serviceId);
  const expandedSelected = item.cities.flatMap((c) => splitCityLabels(c));
  let cities = expandedSelected.filter((c) =>
    availableCities.some((a) => canonicalizeServiceName(a) === canonicalizeServiceName(c)),
  );
  if (cities.length === 0 && availableCities.length === 1) {
    cities = [availableCities[0]];
  }
  const dbMin =
    mins.minimumDurationDays && mins.minimumDurationDays > 0
      ? mins.minimumDurationDays
      : 0;
  // NA min_days → clear any leaked duration so the list never shows a days badge.
  const durationDays = dbMin > 0
    ? (item.durationDays > 0 ? Math.max(item.durationDays, dbMin) : dbMin)
    : 0;
  const quantity = item.quantity > 0
    ? item.quantity
    : (mins.minimumQuantity ?? 1);

  return {
    ...item,
    cities,
    quantity,
    durationDays,
    minimumQuantity: mins.minimumQuantity,
    minimumDurationDays: dbMin > 0 ? dbMin : undefined,
  };
}

export function validateReviewDraft(
  items: ReviewDraftItem[],
  services: DbService[] = [],
): string | null {
  if (!items.length) return 'Add at least one service.';
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const n = i + 1;
    if (!item.service.trim()) return `Service ${n}: enter a service name.`;
    if (!item.cities.length) return `Service ${n}: select at least one city.`;
    if (
      services.length
      && reviewRequiresRatePackage(services, item.serviceId)
      && !(item.slabKeys && item.slabKeys.length > 0)
    ) {
      return `Service ${n}: select at least one rate package.`;
    }
    if (!item.quantity || item.quantity < 1) return `Service ${n}: quantity must be at least 1.`;
    if (item.minimumQuantity && item.quantity < item.minimumQuantity) {
      return `Service ${n}: quantity must be at least ${item.minimumQuantity}.`;
    }
    // Duration optional when catalog has no min_days (NA / missing).
    if (item.minimumDurationDays && item.minimumDurationDays > 0) {
      if (!item.durationDays || item.durationDays < item.minimumDurationDays) {
        return `Service ${n}: duration must be at least ${item.minimumDurationDays} days.`;
      }
    } else if (item.durationDays > 0 && item.durationDays < 1) {
      return `Service ${n}: duration must be at least 1 day.`;
    }
  }
  return null;
}
