import { apiFetch } from './apiClient';
import type {
  QuoteHistoryDetail,
  QuoteHistoryListItem,
  QuoteHistoryListResponse,
  SaveQuoteHistoryInput,
} from '../types/quoteHistory';
import { QUOTE_HISTORY_PAGE_SIZE } from '../types/quoteHistory';

export async function listQuoteHistory(
  page = 1,
  limit = QUOTE_HISTORY_PAGE_SIZE,
  q = '',
): Promise<QuoteHistoryListResponse | null> {
  const params = new URLSearchParams({
    page: String(page),
    limit: String(limit),
  });
  const term = q.trim();
  if (term) params.set('q', term);
  const { data, error } = await apiFetch<QuoteHistoryListResponse>(
    `/api/quotes/history?${params.toString()}`,
  );
  if (error) {
    console.error('❌ QuoteHistory list failed:', error);
    return null;
  }
  return data;
}

export async function getQuoteHistory(id: string): Promise<QuoteHistoryDetail | null> {
  const { data, error } = await apiFetch<{ data?: QuoteHistoryDetail }>(
    `/api/quotes/history/${encodeURIComponent(id)}`,
  );
  if (error) {
    console.error('❌ QuoteHistory get failed:', error);
    return null;
  }
  return data?.data ?? null;
}

/** Fire-and-forget friendly save — response is a light summary (no full quote_data echo). */
export async function saveQuoteHistory(
  input: SaveQuoteHistoryInput,
): Promise<QuoteHistoryListItem | null> {
  const quoteNumber = (input.quoteNumber || input.quote?.quoteNumber || '').trim();
  if (!quoteNumber || !input.quote) return null;

  const { data, error } = await apiFetch<{ data?: QuoteHistoryListItem }>('/api/quotes/history', {
    method: 'POST',
    body: JSON.stringify({
      quoteNumber,
      quote: input.quote,
      client: input.client ?? null,
    }),
  });
  if (error) {
    console.error('❌ QuoteHistory save failed:', error);
    return null;
  }
  return data?.data ?? null;
}

export async function deleteQuoteHistory(id: string): Promise<boolean> {
  const { error } = await apiFetch<{ success?: boolean }>(
    `/api/quotes/history/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
  if (error) {
    console.error('❌ QuoteHistory delete failed:', error);
    return false;
  }
  return true;
}
