import type { Route } from '../types';
import { error, json } from '../utils/http';
import { checkRateLimit } from '../middleware/rate-limit';
import { firstRow } from '../db';

const CLAIM_PATH = '/api/tools/pdf/queue/claim';
const QUEUE_PREFIX = '/api/tools/pdf/queue/';
const QUEUED_STALE_SECONDS = 15;
const ACTIVE_LEASE_SECONDS = 300;

export interface VisionBatchTicket {
  id: number;
  ticket_id: string;
  client_id: string;
  document_id: string;
  batch_index: number;
  page_count: number;
  first_page: number;
  status: string;
  lease_expires_at: number | null;
  last_seen_at: number;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export async function expireStaleBatchTickets(db: D1Database): Promise<void> {
  const now = nowSeconds();
  await db
    .prepare(
      `UPDATE vision_batch_tickets
       SET status = 'failed', lease_expires_at = NULL, updated_at = ?
       WHERE (status = 'queued' AND last_seen_at < ?)
          OR (status = 'active' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?)`,
    )
    .bind(now, now - QUEUED_STALE_SECONDS, now)
    .run();
}

export async function loadBatchTicket(
  db: D1Database,
  ticketId: string
): Promise<VisionBatchTicket | null> {
  return firstRow<VisionBatchTicket>(
    db,
    'SELECT id, ticket_id, client_id, document_id, batch_index, page_count, first_page, status, lease_expires_at, last_seen_at FROM vision_batch_tickets WHERE ticket_id = ?',
    ticketId
  );
}

export async function batchPosition(
  db: D1Database,
  ticket: VisionBatchTicket
): Promise<number> {
  const now = nowSeconds();
  const row = await firstRow<{ c: number }>(
    db,
    `SELECT COUNT(*) AS c FROM vision_batch_tickets
     WHERE id < ?
       AND ((status = 'queued' AND last_seen_at > ?)
         OR (status = 'active' AND lease_expires_at IS NOT NULL AND lease_expires_at > ?))`,
    ticket.id,
    now - QUEUED_STALE_SECONDS,
    now
  );
  return row?.c ?? 0;
}

export async function markBatchActive(
  db: D1Database,
  ticketId: string
): Promise<void> {
  const now = nowSeconds();
  await db
    .prepare(
      `UPDATE vision_batch_tickets
       SET status = 'active', lease_expires_at = ?, last_seen_at = ?, updated_at = ?
       WHERE ticket_id = ?`,
    )
    .bind(now + ACTIVE_LEASE_SECONDS, now, now, ticketId)
    .run();
}

export async function finishBatchTicket(
  db: D1Database,
  ticketId: string,
  status: 'done' | 'failed'
): Promise<void> {
  const now = nowSeconds();
  await db
    .prepare(
      `UPDATE vision_batch_tickets
       SET status = ?, lease_expires_at = NULL, updated_at = ?
       WHERE ticket_id = ? AND status IN ('queued', 'active')`,
    )
    .bind(status, now, ticketId)
    .run();
}

async function touchTicket(db: D1Database, ticketId: string): Promise<void> {
  const now = nowSeconds();
  await db
    .prepare(
      'UPDATE vision_batch_tickets SET last_seen_at = ?, updated_at = ? WHERE ticket_id = ? AND status = ?',
    )
    .bind(now, now, ticketId, 'queued')
    .run();
}

function sanitizeDocumentId(value: unknown): string {
  if (typeof value !== 'string') return 'undocumented';
  return value.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'undocumented';
}

function sanitizeClientId(value: unknown): string {
  if (typeof value !== 'string') return 'anonymous';
  return value.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'anonymous';
}

function positiveInt(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : fallback;
}

export const pdfQueueRoute: Route = async (request, env) => {
  const url = new URL(request.url);
  const pathname = url.pathname;
  const isClaim = pathname === CLAIM_PATH && request.method === 'POST';
  const isList = pathname === '/api/tools/pdf/queue' && request.method === 'GET';
  const queueRest = pathname.startsWith(QUEUE_PREFIX)
    ? pathname.slice(QUEUE_PREFIX.length)
    : null;
  const isPoll =
    queueRest !== null && !queueRest.includes('/') && request.method === 'GET';
  const isRelease =
    queueRest !== null &&
    queueRest.endsWith('/release') &&
    request.method === 'POST';

  if (!isClaim && !isList && !isPoll && !isRelease) return null;

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';

  if (isClaim) {
    if (!(await checkRateLimit(env.DB, ip, 'pdf-queue:POST'))) {
      return error('Rate limit exceeded', 429);
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return error('Request body must be valid JSON', 400);
    }

    const payload = (body ?? {}) as Record<string, unknown>;
    const documentId = sanitizeDocumentId(payload.documentId);
    const batchIndex =
      typeof payload.batchIndex === 'number' &&
      Number.isInteger(payload.batchIndex) &&
      payload.batchIndex >= 0
        ? payload.batchIndex
        : 0;
    const pageCount = positiveInt(payload.pageCount, 0);
    const firstPage = positiveInt(payload.firstPage, 1);

    await expireStaleBatchTickets(env.DB);
    const ticketId = crypto.randomUUID();
    const now = nowSeconds();
    await env.DB.prepare(
      'INSERT INTO vision_batch_tickets (ticket_id, client_id, document_id, batch_index, page_count, first_page, status, last_seen_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
      .bind(
        ticketId,
        sanitizeClientId(payload.clientId),
        documentId,
        batchIndex,
        pageCount,
        firstPage,
        'queued',
        now,
        now,
        now
      )
      .run();

    const ticket = await loadBatchTicket(env.DB, ticketId);
    const position = ticket ? await batchPosition(env.DB, ticket) : 0;
    return json({ ticketId, status: 'queued', position });
  }

  if (isList) {
    if (!(await checkRateLimit(env.DB, ip, 'pdf-queue:GET'))) {
      return error('Rate limit exceeded', 429);
    }

    await expireStaleBatchTickets(env.DB);
    const now = nowSeconds();
    const rows = await env.DB.prepare(
      `SELECT ticket_id, client_id, document_id, batch_index, page_count, first_page, status, created_at
       FROM vision_batch_tickets
       WHERE status = 'active' OR (status = 'queued' AND last_seen_at > ?)
       ORDER BY id ASC LIMIT 50`,
    )
      .bind(now - QUEUED_STALE_SECONDS)
      .all<{
        ticket_id: string;
        client_id: string;
        document_id: string;
        batch_index: number;
        page_count: number;
        first_page: number;
        status: string;
        created_at: number;
      }>();

    const tickets = (rows.results ?? []).map((row, index) => ({
      ticketId: row.ticket_id,
      clientId: row.client_id || 'anonymous',
      documentId: row.document_id,
      batchIndex: row.batch_index,
      pageCount: row.page_count,
      firstPage: row.first_page,
      pageNumber: row.first_page,
      status:
        row.status === 'active' ? 'processing' : index === 0 ? 'ready' : 'queued',
      position: index,
      waitedSeconds: Math.max(0, now - row.created_at),
    }));

    return json({ tickets });
  }

  if (isPoll) {
    if (!(await checkRateLimit(env.DB, ip, 'pdf-queue:GET'))) {
      return error('Rate limit exceeded', 429);
    }

    const ticketId = decodeURIComponent(queueRest);
    await expireStaleBatchTickets(env.DB);
    const ticket = await loadBatchTicket(env.DB, ticketId);
    if (!ticket) return error('Queue ticket not found', 404);

    if (ticket.status === 'queued') {
      await touchTicket(env.DB, ticketId);
      const position = await batchPosition(env.DB, ticket);
      return json({
        ticketId,
        status: position === 0 ? 'ready' : 'queued',
        position,
      });
    }

    if (ticket.status === 'active') {
      return json({ ticketId, status: 'processing', position: 0 });
    }

    return json({ ticketId, status: ticket.status, position: 0 });
  }

  // Release
  if (!(await checkRateLimit(env.DB, ip, 'pdf-queue:POST'))) {
    return error('Rate limit exceeded', 429);
  }

  if (queueRest === null) return null;
  const ticketId = decodeURIComponent(queueRest.slice(0, -'/release'.length));
  const ticket = await loadBatchTicket(env.DB, ticketId);
  if (!ticket) return error('Queue ticket not found', 404);

  if (ticket.status === 'done' || ticket.status === 'failed') {
    return json({ ticketId, status: ticket.status });
  }

  await finishBatchTicket(env.DB, ticketId, 'done');
  return json({ ticketId, status: 'done' });
};
