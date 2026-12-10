import type { Route } from '../types';
import { error, json } from '../utils/http';
import { checkRateLimit } from '../middleware/rate-limit';
import { messageOf } from '../utils/llmJson';
import { createUploadToken, verifyUploadToken } from '../utils/uploadToken';

const PDF_CONTENT_TYPE = 'application/pdf';
const DOCUMENT_EXTENSIONS: Record<string, string> = {
  'application/pdf': 'pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
};
const MAX_PDF_BYTES = 100 * 1024 * 1024;
const TOKEN_TTL_SECONDS = 10 * 60;
const PRESIGN_PATH = '/api/tools/pdf/uploads/presign';
const COMPLETE_PATH = '/api/tools/pdf/uploads/complete';
const OBJECTS_PREFIX = '/api/tools/pdf/objects/';
const UPLOAD_KEY_PATTERN = /^pdfs\/[A-Za-z0-9_-]+\/source-[A-Za-z0-9-]+\.(pdf|docx)$/;

function sanitizeDocumentId(value: unknown): string {
  if (typeof value !== 'string') return crypto.randomUUID();
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  return cleaned || crypto.randomUUID();
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await request.json();
    return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export const pdfUploadRoute: Route = async (request, env) => {
  const url = new URL(request.url);
  const pathname = url.pathname;
  const isPresign = pathname === PRESIGN_PATH && request.method === 'POST';
  const isComplete = pathname === COMPLETE_PATH && request.method === 'POST';
  const isObjectPut = pathname.startsWith(OBJECTS_PREFIX) && request.method === 'PUT';

  if (!isPresign && !isComplete && !isObjectPut) return null;

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';

  if (isPresign) {
    if (!env.PDF_BUCKET) return error('Upload storage is not configured', 503);
    if (!env.PDF_UPLOAD_SECRET) return error('Upload signing is not configured', 503);
    if (!(await checkRateLimit(env.DB, ip, 'pdf-upload:POST'))) {
      return error('Rate limit exceeded', 429);
    }

    const body = await readJsonBody(request);
    if (!body) return error('Request body must be valid JSON', 400);

    const contentType = typeof body.contentType === 'string' ? body.contentType : PDF_CONTENT_TYPE;
    const extension = DOCUMENT_EXTENSIONS[contentType];
    if (!extension) {
      return error(`Field 'contentType' must be a supported document type`, 400);
    }

    const size = body.size;
    if (
      typeof size !== 'number' ||
      !Number.isInteger(size) ||
      size <= 0 ||
      size > MAX_PDF_BYTES
    ) {
      return error(`Field 'size' must be an integer between 1 and ${MAX_PDF_BYTES}`, 400);
    }

    const documentId = sanitizeDocumentId(body.documentId);
    const key = `pdfs/${documentId}/source-${crypto.randomUUID()}.${extension}`;
    const exp = Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS;
    const token = await createUploadToken(env.PDF_UPLOAD_SECRET, {
      key,
      contentType,
      size,
      exp,
    });
    const uploadUrl = `${url.origin}${OBJECTS_PREFIX}${encodeURIComponent(key)}?token=${encodeURIComponent(token)}`;

    return json({ uploadUrl, key, expiresAt: exp * 1000 });
  }

  if (isComplete) {
    if (!env.PDF_BUCKET) return error('Upload storage is not configured', 503);
    if (!(await checkRateLimit(env.DB, ip, 'pdf-upload:POST'))) {
      return error('Rate limit exceeded', 429);
    }

    const body = await readJsonBody(request);
    const key = typeof body?.key === 'string' ? body.key : '';
    if (!UPLOAD_KEY_PATTERN.test(key)) {
      return error(`Field 'key' is invalid`, 400);
    }

    const object = await env.PDF_BUCKET.head(key);
    if (!object) return error('Uploaded file not found', 404);
    if (object.size <= 0) return error('Uploaded file is empty', 400);

    const contentType = object.httpMetadata?.contentType || PDF_CONTENT_TYPE;
    const documentId = key.split('/')[1] ?? 'unknown';

    try {
      await env.DB.prepare(
        'INSERT INTO pdf_uploads (document_id, key, size, content_type, ip) VALUES (?, ?, ?, ?, ?)',
      ).bind(documentId, key, object.size, contentType, ip).run();
    } catch (err: unknown) {
      console.error(`[pdf-upload] D1 insert failed: ${messageOf(err).slice(0, 300)}`);
    }

    return json({ key, size: object.size, contentType, documentId });
  }

  // PUT object
  if (!env.PDF_BUCKET) return error('Upload storage is not configured', 503);
  if (!env.PDF_UPLOAD_SECRET) return error('Upload signing is not configured', 503);
  if (!(await checkRateLimit(env.DB, ip, 'pdf-upload:PUT'))) {
    return error('Rate limit exceeded', 429);
  }

  const key = decodeURIComponent(pathname.slice(OBJECTS_PREFIX.length));
  if (!key || key.includes('..')) return error('Invalid object key', 400);

  const token = url.searchParams.get('token') ?? '';
  const payload = await verifyUploadToken(env.PDF_UPLOAD_SECRET, token);
  if (!payload || payload.key !== key) {
    return error('Invalid upload URL', 401);
  }
  if (payload.exp <= Math.floor(Date.now() / 1000)) {
    return error('Upload URL expired', 401);
  }

  const requestContentType = request.headers
    .get('content-type')
    ?.split(';')[0]
    .trim()
    .toLowerCase();
  if (requestContentType && requestContentType !== payload.contentType) {
    return error('Content type does not match the signed upload', 400);
  }

  const contentLength = request.headers.get('content-length');
  if (contentLength !== null && Number(contentLength) !== payload.size) {
    return error('Content length does not match the signed upload', 400);
  }

  const bodyStream = request.body;
  if (!bodyStream) return error('Request body is required', 400);

  const object = await env.PDF_BUCKET.put(key, bodyStream, {
    httpMetadata: { contentType: payload.contentType },
  });

  if (object.size !== payload.size) {
    await env.PDF_BUCKET.delete(key).catch(() => {});
    return error('Uploaded size does not match the signed upload', 400);
  }

  return json({ key, size: object.size, contentType: payload.contentType });
};
