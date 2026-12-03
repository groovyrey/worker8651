import type { Env, Route } from '../types';
import { json, error, clamp, getLimit } from '../utils/http';
import { rows, firstRow } from '../db';
import { adminOk } from '../utils/admin';
import { checkRateLimit } from '../middleware/rate-limit';

const TABLE = 'community_posts';
const REACTION_TABLE = 'community_post_reactions';
const COMMENT_TABLE = 'community_comments';
const COMMENT_REACTION_TABLE = 'community_comment_reactions';
const TEXT_LIMIT = 1000;
const COMMENT_TEXT_LIMIT = 500;
const COMMENT_LIST_LIMIT = 500;
const AUTHOR_ID_LIMIT = 100;
const AUTHOR_NAME_LIMIT = 60;
const PHOTO_URL_LIMIT = 500;

type CommunityReactionType = 'like' | 'heart' | 'laugh' | 'wow' | 'sad' | 'angry';
const REACTION_TYPES: CommunityReactionType[] = ['like', 'heart', 'laugh', 'wow', 'sad', 'angry'];
type ReactionMap = Partial<Record<CommunityReactionType, string[]>>;

interface CommunityPost {
  id: number;
  authorId: string;
  authorName: string;
  authorPhotoUrl: string | null;
  text: string;
  createdAt: string;
  commentCount: number;
  reactions: ReactionMap;
}

interface ReactionRow {
  targetId: number;
  userId: string;
  reaction: string;
}

interface CommunityComment {
  id: number;
  postId: number;
  parentId: number | null;
  authorId: string;
  authorName: string;
  authorPhotoUrl: string | null;
  text: string;
  createdAt: string;
  reactions: ReactionMap;
}

const POST_COLUMNS = `id, author_id AS authorId, author_name AS authorName,
  author_photo_url AS authorPhotoUrl, text, created_at AS createdAt`;
const POST_SELECT_COLUMNS = `${POST_COLUMNS},
  (SELECT COUNT(*) FROM ${COMMENT_TABLE} c WHERE c.post_id = ${TABLE}.id) AS commentCount`;
const COMMENT_COLUMNS = `id, post_id AS postId, parent_id AS parentId, author_id AS authorId,
  author_name AS authorName, author_photo_url AS authorPhotoUrl, text, created_at AS createdAt`;

export const communityRoute: Route = async (request, env) => {
  const url = new URL(request.url);
  if (url.pathname === '/api/community/posts/react' && request.method === 'POST') {
    return reactToPost(request, env);
  }

  const commentsMatch = url.pathname.match(/^\/api\/community\/posts\/(\d+)\/comments$/);
  if (commentsMatch) {
    const postId = parseInt(commentsMatch[1], 10);
    if (request.method === 'GET') return listComments(postId, env.DB, request);
    if (request.method === 'POST') return createComment(postId, request, env);
  }

  if (url.pathname === '/api/community/comments/react' && request.method === 'POST') {
    return reactToComment(request, env);
  }

  const commentDeleteMatch = url.pathname.match(/^\/api\/community\/comments\/(\d+)$/);
  if (commentDeleteMatch && request.method === 'DELETE') {
    return deleteComment(parseInt(commentDeleteMatch[1], 10), request, env);
  }

  const singlePostMatch = url.pathname.match(/^\/api\/community\/posts\/(\d+)$/);
  if (singlePostMatch && request.method === 'GET') {
    return getPost(parseInt(singlePostMatch[1], 10), env.DB, request);
  }

  if (url.pathname !== '/api/community/posts') return null;

  if (request.method === 'GET') return listPosts(url, env.DB, request);
  if (request.method === 'POST') return createPost(request, env);
  if (request.method === 'DELETE') return deletePost(request, env);
  return null;
};

function writeAuthorized(env: Env, request: Request): boolean {
  return !!env.COMMUNITY_KEY && request.headers.get('X-Community-Key') === env.COMMUNITY_KEY;
}

function parseId(value: string | null): number | null {
  return value !== null && /^\d+$/.test(value) ? parseInt(value, 10) : null;
}

