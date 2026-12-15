import type { Route } from '../types';
import { error, json } from '../utils/http';
import { checkRateLimit } from '../middleware/rate-limit';
import { verifyToolsUser } from '../utils/toolsAuth';

const BASE_PATH = '/api/tools/saved';
const MAX_PAGES = 50;
const MAX_PAGE_TEXT = 30_000;
const MAX_NAME = 120;
const MAX_DESCRIPTION = 500;
const MAX_LIST = 50;
const ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

interface SavedRow {
  id: string;
  user_id: string;
  display_name: string;
  original_name: string;
  description: string | null;
  visibility: string;
  pages: number;
  tokens: number;
  created_at: string;
  owner_name?: string | null;
}

function boundedText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function pageTexts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const texts = value
    .slice(0, MAX_PAGES)
    .map((entry) => (typeof entry === 'string' ? entry.slice(0, MAX_PAGE_TEXT) : ''));
  return texts.some((text) => text.trim().length > 0) ? texts : [];
}

function toSummary(row: SavedRow, viewerId: string) {
  return {
    id: row.id,
    displayName: row.display_name,
    originalName: row.original_name,
    description: row.description ?? '',
    visibility: row.visibility === 'public' ? 'public' : 'private',
    pages: row.pages,
    tokens: row.tokens,
    createdAt: Date.parse(row.created_at) || 0,
    mine: row.user_id === viewerId,
    ownerName: row.owner_name ?? null,
  };
}

const SUMMARY_COLUMNS = `d.id, d.user_id, d.display_name, d.original_name, d.description, d.visibility, d.pages, d.tokens, d.created_at, u.name AS owner_name`;
const SUMMARY_JOIN = `FROM saved_documents d LEFT JOIN users u ON u.user_id = d.user_id`;

