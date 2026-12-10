import type { Route } from '../types';
import { error, json } from '../utils/http';
import { checkRateLimit } from '../middleware/rate-limit';
import { messageOf } from '../utils/llmJson';

const DEFAULT_MODEL = 'gemini-decision-1';
const DECISIONS_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions';
const MAX_ATTEMPTS = 3;
const MAX_QUESTION_CHARS = 2000;
const MAX_EXPECTED_CHARS = 4000;
const MAX_EXPLANATION_CHARS = 4000;
const CORRECT_THRESHOLD = 0.5;

type Verdict = 'correct' | 'incorrect';

interface Evaluation {
  verdict: Verdict;
  probability: number;
  confidence: number;
  feedback: string;
}

function readField(body: Record<string, unknown>, key: string, max: number): string {
  const value = body[key];
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function parseNoul(data: unknown): { probability: number; confidence: number } | null {
  if (typeof data !== 'object' || data === null) return null;
  const answers = (data as Record<string, unknown>).answers;
  if (typeof answers !== 'object' || answers === null) return null;

  const answer = (answers as Record<string, unknown>).matches_expected;
  if (typeof answer !== 'object' || answer === null) return null;

  const entry = answer as Record<string, unknown>;
  const probability = entry.noul;
  const confidence = entry.confidence;
  if (typeof probability !== 'number' || !Number.isFinite(probability)) return null;
  if (probability < 0 || probability > 1) return null;

  return {
    probability,
    confidence:
      typeof confidence === 'number' && Number.isFinite(confidence)
        ? Math.min(1, Math.max(0, confidence))
        : Math.max(probability, 1 - probability),
  };
}

function toEvaluation(probability: number, confidence: number): Evaluation {
  const verdict: Verdict = probability >= CORRECT_THRESHOLD ? 'correct' : 'incorrect';
  const percent = Math.round(confidence * 100);
  return {
    verdict,
    probability,
    confidence,
    feedback:
      verdict === 'correct'
        ? `Your explanation matches the expected answer (${percent}% confidence).`
        : `Your explanation does not match the expected answer. Compare it with the expected answer above (${percent}% confidence).`,
  };
}

export const evaluateExplanationRoute: Route = async (request, env) => {
  const url = new URL(request.url);
  if (url.pathname !== '/api/tools/quiz/evaluate-explanation' || request.method !== 'POST') return null;

  if (!env.GEMINI_API_KEY) {
    return error('Explanation evaluator is not configured', 503);
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!(await checkRateLimit(env.DB, ip, 'quiz-evaluate:POST'))) {
    return error('Rate limit exceeded', 429);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return error('Request body must be valid JSON', 400);
  }

  const payload = (body ?? {}) as Record<string, unknown>;
  const question = readField(payload, 'question', MAX_QUESTION_CHARS);
  const expectedAnswer = readField(payload, 'expectedAnswer', MAX_EXPECTED_CHARS);
  const explanation = readField(payload, 'explanation', MAX_EXPLANATION_CHARS);

  if (!question) return error(`Field 'question' is required`, 400);
  if (!expectedAnswer) return error(`Field 'expectedAnswer' is required`, 400);
  if (!explanation) return error(`Field 'explanation' is required`, 400);

  const modelName = env.GEMINI_EXPLANATION_MODEL || DEFAULT_MODEL;
  const input = [
    `Question: ${question}`,
    `Expected answer: ${expectedAnswer}`,
    `Student explanation: ${explanation}`,
  ].join('\n');

  const decisionBody = {
    model: modelName,
    input,
    questions: {
      matches_expected: {
        type: 'noul',
        instructions:
          'Does the student explanation correctly answer the question by matching the core idea of the expected answer? Ignore minor grammar differences.',
        criteria: {
          true_description:
            'The student explanation states the correct core idea from the expected answer.',
          false_description:
            'The student explanation is wrong, missing the core idea, or contradicts the expected answer.',
        },
      },
    },
  };

  let evaluation: Evaluation | null = null;
  for (let attempt = 0; attempt < MAX_ATTEMPTS && evaluation === null; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
    try {
      const res = await fetch(DECISIONS_ENDPOINT, {
        method: 'POST',
        headers: {
          'x-goog-api-key': env.GEMINI_API_KEY,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(decisionBody),
      });

      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 300);
        console.error(`[quiz-evaluate] attempt ${attempt + 1}: HTTP ${res.status} ${detail}`);
        continue;
      }

      const parsed = parseNoul(await res.json().catch(() => null));
      if (parsed === null) {
        console.error(`[quiz-evaluate] attempt ${attempt + 1}: no noul answer in response`);
        continue;
      }
      evaluation = toEvaluation(parsed.probability, parsed.confidence);
    } catch (err: unknown) {
      console.error(`[quiz-evaluate] attempt ${attempt + 1} failed: ${messageOf(err).slice(0, 300)}`);
    }
  }

  if (evaluation === null) {
    return error('Upstream evaluation failed', 502);
  }

  return json({
    verdict: evaluation.verdict,
    probability: evaluation.probability,
    confidence: evaluation.confidence,
    feedback: evaluation.feedback,
    model: modelName,
  });
};
