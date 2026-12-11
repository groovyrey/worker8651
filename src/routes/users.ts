import type { Route } from '../types';
import { error, json } from '../utils/http';
import { checkRateLimit } from '../middleware/rate-limit';
import { verifyToolsUser } from '../utils/toolsAuth';

const BASE_PATH = '/api/tools/users';

function optionalText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

export const usersRoute: Route = async (request, env) => {
  const url = new URL(request.url);
  if (url.pathname !== BASE_PATH) return null;
  if (request.method !== 'POST') return null;

  if (!env.TOOLS_API_SECRET) {
    return error('User storage is not configured', 503);
  }

  const userId = await verifyToolsUser(request, env.TOOLS_API_SECRET);
  if (!userId) {
    return error('Unauthorized', 401);
  }
  if (userId.length > 320 || !userId.includes('@')) {
    return error('Invalid user id', 400);
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!(await checkRateLimit(env.DB, ip, 'users'))) {
    return error('Rate limit exceeded', 429);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return error('Request body must be valid JSON', 400);
  }
  const payload = (body ?? {}) as Record<string, unknown>;
  const name = optionalText(payload.name, 120);
  const image = optionalText(payload.image, 2048);

  await env.DB.prepare(
    `INSERT INTO users (user_id, email, name, image)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       email = excluded.email,
       name = COALESCE(excluded.name, users.name),
       image = COALESCE(excluded.image, users.image),
       last_seen_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
  )
    .bind(userId, userId, name, image)
    .run();

  return json({ ok: true });
};
