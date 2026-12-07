import { Prisma } from '@prisma/client';

export const QUOTE_HISTORY_PAGE_SIZE = 50;

export type QuoteHistoryPayload = {
  quote: unknown;
  client?: unknown;
};

export type QuoteHistoryListItem = {
  id: string;
  quoteNumber: string;
  clientName: string | null;
  clientCompany: string | null;
  subtotal: number;
  gstAmount: number;
  total: number;
  createdAt: string;
  updatedAt: string;
};

export type QuoteHistoryDetail = QuoteHistoryListItem & {
  quoteData: QuoteHistoryPayload;
};

function toNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value && typeof value === 'object' && 'toNumber' in value) {
    try {
      return (value as { toNumber: () => number }).toNumber();
    } catch {
      /* fall through */
    }
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function money(value: unknown): Prisma.Decimal {
  return new Prisma.Decimal(toNumber(value).toFixed(2));
}

export function summarizeRow(row: {
  id: string;
  quote_number: string;
  client_name: string | null;
  client_company: string | null;
  subtotal: unknown;
  gst_amount: unknown;
  total: unknown;
  created_at: Date;
  updated_at: Date;
  quote_data?: unknown;
}): QuoteHistoryListItem {
  return {
    id: row.id,
    quoteNumber: row.quote_number,
    clientName: row.client_name,
    clientCompany: row.client_company,
    subtotal: toNumber(row.subtotal),
    gstAmount: toNumber(row.gst_amount),
    total: toNumber(row.total),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function detailRow(row: {
  id: string;
  quote_number: string;
  client_name: string | null;
  client_company: string | null;
  subtotal: unknown;
  gst_amount: unknown;
  total: unknown;
  created_at: Date;
  updated_at: Date;
  quote_data: unknown;
}): QuoteHistoryDetail {
  const quoteData =
    row.quote_data && typeof row.quote_data === 'object'
      ? (row.quote_data as QuoteHistoryPayload)
      : { quote: row.quote_data };
  return {
    ...summarizeRow(row),
    quoteData,
  };
}

export function parsePage(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.floor(n);
}

export function parseLimit(raw: unknown, fallback = QUOTE_HISTORY_PAGE_SIZE): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(Math.floor(n), 100);
}

/** Trim + cap search query for list endpoint. */
export function parseSearchQuery(raw: unknown): string {
  const q = String(raw ?? '').trim();
  if (!q) return '';
  return q.slice(0, 80);
}

/** Prisma where fragment for lightweight history search (no quote_data scan). */
export function quoteHistorySearchWhere(q: string): {
  OR: Array<
    | { quote_number: { contains: string } }
    | { client_name: { contains: string } }
    | { client_company: { contains: string } }
  >;
} | undefined {
  const term = parseSearchQuery(q);
  if (!term) return undefined;
  return {
    OR: [
      { quote_number: { contains: term } },
      { client_name: { contains: term } },
      { client_company: { contains: term } },
    ],
  };
}