function normalizePhotoUrl(value: unknown): string | null {
  const url = clamp(value, PHOTO_URL_LIMIT);
  if (!url) return null;
  return /^https?:\/\//i.test(url) ? url : null;
}

async function loadReactionMap(
  db: D1Database,
  table: string,
  column: string,
  ids: number[],
): Promise<Map<number, ReactionMap>> {
  const byTarget = new Map<number, ReactionMap>();
  if (ids.length === 0) return byTarget;

  const placeholders = ids.map(() => '?').join(', ');
  const reactionRows = await rows<ReactionRow>(
    db,
    `SELECT ${column} AS targetId, user_id AS userId, reaction FROM ${table}
     WHERE ${column} IN (${placeholders})`,
    ...ids,
  );

  for (const row of reactionRows) {
    if (!REACTION_TYPES.includes(row.reaction as CommunityReactionType)) continue;
    const reactions = byTarget.get(row.targetId) ?? {};
    const users = reactions[row.reaction as CommunityReactionType] ?? [];
    users.push(row.userId);
    reactions[row.reaction as CommunityReactionType] = users;
    byTarget.set(row.targetId, reactions);
  }

  return byTarget;
}

async function loadReactions(db: D1Database, postIds: number[]): Promise<Map<number, ReactionMap>> {
  return loadReactionMap(db, REACTION_TABLE, 'post_id', postIds);
}

async function loadCommentReactions(db: D1Database, commentIds: number[]): Promise<Map<number, ReactionMap>> {
  return loadReactionMap(db, COMMENT_REACTION_TABLE, 'comment_id', commentIds);
}

async function getPostReactions(db: D1Database, postId: number): Promise<ReactionMap> {
  const byPost = await loadReactions(db, [postId]);
  return byPost.get(postId) ?? {};
}

async function getCommentReactions(db: D1Database, commentId: number): Promise<ReactionMap> {
  const byComment = await loadCommentReactions(db, [commentId]);
  return byComment.get(commentId) ?? {};
}

async function listPosts(url: URL, db: D1Database, request: Request): Promise<Response> {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!(await checkRateLimit(db, ip, 'community:GET'))) {
    return error('Rate limit exceeded', 429);
  }

  const limit = getLimit(url);
  const before = parseId(url.searchParams.get('before'));
  const posts = before === null
    ? await rows<CommunityPost>(
        db,
        `SELECT ${POST_SELECT_COLUMNS} FROM ${TABLE} ORDER BY id DESC LIMIT ?`,
        limit,
      )
    : await rows<CommunityPost>(
        db,
        `SELECT ${POST_SELECT_COLUMNS} FROM ${TABLE} WHERE id < ? ORDER BY id DESC LIMIT ?`,
        before,
        limit,
      );

  const reactions = await loadReactions(db, posts.map((post) => post.id));

  return json({
    count: posts.length,
    posts: posts.map((post) => ({ ...post, reactions: reactions.get(post.id) ?? {} })),
    nextCursor: posts.length === limit ? posts[posts.length - 1].id : null,
  });
}

async function getPost(postId: number, db: D1Database, request: Request): Promise<Response> {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!(await checkRateLimit(db, ip, 'community:GET'))) {
    return error('Rate limit exceeded', 429);
  }

  const post = await firstRow<Omit<CommunityPost, 'reactions'>>(
    db,
    `SELECT ${POST_SELECT_COLUMNS} FROM ${TABLE} WHERE id = ?`,
    postId,
  );
  if (!post) return error('Post not found', 404);

  return json({ post: { ...post, reactions: await getPostReactions(db, postId) } });
}

