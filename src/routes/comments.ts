import type { Env, Route } from '../types';
import { json, error, clamp, getLimit } from '../utils/http';
import { rows, firstRow } from '../db';
import { adminOk } from '../utils/admin';
import { checkRateLimit } from '../middleware/rate-limit';

const TABLE = 'groovyrey_comments';

export const commentsRoute: Route = async (request, env) => {
  const url = new URL(request.url);
  if (url.pathname !== '/api/groovyrey/comments') return null;
  return handleComments(request, env, request.method);
};

async function handleComments(request: Request, env: Env, method: string): Promise<Response | null> {
  const db = env.DB;
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';

  if (method === 'GET') {
    if (!(await checkRateLimit(db, ip, 'default:GET'))) {
      return error('Rate limit exceeded', 429);
    }
    const url = new URL(request.url);
    const list = await rows(
      db,
      `SELECT id, name, text, created_at FROM ${TABLE} ORDER BY created_at DESC, id DESC LIMIT ?`,
      getLimit(url),
    );
    return json({ count: list.length, comments: list });
  }

  if (method === 'POST') {
    return postComment(request, db, ip);
  }

  if (method === 'DELETE') {
    return deleteComment(request, env);
  }

  return null;
}

async function deleteComment(request: Request, env: Env): Promise<Response> {
  if (!adminOk(env, request.headers.get('X-Admin-Key'))) {
    return error('Unauthorized', 401);
  }

  const url = new URL(request.url);
  const rawId = url.searchParams.get('id');
  const db = env.DB;

  if (rawId === 'all') {
    await rows(db, `DELETE FROM ${TABLE} RETURNING id`);
    return json({ deleted: 'all' });
  }

  if (rawId !== null && /^\d+$/.test(rawId)) {
    const nid = parseInt(rawId, 10);
    const deleted = await rows(db, `DELETE FROM ${TABLE} WHERE id = ? RETURNING id`, nid);
    return json({ deleted: deleted.length });
  }

  return error(`Specify ?id=<row id> or ?id=all to delete all ${TABLE}`, 400);
}

async function postComment(request: Request, db: D1Database, ip: string): Promise<Response> {
  if (!(await checkRateLimit(db, ip, 'comments:POST'))) {
    return error('Rate limit exceeded', 429);
  }

  const contentType = request.headers.get('Content-Type') || '';
  const isJson = contentType.includes('application/json');
  if (!isJson) {
    return error('Content-Type must be application/json', 415);
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return error('Request body must be valid JSON', 400);
  }

  if (body?.honeypot) return json({ ok: true });
  const name = clamp(body?.name, 40) || 'Anonymous';
  const text = clamp(body?.text, 500);
  if (!text) return error("Field 'text' is required (max 500 chars)", 400);

  const existing = await firstRow<{ id: number }>(
    db,
    `SELECT id FROM ${TABLE} WHERE ip = ? LIMIT 1`,
    ip,
  );
  if (existing) {
    return error('You already commented', 409);
  }

  const country = (request as unknown as { cf?: { country?: string } }).cf?.country || null;

  const created = await firstRow(
    db,
    `INSERT INTO ${TABLE} (name, text, ip, country) VALUES (?, ?, ?, ?) RETURNING id, name, text, created_at`,
    name,
    text,
    ip,
    country,
  );

  if (!created) {
    return error('Insert failed', 500);
  }
  return json({ created }, 201);
}
