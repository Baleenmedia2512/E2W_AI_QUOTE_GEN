import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@lib/prisma';
import { sessionFromRequest } from '@lib/httpAuth';
import { detailRow } from '@lib/quoteHistoryDb';

type RouteCtx = { params: Promise<{ id: string }> };

/** GET /api/quotes/history/:id */
export async function GET(req: NextRequest, ctx: RouteCtx) {
  const session = sessionFromRequest(req);
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { id } = await ctx.params;
  try {
    // Full row only when opening Preview — list endpoint never returns quote_data
    const row = await prisma.quote_history.findFirst({
      where: { id, user_id: session.sub, deleted_at: null },
    });
    if (!row) {
      return NextResponse.json({ error: 'Quote not found' }, { status: 404 });
    }
    return NextResponse.json({ data: detailRow(row) });
  } catch (error) {
    console.error('quote history get error:', error);
    return NextResponse.json({ error: 'Failed to load quote' }, { status: 500 });
  }
}

/** DELETE /api/quotes/history/:id — soft delete */
export async function DELETE(req: NextRequest, ctx: RouteCtx) {
  const session = sessionFromRequest(req);
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { id } = await ctx.params;
  try {
    const existing = await prisma.quote_history.findFirst({
      where: { id, user_id: session.sub, deleted_at: null },
      select: { id: true },
    });
    if (!existing) {
      return NextResponse.json({ error: 'Quote not found' }, { status: 404 });
    }

    await prisma.quote_history.update({
      where: { id: existing.id },
      data: { deleted_at: new Date(), updated_at: new Date() },
    });
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('quote history delete error:', error);
    return NextResponse.json({ error: 'Failed to delete quote' }, { status: 500 });
  }
}
