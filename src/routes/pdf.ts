import type { Route } from '../types';
import { error, json } from '../utils/http';
import { checkRateLimit } from '../middleware/rate-limit';
import { messageOf } from '../utils/llmJson';
import { GoogleGenerativeAI } from '@google/generative-ai';
import {
  batchPosition,
  expireStaleBatchTickets,
  loadBatchTicket,
  markBatchActive,
} from './pdfQueue';

const DEFAULT_MODEL = 'gemma-4-31b-it';
const DEFAULT_OPENROUTER_MODEL = 'nvidia/nemotron-3.5-super-vl:free';
const OPENROUTER_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const PROVIDER_TIMEOUT_MS = 60_000;
const MAX_IMAGE_CHARS = 6 * 1024 * 1024;
const MAX_PAGE_TEXT = 30000;
const OCR_PROMPT = [
  'Transcribe every visible text from this document page image, exactly as written.',
  'Preserve reading order and line breaks. Do not add commentary, corrections or summaries.',
  'If the page contains no text, return an empty string.',
].join(' ');
const OCR_SYSTEM =
  'You are an OCR engine. Output only the raw transcription of the page, preserving line breaks. Never include reasoning, commentary, summaries, or markdown fences. If there is no text, output nothing.';
const PAGE_SYSTEM =
  'You analyze document pages. Output only the page content: the text plus short bracketed notes for visuals. Never include reasoning, commentary, summaries, or markdown fences.';

function pagePrompt(pageText: string): string {
  return [
    'This document page mixes text and visual elements.',
    'The text layer extracted from the page is included below.',
    'Return the complete page content in reading order: keep the extracted text (fix only obvious OCR gaps),',
    'and describe every figure, diagram, chart, table or image that the text alone does not convey',
    'as a short bracketed note like [Figure: ...].',
    'Do not summarize, judge, or add outside knowledge.',
    '',
    'Extracted text:',
    pageText,
  ].join('\n');
}

const IMAGE_DATA_URL = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/;
const GARBAGE_CHARS = /[\uFFFD\u0000-\u0008\u000B\u000C\u000E-\u001F]/g;

async function callGemini(
  apiKey: string,
  modelName: string,
  mimeType: string,
  data: string,
  prompt: string,
  systemInstruction: string
): Promise<string | null> {
  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({
    model: modelName,
    systemInstruction,
    generationConfig: { temperature: 0.1, maxOutputTokens: 4096 },
  });

  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
    try {
      const result = await model.generateContent([
        prompt,
        { inlineData: { mimeType, data } },
      ]);
      return result.response.text().trim();
    } catch (err: unknown) {
      console.error(`[pdf] gemini attempt ${attempt + 1} failed: ${messageOf(err).slice(0, 300)}`);
    }
  }
  return null;
}

function extractChatContent(parsed: unknown): string | null {
  if (typeof parsed !== 'object' || parsed === null) return null;
  const choices = (parsed as Record<string, unknown>).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;

  const first = choices[0] as Record<string, unknown>;
  const message = first.message as Record<string, unknown> | undefined;
  const content = message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const parts = content
      .filter(
        (part): part is Record<string, unknown> =>
          typeof part === 'object' && part !== null && typeof (part as Record<string, unknown>).text === 'string'
      )
      .map((part) => part.text as string);
    return parts.length > 0 ? parts.join('').trim() : null;
  }
  return null;
}