async function listComments(postId: number, db: D1Database, request: Request): Promise<Response> {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!(await checkRateLimit(db, ip, 'community:GET'))) {
    return error('Rate limit exceeded', 429);
  }

  const post = await firstRow<{ id: number }>(db, `SELECT id FROM ${TABLE} WHERE id = ?`, postId);
  if (!post) return error('Post not found', 404);

  const comments = await rows<Omit<CommunityComment, 'reactions'>>(
    db,
    `SELECT ${COMMENT_COLUMNS} FROM ${COMMENT_TABLE}
     WHERE post_id = ? ORDER BY id ASC LIMIT ?`,
    postId,
    COMMENT_LIST_LIMIT,
  );
  const reactions = await loadCommentReactions(db, comments.map((comment) => comment.id));

  return json({
    count: comments.length,
    comments: comments.map((comment) => ({
      ...comment,
      reactions: reactions.get(comment.id) ?? {},
    })),
  });
}

async function createComment(postId: number, request: Request, env: Env): Promise<Response> {
  if (!writeAuthorized(env, request)) {
    return error('Unauthorized', 401);
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!(await checkRateLimit(env.DB, ip, 'community:COMMENT'))) {
    return error('Rate limit exceeded', 429);
  }

  if (!(request.headers.get('Content-Type') || '').includes('application/json')) {
    return error('Content-Type must be application/json', 415);
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return error('Request body must be valid JSON', 400);
  }

  const authorId = clamp(body?.authorId, AUTHOR_ID_LIMIT);
  const authorName = clamp(body?.authorName, AUTHOR_NAME_LIMIT) || 'LCCian';
  const authorPhotoUrl = normalizePhotoUrl(body?.authorPhotoUrl);
  const text = clamp(body?.text, COMMENT_TEXT_LIMIT);
  const parentId = body?.parentId === undefined || body?.parentId === null
    ? null
    : Number(body.parentId);

  if (!authorId) return error("Field 'authorId' is required", 400);
  if (!text) return error(`Field 'text' is required (max ${COMMENT_TEXT_LIMIT} chars)`, 400);
  if (parentId !== null && (!Number.isInteger(parentId) || parentId <= 0)) {
    return error("Field 'parentId' is invalid", 400);
  }

  const post = await firstRow<{ id: number }>(env.DB, `SELECT id FROM ${TABLE} WHERE id = ?`, postId);
  if (!post) return error('Post not found', 404);

  if (parentId !== null) {
    const parent = await firstRow<{ postId: number }>(
      env.DB,
      `SELECT post_id AS postId FROM ${COMMENT_TABLE} WHERE id = ?`,
      parentId,
    );
    if (!parent) return error('Parent comment not found', 404);
    if (parent.postId !== postId) return error('Parent comment belongs to a different post', 400);
  }

  const country = (request as unknown as { cf?: { country?: string } }).cf?.country || null;

  const created = await firstRow<CommunityComment>(
    env.DB,
    `INSERT INTO ${COMMENT_TABLE}
       (post_id, parent_id, author_id, author_name, author_photo_url, text, ip, country)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${COMMENT_COLUMNS}`,
    postId,
    parentId,
    authorId,
    authorName,
    authorPhotoUrl,
    text,
    ip,
    country,
  );

  if (!created) return error('Insert failed', 500);
  return json({ created: { ...created, commentCount: 0, reactions: {} } }, 201);
}

async function reactToComment(request: Request, env: Env): Promise<Response> {
  if (!writeAuthorized(env, request)) {
    return error('Unauthorized', 401);
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!(await checkRateLimit(env.DB, ip, 'community:REACT'))) {
    return error('Rate limit exceeded', 429);
  }

  if (!(request.headers.get('Content-Type') || '').includes('application/json')) {
    return error('Content-Type must be application/json', 415);
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return error('Request body must be valid JSON', 400);
  }

  const commentId = Number(body?.commentId);
  const userId = clamp(body?.userId, AUTHOR_ID_LIMIT);
  const reaction = typeof body?.reaction === 'string' && REACTION_TYPES.includes(body.reaction)
    ? body.reaction as CommunityReactionType
    : null;

  if (!Number.isInteger(commentId) || commentId <= 0) return error("Field 'commentId' is required", 400);
  if (!userId) return error("Field 'userId' is required", 400);
  if (!reaction) return error("Field 'reaction' is invalid", 400);

  const comment = await firstRow<{ id: number }>(
    env.DB,
    `SELECT id FROM ${COMMENT_TABLE} WHERE id = ?`,
    commentId,
  );
  if (!comment) return error('Comment not found', 404);

  const existing = await firstRow<{ reaction: string }>(
    env.DB,
    `SELECT reaction FROM ${COMMENT_REACTION_TABLE} WHERE comment_id = ? AND user_id = ?`,
    commentId,
    userId,
  );

  if (existing?.reaction === reaction) {
    await rows(
      env.DB,
      `DELETE FROM ${COMMENT_REACTION_TABLE} WHERE comment_id = ? AND user_id = ?`,
      commentId,
      userId,
    );
  } else {
    await rows(
      env.DB,
      `INSERT INTO ${COMMENT_REACTION_TABLE} (comment_id, user_id, reaction)
       VALUES (?, ?, ?)
       ON CONFLICT(comment_id, user_id) DO UPDATE SET reaction = excluded.reaction, created_at = datetime('now')`,
      commentId,
      userId,
      reaction,
    );
  }

  return json({ commentId, reactions: await getCommentReactions(env.DB, commentId) });
}

