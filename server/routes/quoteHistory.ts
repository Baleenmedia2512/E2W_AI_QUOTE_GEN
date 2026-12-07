import { Router } from 'express';
import { randomUUID } from 'crypto';
import { prisma } from '../lib/prisma';
import { readBearer, verifySessionToken } from '../lib/session';
import {
  detailRow,
  money,
  parseLimit,
  parsePage,
  parseSearchQuery,
  quoteHistorySearchWhere,
  summarizeRow,
  type QuoteHistoryPayload,
} from '../../lib/quoteHistoryDb';

const router = Router();

function requireSession(req: { headers: { authorization?: string } }) {
  return verifySessionToken(readBearer(req));
}

/** GET /api/quotes/history?page=1&limit=50&q= */
router.get('/', async (req, res) => {
  const session = requireSession(req);
  if (!session) return res.status(401).json({ error: 'Unauthorized' });

  const page = parsePage(req.query.page);
  const limit = parseLimit(req.query.limit);
  const q = parseSearchQuery(req.query.q);
  const skip = (page - 1) * limit;
  const search = quoteHistorySearchWhere(q);

  try {
    const where = {
      user_id: session.sub,
      deleted_at: null,
      ...(search || {}),
    };
    const [total, rows] = await Promise.all([
      prisma.quote_history.count({ where }),
      prisma.quote_history.findMany({
        where,
        orderBy: { created_at: 'desc' },
        skip,
        take: limit,
        select: {
          id: true,
          quote_number: true,
          client_name: true,
          client_company: true,
          subtotal: true,
          gst_amount: true,
          total: true,
          created_at: true,
          updated_at: true,
        },
      }),
    ]);

    return res.json({
      data: rows.map(summarizeRow),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      q: q || undefined,
    });
  } catch (error) {
    console.error('quote history list error:', error);
    return res.status(500).json({ error: 'Failed to load quote history' });
  }
});

/** GET /api/quotes/history/:id */
router.get('/:id', async (req, res) => {
  const session = requireSession(req);
  if (!session) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const row = await prisma.quote_history.findFirst({
      where: { id: req.params.id, user_id: session.sub, deleted_at: null },
    });
    if (!row) return res.status(404).json({ error: 'Quote not found' });
    return res.json({ data: detailRow(row) });
  } catch (error) {
    console.error('quote history get error:', error);
    return res.status(500).json({ error: 'Failed to load quote' });
  }
});

/** POST /api/quotes/history — upsert by quote_number for this user */
router.post('/', async (req, res) => {
  const session = requireSession(req);
  if (!session) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const body = req.body || {};
    const quoteNumber = String(body.quoteNumber || '').trim();
    const quote = body.quote;
    if (!quoteNumber || !quote || typeof quote !== 'object') {
      return res.status(400).json({ error: 'quoteNumber and quote required' });
    }

    const client = body.client && typeof body.client === 'object' ? body.client : null;
    const clientName =
      (client && typeof (client as { name?: unknown }).name === 'string'
        ? String((client as { name: string }).name).trim()
        : '') || null;
    const clientCompany =
      (client && typeof (client as { company?: unknown }).company === 'string'
        ? String((client as { company: string }).company).trim()
        : '') || null;

    const q = quote as Record<string, unknown>;
    const subtotal = money(q.subtotal);
    const gstAmount = money(q.gstAmount);
    const total = money(q.total);
    const payload: QuoteHistoryPayload = { quote, client: client ?? undefined };
    const now = new Date();

    const listSelect = {
      id: true,
      quote_number: true,
      client_name: true,
      client_company: true,
      subtotal: true,
      gst_amount: true,
      total: true,
      created_at: true,
      updated_at: true,
    } as const;

    const existing = await prisma.quote_history.findFirst({
      where: {
        user_id: session.sub,
        quote_number: quoteNumber,
        deleted_at: null,
      },
      select: { id: true },
    });

    if (existing) {
      const data = await prisma.quote_history.update({
        where: { id: existing.id },
        data: {
          client_name: clientName,
          client_company: clientCompany,
          subtotal,
          gst_amount: gstAmount,
          total,
          quote_data: payload as object,
          updated_at: now,
        },
        select: listSelect,
      });
      // Light response — do not echo full quote_data (faster download path)
      return res.json({ data: summarizeRow(data) });
    }

    const data = await prisma.quote_history.create({
      data: {
        id: randomUUID(),
        user_id: session.sub,
        quote_number: quoteNumber,
        client_name: clientName,
        client_company: clientCompany,
        subtotal,
        gst_amount: gstAmount,
        total,
        quote_data: payload as object,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      },
      select: listSelect,
    });
    return res.json({ data: summarizeRow(data) });
  } catch (error) {
    console.error('quote history save error:', error);
    return res.status(500).json({ error: 'Failed to save quote history' });
  }
});

/** DELETE /api/quotes/history/:id — soft delete */
router.delete('/:id', async (req, res) => {
  const session = requireSession(req);
  if (!session) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const existing = await prisma.quote_history.findFirst({
      where: { id: req.params.id, user_id: session.sub, deleted_at: null },
      select: { id: true },
    });
    if (!existing) return res.status(404).json({ error: 'Quote not found' });

    await prisma.quote_history.update({
      where: { id: existing.id },
      data: { deleted_at: new Date(), updated_at: new Date() },
    });
    return res.json({ success: true });
  } catch (error) {
    console.error('quote history delete error:', error);
    return res.status(500).json({ error: 'Failed to delete quote' });
  }
});

export default router;
