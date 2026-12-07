import type { ClientInfo } from './client';
import type { Quote } from './quote';

export interface QuoteHistoryListItem {
  id: string;
  quoteNumber: string;
  clientName: string | null;
  clientCompany: string | null;
  subtotal: number;
  gstAmount: number;
  total: number;
  createdAt: string;
  updatedAt: string;
}

export interface QuoteHistoryPayload {
  quote: Quote;
  client?: ClientInfo | null;
}

export interface QuoteHistoryDetail extends QuoteHistoryListItem {
  quoteData: QuoteHistoryPayload;
}

export interface QuoteHistoryListResponse {
  data: QuoteHistoryListItem[];
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  /** Active search term when filtering the list. */
  q?: string;
}

export interface SaveQuoteHistoryInput {
  quoteNumber: string;
  quote: Quote;
  client?: ClientInfo | null;
}

export const QUOTE_HISTORY_PAGE_SIZE = 50;