export const savedDocumentsRoute: Route = async (request, env) => {
  const url = new URL(request.url);
  if (url.pathname !== BASE_PATH && !url.pathname.startsWith(`${BASE_PATH}/`)) {
    return null;
  }

  const isCollection = url.pathname === BASE_PATH;
  const id = isCollection ? '' : url.pathname.slice(BASE_PATH.length + 1);
  if (!isCollection && !ID_PATTERN.test(id)) return error('Not found', 404);

  const method = request.method;
  if (isCollection && method !== 'GET' && method !== 'POST') return null;
  if (!isCollection && method !== 'GET' && method !== 'DELETE' && method !== 'PATCH') return null;

  if (!env.TOOLS_API_SECRET) {
    return error('Saved files are not configured', 503);
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!(await checkRateLimit(env.DB, ip, `saved:${method}`))) {
    return error('Rate limit exceeded', 429);
  }

  const userId = await verifyToolsUser(request, env.TOOLS_API_SECRET);
  if (!userId) {
    // Public files can be read without an account, which also lets signed-out
    // visitors retake them.
    if (!isCollection && method === 'GET') {
      const row = await env.DB.prepare(
        `SELECT ${SUMMARY_COLUMNS} ${SUMMARY_JOIN} WHERE d.id = ?`
      )
        .bind(id)
        .first<SavedRow>();
      if (row && row.visibility === 'public') {
        return json({
          document: toSummary(row, ''),
          texts: await savedPageTexts(env.DB, id),
        });
      }
    }
    return error('Unauthorized', 401);
  }

  if (isCollection && method === 'GET') {
    const rows = await env.DB.prepare(
      `SELECT ${SUMMARY_COLUMNS} ${SUMMARY_JOIN}
       WHERE d.user_id = ? OR d.visibility = 'public'
       ORDER BY d.created_at DESC, d.id DESC LIMIT ?`
    )
      .bind(userId, MAX_LIST)
      .all<SavedRow>();
    return json({
      documents: (rows.results ?? []).map((row) => toSummary(row, userId)),
    });
  }

  if (isCollection && method === 'POST') {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return error('Request body must be valid JSON', 400);
    }
    const payload = (body ?? {}) as Record<string, unknown>;
    const displayName = boundedText(payload.displayName, MAX_NAME);
    if (!displayName) return error(`Field 'displayName' is required`, 400);
    const originalName =
      boundedText(payload.originalName, MAX_NAME) || displayName;
    const description = boundedText(payload.description, MAX_DESCRIPTION);
    const visibility = payload.visibility === 'public' ? 'public' : 'private';
    const texts = pageTexts(payload.texts);
    if (texts.length === 0) {
      return error(`Field 'texts' must contain at least one page`, 400);
    }
    const tokens = Math.ceil(texts.reduce((sum, text) => sum + text.length, 0) / 4);
    const documentId = crypto.randomUUID();

    const statements = [
      env.DB.prepare(
        `INSERT INTO saved_documents (id, user_id, display_name, original_name, description, visibility, pages, tokens)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(documentId, userId, displayName, originalName, description || null, visibility, texts.length, tokens),
      ...texts.map((text, index) =>
        env.DB.prepare(
          'INSERT INTO saved_document_pages (document_id, page_number, text) VALUES (?, ?, ?)'
        ).bind(documentId, index + 1, text)
      ),
    ];
    await env.DB.batch(statements);
    return json({ id: documentId });
  }

  const row = await env.DB.prepare(
    `SELECT ${SUMMARY_COLUMNS} ${SUMMARY_JOIN} WHERE d.id = ?`
  )
    .bind(id)
    .first<SavedRow>();

  if (!row) {
    return error('Not found', 404);
  }
  if (row.user_id !== userId && row.visibility !== 'public') {
    return error('This file is private', 403);
  }

  if (method === 'DELETE') {
    if (row.user_id !== userId) return error('Not found', 404);
    await env.DB.batch([
      env.DB.prepare('DELETE FROM saved_document_pages WHERE document_id = ?').bind(id),
      env.DB.prepare('DELETE FROM saved_documents WHERE id = ? AND user_id = ?').bind(id, userId),
    ]);
    return json({ ok: true });
  }

  if (method === 'PATCH') {
    if (row.user_id !== userId) return error('Not found', 404);
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return error('Request body must be valid JSON', 400);
    }
    const payload = (body ?? {}) as Record<string, unknown>;
    const updates: string[] = [];
    const values: unknown[] = [];

    if (payload.displayName !== undefined) {
      const displayName = boundedText(payload.displayName, MAX_NAME);
      if (!displayName) return error(`Field 'displayName' cannot be empty`, 400);
      updates.push('display_name = ?');
      values.push(displayName);
    }
    if (payload.description !== undefined) {
      updates.push('description = ?');
      values.push(boundedText(payload.description, MAX_DESCRIPTION) || null);
    }
    if (payload.visibility !== undefined) {
      updates.push('visibility = ?');
      values.push(payload.visibility === 'public' ? 'public' : 'private');
    }
    if (updates.length === 0) return error('No fields to update', 400);

    await env.DB.prepare(
      `UPDATE saved_documents SET ${updates.join(', ')} WHERE id = ? AND user_id = ?`
    )
      .bind(...values, id, userId)
      .run();
    return json({ ok: true });
  }

  const pages = await env.DB.prepare(
    'SELECT page_number, text FROM saved_document_pages WHERE document_id = ? ORDER BY page_number'
  )
    .bind(id)
    .all<{ page_number: number; text: string }>();

  return json({
    document: toSummary(row, userId),
    texts: (pages.results ?? []).map((page) => page.text),
  });
};

async function savedPageTexts(db: D1Database, id: string): Promise<string[]> {
  const pages = await db
    .prepare(
      'SELECT page_number, text FROM saved_document_pages WHERE document_id = ? ORDER BY page_number'
    )
    .bind(id)
    .all<{ page_number: number; text: string }>();
  return (pages.results ?? []).map((page) => page.text);
}
