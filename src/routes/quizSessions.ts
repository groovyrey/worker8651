import type { Route } from '../types';
import { error, json } from '../utils/http';
import { checkRateLimit } from '../middleware/rate-limit';
import { verifyToolsUser } from '../utils/toolsAuth';

const BASE_PATH = '/api/tools/quiz/sessions';
const MAX_HISTORY = 20;
const MAX_QUESTIONS = 100;
const MAX_TYPES = 10;

function count(value: unknown, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return 0;
  return Math.min(value, max);
}

function typeList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    .map((entry) => entry.trim().slice(0, 40))
    .slice(0, MAX_TYPES);
}

function byType(value: unknown): Record<string, { correct: number; total: number }> {
  const result: Record<string, { correct: number; total: number }> = {};
  if (typeof value !== 'object' || value === null) return result;

  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry !== 'object' || entry === null) continue;
    const item = entry as Record<string, unknown>;
    const correct = count(item.correct, 1000);
    const total = count(item.total, 1000);
    if (total > 0) result[key.slice(0, 40)] = { correct: Math.min(correct, total), total };
  }
  return result;
}

interface SessionRow {
  session_id: string;
  pages: number;
  questions: number;
  types: string;
  score: number | null;
  by_type: string | null;
  by_skill: string | null;
  created_at: string;
}

export const quizSessionsRoute: Route = async (request, env) => {
  const url = new URL(request.url);
  if (url.pathname !== BASE_PATH) return null;
  if (request.method !== 'GET' && request.method !== 'POST') return null;

  if (!env.TOOLS_API_SECRET) {
    return error('Stats storage is not configured', 503);
  }

  const userId = await verifyToolsUser(request, env.TOOLS_API_SECRET);
  if (!userId) {
    return error('Unauthorized', 401);
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!(await checkRateLimit(env.DB, ip, `stats:${request.method}`))) {
    return error('Rate limit exceeded', 429);
  }

  if (request.method === 'GET') {
    const rows = await env.DB.prepare(
      `SELECT session_id, pages, questions, types, score, by_type, by_skill, created_at
       FROM quiz_sessions WHERE user_id = ?
       ORDER BY id DESC LIMIT ?`
    )
      .bind(userId, MAX_HISTORY)
      .all<SessionRow>();

    const sessions = (rows.results ?? []).map((row) => ({
      id: row.session_id,
      createdAt: Date.parse(row.created_at) || Date.now(),
      pages: row.pages,
      questions: row.questions,
      types: safeParse<string[]>(row.types, []),
      score: row.score ?? undefined,
      byType: row.by_type
        ? safeParse<Record<string, { correct: number; total: number }>>(row.by_type, {})
        : undefined,
      bySkill: row.by_skill
        ? safeParse<Record<string, { correct: number; total: number }>>(row.by_skill, {})
        : undefined,
    }));
    return json({ sessions });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return error('Request body must be valid JSON', 400);
  }
  const payload = (body ?? {}) as Record<string, unknown>;
  const action = payload.action;

  if (action === 'create') {
    const sessionId = crypto.randomUUID();
    const pages = count(payload.pages, 10_000);
    const questions = count(payload.questions, MAX_QUESTIONS);
    if (questions < 1) return error(`Field 'questions' must be at least 1`, 400);
    const types = typeList(payload.types);

    await env.DB.prepare(
      `INSERT INTO quiz_sessions (session_id, user_id, pages, questions, types)
       VALUES (?, ?, ?, ?, ?)`
    )
      .bind(sessionId, userId, pages, questions, JSON.stringify(types))
      .run();

    await env.DB.prepare(
      `DELETE FROM quiz_sessions WHERE user_id = ? AND id NOT IN (
         SELECT id FROM quiz_sessions WHERE user_id = ? ORDER BY id DESC LIMIT ?
       )`
    )
      .bind(userId, userId, MAX_HISTORY)
      .run();

    return json({ id: sessionId });
  }

  if (action === 'complete') {
    const sessionId = typeof payload.id === 'string' ? payload.id : '';
    if (!sessionId) return error(`Field 'id' is required`, 400);
    const score = count(payload.score, MAX_QUESTIONS);
    const breakdown = byType(payload.byType);
    const skillBreakdown = byType(payload.bySkill);

    const result = await env.DB.prepare(
      `UPDATE quiz_sessions
       SET score = ?, by_type = ?, by_skill = ?, completed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE session_id = ? AND user_id = ?`
    )
      .bind(score, JSON.stringify(breakdown), JSON.stringify(skillBreakdown), sessionId, userId)
      .run();

    if ((result.meta?.changes ?? 0) === 0) {
      return error('Quiz session not found', 404);
    }
    return json({ ok: true });
  }

  return error(`Field 'action' must be create or complete`, 400);
};

function safeParse<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}
