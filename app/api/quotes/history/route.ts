import { randomUUID } from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@lib/prisma';
import { sessionFromRequest } from '@lib/httpAuth';
import {
  money,
  parseLimit,
  parsePage,
  parseSearchQuery,
  quoteHistorySearchWhere,
  summarizeRow,
  type QuoteHistoryPayload,
} from '@lib/quoteHistoryDb';

/** GET /api/quotes/history?page=1&limit=50&q= */
export async function GET(req: NextRequest) {
  const session = sessionFromRequest(req);
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const page = parsePage(req.nextUrl.searchParams.get('page'));
  const limit = parseLimit(req.nextUrl.searchParams.get('limit'));
  const q = parseSearchQuery(req.nextUrl.searchParams.get('q'));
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

    return NextResponse.json({
      data: rows.map(summarizeRow),
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
      q: q || undefined,
    });
  } catch (error) {
    console.error('quote history list error:', error);
    return NextResponse.json({ error: 'Failed to load quote history' }, { status: 500 });
  }
}

/** POST /api/quotes/history — upsert by quote_number for this user */
export async function POST(req: NextRequest) {
  const session = sessionFromRequest(req);
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const quoteNumber = String(body.quoteNumber || '').trim();
    const quote = body.quote;
    if (!quoteNumber || !quote || typeof quote !== 'object') {
      return NextResponse.json({ error: 'quoteNumber and quote required' }, { status: 400 });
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
      return NextResponse.json({ data: summarizeRow(data) });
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
    return NextResponse.json({ data: summarizeRow(data) });
  } catch (error) {
    console.error('quote history save error:', error);
    return NextResponse.json({ error: 'Failed to save quote history' }, { status: 500 });
  }
}