async function deleteComment(commentId: number, request: Request, env: Env): Promise<Response> {
  if (!writeAuthorized(env, request)) {
    return error('Unauthorized', 401);
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!(await checkRateLimit(env.DB, ip, 'community:DELETE'))) {
    return error('Rate limit exceeded', 429);
  }

  const url = new URL(request.url);
  const authorId = clamp(url.searchParams.get('author'), AUTHOR_ID_LIMIT);
  if (!authorId) return error('Specify ?author=<author id>', 400);

  const comment = await firstRow<{ id: number; authorId: string }>(
    env.DB,
    `SELECT id, author_id AS authorId FROM ${COMMENT_TABLE} WHERE id = ?`,
    commentId,
  );
  if (!comment) return error('Comment not found', 404);
  if (comment.authorId !== authorId) return error('Forbidden', 403);

  const thread = await rows<{ id: number }>(
    env.DB,
    `WITH RECURSIVE thread(id) AS (
       SELECT id FROM ${COMMENT_TABLE} WHERE id = ?
       UNION ALL
       SELECT c.id FROM ${COMMENT_TABLE} c JOIN thread t ON c.parent_id = t.id
     )
     SELECT id FROM thread`,
    commentId,
  );
  const threadIds = thread.map((row) => row.id);

  if (threadIds.length > 0) {
    const placeholders = threadIds.map(() => '?').join(', ');
    await rows(
      env.DB,
      `DELETE FROM ${COMMENT_REACTION_TABLE} WHERE comment_id IN (${placeholders})`,
      ...threadIds,
    );
    await rows(
      env.DB,
      `DELETE FROM ${COMMENT_TABLE} WHERE id IN (${placeholders})`,
      ...threadIds,
    );
  }

  return json({ deleted: true });
}

async function createPost(request: Request, env: Env): Promise<Response> {
  if (!writeAuthorized(env, request)) {
    return error('Unauthorized', 401);
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!(await checkRateLimit(env.DB, ip, 'community:POST'))) {
    return error('Rate limit exceeded', 429);
  }

  if (!(request.headers.get('Content-Type') || '').includes('application/json')) {
    return error('Content-Type must be application/json', 415);
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return error('Request body must be valid JSON', 400);
  }

  if (body?.honeypot) return json({ ok: true });

  const authorId = clamp(body?.authorId, AUTHOR_ID_LIMIT);
  const authorName = clamp(body?.authorName, AUTHOR_NAME_LIMIT) || 'LCCian';
  const authorPhotoUrl = normalizePhotoUrl(body?.authorPhotoUrl);
  const text = clamp(body?.text, TEXT_LIMIT);

  if (!authorId) return error("Field 'authorId' is required", 400);
  if (!text) return error(`Field 'text' is required (max ${TEXT_LIMIT} chars)`, 400);

  const country = (request as unknown as { cf?: { country?: string } }).cf?.country || null;

  const created = await firstRow<Omit<CommunityPost, 'reactions' | 'commentCount'>>(
    env.DB,
    `INSERT INTO ${TABLE} (author_id, author_name, author_photo_url, text, ip, country)
     VALUES (?, ?, ?, ?, ?, ?) RETURNING ${POST_COLUMNS}`,
    authorId,
    authorName,
    authorPhotoUrl,
    text,
    ip,
    country,
  );

  if (!created) return error('Insert failed', 500);
  return json({ created: { ...created, commentCount: 0, reactions: {} } }, 201);
}