async function callOpenRouter(
  apiKey: string | undefined,
  modelName: string,
  imageDataUrl: string,
  prompt: string
): Promise<string | null> {
  if (!apiKey) {
    console.error('[pdf] openrouter skipped: OPENROUTER_API_KEY is not configured');
    return null;
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 500 * attempt));

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);
    try {
      const res = await fetch(OPENROUTER_ENDPOINT, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://tools.lccianhub.me',
          'X-Title': 'LCCian Hub Tools',
        },
        body: JSON.stringify({
          model: modelName,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: prompt },
                { type: 'image_url', image_url: { url: imageDataUrl } },
              ],
            },
          ],
          temperature: 0.1,
          max_tokens: 4096,
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 300);
        console.error(`[pdf] openrouter attempt ${attempt + 1}: HTTP ${res.status} ${detail}`);
        continue;
      }

      const text = extractChatContent(await res.json().catch(() => null));
      if (text !== null) return text;
      console.error(`[pdf] openrouter attempt ${attempt + 1}: no content in response`);
    } catch (err: unknown) {
      console.error(`[pdf] openrouter attempt ${attempt + 1} failed: ${messageOf(err).slice(0, 300)}`);
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

function transcriptionScore(text: string): number {
  const meaningful = (text.match(/[\p{L}\p{N}]/gu) ?? []).length;
  const garbage = (text.match(GARBAGE_CHARS) ?? []).length;
  return meaningful - garbage * 4;
}

function pickText(geminiText: string | null, openRouterText: string | null): string {
  if (geminiText === null) return openRouterText ?? '';
  if (openRouterText === null) return geminiText;
  return transcriptionScore(openRouterText) > transcriptionScore(geminiText)
    ? openRouterText
    : geminiText;
}

export const pdfRoute: Route = async (request, env) => {
  const url = new URL(request.url);
  if (url.pathname !== '/api/tools/pdf/analyze' || request.method !== 'POST') return null;

  if (!env.GEMINI_API_KEY && !env.OPENROUTER_API_KEY) {
    return error('Vision model is not configured', 503);
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!(await checkRateLimit(env.DB, ip, 'pdf:POST'))) {
    return error('Rate limit exceeded', 429);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return error('Request body must be valid JSON', 400);
  }

  const payload = (body ?? {}) as Record<string, unknown>;
  const image = typeof payload.image === 'string' ? payload.image : '';
  const match = IMAGE_DATA_URL.exec(image);
  if (!match) {
    return error("Field 'image' must be a base64 data URL (png, jpeg or webp)", 400);
  }
  const [, mimeType, data] = match;
  if (data.length > MAX_IMAGE_CHARS) {
    return error('Image too large', 413);
  }

  const pageText =
    typeof payload.text === 'string'
      ? payload.text.trim().slice(0, MAX_PAGE_TEXT)
      : '';
  const hasTextLayer = pageText.length > 0;
  const prompt = hasTextLayer ? pagePrompt(pageText) : OCR_PROMPT;
  const systemInstruction = hasTextLayer ? PAGE_SYSTEM : OCR_SYSTEM;

  const rawPage = payload.pageNumber;
  const pageNumber = typeof rawPage === 'number' && Number.isInteger(rawPage) && rawPage > 0 ? rawPage : 1;
  const rawDoc = typeof payload.documentId === 'string' ? payload.documentId : '';
  const documentId = rawDoc.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'undocumented';

  const batchTicketId = typeof payload.batchTicketId === 'string' ? payload.batchTicketId : '';
  if (!batchTicketId) return error(`Field 'batchTicketId' is required`, 400);
  await expireStaleBatchTickets(env.DB);
  const ticket = await loadBatchTicket(env.DB, batchTicketId);
  if (!ticket) return error('Queue ticket not found', 404);
  if (ticket.status === 'done' || ticket.status === 'failed') {
    return error('Queue ticket already finished', 409);
  }
  if (ticket.status === 'queued') {
    const ahead = await batchPosition(env.DB, ticket);
    if (ahead > 0) {
      return json({ error: 'In queue', ticketId: batchTicketId, status: 'queued', position: ahead }, 425);
    }
  }
  await markBatchActive(env.DB, batchTicketId);

  const modelName = env.GEMINI_VISION_MODEL || DEFAULT_MODEL;
  const openRouterModelName = env.OPENROUTER_VISION_MODEL || DEFAULT_OPENROUTER_MODEL;

  const [geminiText, openRouterText] = await Promise.all([
    env.GEMINI_API_KEY
      ? callGemini(env.GEMINI_API_KEY, modelName, mimeType, data, prompt, systemInstruction)
      : Promise.resolve(null),
    callOpenRouter(env.OPENROUTER_API_KEY, openRouterModelName, image, prompt),
  ]);

  if (geminiText === null && openRouterText === null) {
    return error('Upstream generation failed', 502);
  }

  const text = pickText(geminiText, openRouterText);
  const combinedModel = [
    geminiText !== null ? modelName : null,
    openRouterText !== null ? openRouterModelName : null,
  ]
    .filter((name): name is string => name !== null)
    .join(' + ');

  let storedKey: string | null = null;
  if (env.PDF_BUCKET) {
    const ext = mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg';
    storedKey = `pdf-pages/${documentId}/${pageNumber}-${crypto.randomUUID()}.${ext}`;
    const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
    try {
      await env.PDF_BUCKET.put(storedKey, bytes, { httpMetadata: { contentType: mimeType } });
    } catch (err: unknown) {
      console.error(`[pdf] R2 put failed: ${messageOf(err).slice(0, 300)}`);
      storedKey = null;
    }
  }

  try {
    await env.DB.prepare(
      'INSERT INTO pdf_pages (document_id, page_number, source, text, model, stored_key, ip) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(documentId, pageNumber, 'vision', text, combinedModel, storedKey, ip).run();
  } catch (err: unknown) {
    console.error(`[pdf] D1 insert failed: ${messageOf(err).slice(0, 300)}`);
  }

  return json({
    text,
    pageNumber,
    model: combinedModel,
    storedKey,
    sources: {
      gemini: { ok: geminiText !== null, text: geminiText },
      openrouter: { ok: openRouterText !== null, text: openRouterText },
    },
  });
};