async function reactToPost(request: Request, env: Env): Promise<Response> {
  if (!writeAuthorized(env, request)) {
    return error('Unauthorized', 401);
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!(await checkRateLimit(env.DB, ip, 'community:REACT'))) {
    return error('Rate limit exceeded', 429);
  }

  if (!(request.headers.get('Content-Type') || '').includes('application/json')) {
    return error('Content-Type must be application/json', 415);
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return error('Request body must be valid JSON', 400);
  }

  const postId = Number(body?.postId);
  const userId = clamp(body?.userId, AUTHOR_ID_LIMIT);
  const reaction = typeof body?.reaction === 'string' && REACTION_TYPES.includes(body.reaction)
    ? body.reaction as CommunityReactionType
    : null;

  if (!Number.isInteger(postId) || postId <= 0) return error("Field 'postId' is required", 400);
  if (!userId) return error("Field 'userId' is required", 400);
  if (!reaction) return error("Field 'reaction' is invalid", 400);

  const post = await firstRow<{ id: number }>(env.DB, `SELECT id FROM ${TABLE} WHERE id = ?`, postId);
  if (!post) return error('Post not found', 404);

  const existing = await firstRow<{ reaction: string }>(
    env.DB,
    `SELECT reaction FROM ${REACTION_TABLE} WHERE post_id = ? AND user_id = ?`,
    postId,
    userId,
  );

  if (existing?.reaction === reaction) {
    await rows(env.DB, `DELETE FROM ${REACTION_TABLE} WHERE post_id = ? AND user_id = ?`, postId, userId);
  } else {
    await rows(
      env.DB,
      `INSERT INTO ${REACTION_TABLE} (post_id, user_id, reaction)
       VALUES (?, ?, ?)
       ON CONFLICT(post_id, user_id) DO UPDATE SET reaction = excluded.reaction, created_at = datetime('now')`,
      postId,
      userId,
      reaction,
    );
  }

  return json({ postId, reactions: await getPostReactions(env.DB, postId) });
}

async function deletePost(request: Request, env: Env): Promise<Response> {
  const isAdmin = adminOk(env, request.headers.get('X-Admin-Key'));
  if (!isAdmin && !writeAuthorized(env, request)) {
    return error('Unauthorized', 401);
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!(await checkRateLimit(env.DB, ip, 'community:DELETE'))) {
    return error('Rate limit exceeded', 429);
  }

  const url = new URL(request.url);
  const id = parseId(url.searchParams.get('id'));
  if (id === null) return error('Specify ?id=<post id>', 400);

  const authorId = clamp(url.searchParams.get('author'), AUTHOR_ID_LIMIT);

  const deleted = isAdmin
    ? await rows<{ id: number }>(env.DB, `DELETE FROM ${TABLE} WHERE id = ? RETURNING id`, id)
    : authorId
      ? await rows<{ id: number }>(
          env.DB,
          `DELETE FROM ${TABLE} WHERE id = ? AND author_id = ? RETURNING id`,
          id,
          authorId,
        )
      : [];

  if (!isAdmin && !authorId) {
    return error('Specify ?author=<author id>', 400);
  }

  if (deleted.length > 0) {
    await rows(
      env.DB,
      `DELETE FROM ${COMMENT_REACTION_TABLE}
       WHERE comment_id IN (SELECT id FROM ${COMMENT_TABLE} WHERE post_id = ?)`,
      id,
    );
    await rows(env.DB, `DELETE FROM ${COMMENT_TABLE} WHERE post_id = ?`, id);
    await rows(env.DB, `DELETE FROM ${REACTION_TABLE} WHERE post_id = ?`, id);
  }

  return json({ deleted: deleted.length });
}
