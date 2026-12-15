import type { Route } from '../types';
import { error, json } from '../utils/http';
import { checkRateLimit } from '../middleware/rate-limit';
import { messageOf, parseJsonObject } from '../utils/llmJson';
import { GoogleGenerativeAI } from '@google/generative-ai';

const DEFAULT_MODEL = 'gemini-3.1-flash-lite';
const DEFAULT_FALLBACK_MODEL = 'gemini-3.5-flash-lite';
const MAX_INSTRUCTIONS = 500;
const OUTPUT_TOKENS_PER_QUESTION = 250;
const DEFAULT_INPUT_LIMIT = 200_000;
const MODEL_INPUT_LIMITS: Record<string, number> = {
  'gemini-3.1-flash-lite': 1_048_576,
  'gemini-3.5-flash-lite': 1_048_576,
};
const MIN_TEXT = 200;
const MAX_TEXT = 30000;
const MAX_PAGES = 200;
const MIN_QUESTIONS = 1;
const MAX_QUESTIONS = 20;
const DEFAULT_QUESTIONS = 10;
const MAX_ATTEMPTS = 3;

type QuestionType = 'multiple-choice' | 'true-false' | 'situational' | 'multiple-selection' | 'identification' | 'enumeration-ordered' | 'enumeration-unordered' | 'explanation';

type SkillFocus = 'memorization' | 'understanding' | 'applying' | 'analyzing' | 'evaluating';

const SKILL_FOCUS: SkillFocus[] = ['memorization', 'understanding', 'applying', 'analyzing', 'evaluating'];

const SKILL_LABELS: Record<SkillFocus, string> = {
  memorization: 'memorization (recall facts, terms, and definitions)',
  understanding: 'understanding (explain and interpret ideas)',
  applying: 'applying (use knowledge in a new situation)',
  analyzing: 'analyzing (compare, differentiate, break material down)',
  evaluating: 'evaluating (judge, justify, critique)',
};

// Used when the model omits "skill" in mix mode, so every question still has
// a skill the interface can show.
const FALLBACK_SKILL: Record<QuestionType, SkillFocus> = {
  'multiple-choice': 'understanding',
  'true-false': 'understanding',
  situational: 'applying',
  'multiple-selection': 'analyzing',
  identification: 'memorization',
  'enumeration-ordered': 'memorization',
  'enumeration-unordered': 'memorization',
  explanation: 'understanding',
};

// What each difficulty must actually change, beyond a label.
const DIFFICULTY_CRITERIA: Record<string, string[]> = {
  easy: [
    '- Easy: the answer is stated directly in one sentence of the text, and the question reuses the source terms.',
    '- Easy: distractors are clearly wrong to anyone who read the passage, and no inference or multi-step reasoning is needed.',
  ],
  medium: [
    '- Medium: the answer requires connecting two or more sentences or paraphrasing the text instead of matching a phrase.',
    '- Medium: distractors are plausible and use related terms, and some questions need one inference step, such as applying a definition to an example.',
  ],
  hard: [
    '- Hard: the answer requires synthesizing across sections or pages, comparing competing ideas, or following a multi-step chain.',
    '- Hard: avoid the source wording, make distractors near-misses drawn from related concepts, and ensure elimination alone cannot reveal the answer.',
  ],
};

const QUESTION_TYPES: QuestionType[] = ['multiple-choice', 'true-false', 'situational', 'multiple-selection', 'identification', 'enumeration-ordered', 'enumeration-unordered', 'explanation'];

const QUESTION_TYPE_LABELS: Record<QuestionType, string> = {
  'multiple-choice': 'multiple-choice',
  'true-false': 'true-false',
  situational: 'situational',
  'multiple-selection': 'multiple-selection (select all that apply)',
  identification: 'identification (short answer)',
  'enumeration-ordered': 'enumeration (ordered: the sequence matters)',
  'enumeration-unordered': 'enumeration (unordered: any order is accepted)',
  explanation: 'explanation',
};

interface SingleAnswerQuestion {
  type: 'multiple-choice' | 'true-false';
  question: string;
  options: string[];
  answer: number;
  rationale?: string;
  page?: number;
  skill?: SkillFocus;
}

interface SituationalQuestion {
  type: 'situational';
  scenario: string;
  question: string;
  options: string[];
  answer: number;
  rationale?: string;
  page?: number;
  skill?: SkillFocus;
}

interface MultipleSelectionQuestion {
  type: 'multiple-selection';
  question: string;
  options: string[];
  answers: number[];
  rationale?: string;
  page?: number;
  skill?: SkillFocus;
}

interface ExplanationQuestion {
  type: 'explanation';
  question: string;
  expectedAnswer: string;
  page?: number;
  skill?: SkillFocus;
}

interface IdentificationQuestion {
  type: 'identification';
  question: string;
  expectedAnswer: string;
  page?: number;
  skill?: SkillFocus;
}

interface EnumerationQuestion {
  type: 'enumeration-ordered' | 'enumeration-unordered';
  question: string;
  expectedAnswer: string;
  page?: number;
  skill?: SkillFocus;
}

type QuizQuestion =
  | SingleAnswerQuestion
  | SituationalQuestion
  | MultipleSelectionQuestion
  | ExplanationQuestion
  | IdentificationQuestion
  | EnumerationQuestion;

function normalizeQuestionType(value: unknown): QuestionType | null {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase().replace(/_/g, '-').replace(/\s+/g, '-');
  const aliases: Record<string, QuestionType> = {
    'multiple-choice': 'multiple-choice',
    multiplechoice: 'multiple-choice',
    mcq: 'multiple-choice',
    choice: 'multiple-choice',
    'true-false': 'true-false',
    'true-or-false': 'true-false',
    truefalse: 'true-false',
    explanation: 'explanation',
    'free-response': 'explanation',
    'open-ended': 'explanation',
    situational: 'situational',
    scenario: 'situational',
    'situational-judgment': 'situational',
    sjt: 'situational',
    'multiple-selection': 'multiple-selection',
    'select-all': 'multiple-selection',
    'multi-select': 'multiple-selection',
    'multiple-response': 'multiple-selection',
    'multiple-answers': 'multiple-selection',
    identification: 'identification',
    identify: 'identification',
    'short-answer': 'identification',
    enumeration: 'enumeration-unordered',
    enumerate: 'enumeration-unordered',
    listing: 'enumeration-unordered',
    'list-all': 'enumeration-unordered',
    'enumeration-unordered': 'enumeration-unordered',
    'unordered-enumeration': 'enumeration-unordered',
    'enumeration-ordered': 'enumeration-ordered',
    'ordered-enumeration': 'enumeration-ordered',
    sequence: 'enumeration-ordered',
    'ordered-list': 'enumeration-ordered',
    steps: 'enumeration-ordered',
  };
  return aliases[key] ?? null;
}

function normalizeSkill(value: unknown): SkillFocus | null {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase().replace(/_/g, '-').replace(/\s+/g, '-');
  const aliases: Record<string, SkillFocus> = {
    memorization: 'memorization',
    memory: 'memorization',
    remember: 'memorization',
    remembering: 'memorization',
    recall: 'memorization',
    knowledge: 'memorization',
    understanding: 'understanding',
    comprehension: 'understanding',
    understand: 'understanding',
    explain: 'understanding',
    applying: 'applying',
    application: 'applying',
    apply: 'applying',
    analyzing: 'analyzing',
    analysis: 'analyzing',
    analyse: 'analyzing',
    analyze: 'analyzing',
    evaluating: 'evaluating',
    evaluation: 'evaluating',
    evaluate: 'evaluating',
    judge: 'evaluating',
    critique: 'evaluating',
  };
  return aliases[key] ?? null;
}

function normalizeAnswer(value: unknown, optionCount: number): number {
  if (typeof value === 'number' && Number.isInteger(value)) {
    if (value >= 0 && value < optionCount) return value;
    if (value >= 1 && value <= optionCount) return value - 1;
    return -1;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^[A-Za-z]$/.test(trimmed)) {
      const index = trimmed.toUpperCase().charCodeAt(0) - 65;
      return index >= 0 && index < optionCount ? index : -1;
    }
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isNaN(parsed) ? -1 : normalizeAnswer(parsed, optionCount);
  }
  return -1;
}

function textOptions(entry: Record<string, unknown>): string[] {
  const rawOptions = Array.isArray(entry.options)
    ? entry.options
    : Array.isArray(entry.choices)
      ? entry.choices
      : [];
  return rawOptions
    .filter((option): option is string => typeof option === 'string' && option.trim().length > 0)
    .map((option) => option.trim().replace(/\*\*/g, ''));
}

function firstText(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (Array.isArray(value)) {
      const parts = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
      if (parts.length > 0) return parts.map((part) => part.trim()).join('; ');
    }
  }
  return '';
}

function parseTrueFalseAnswer(entry: Record<string, unknown>, options: string[]): number {
  const raw = entry.answer ?? entry.correct;
  if (typeof raw === 'boolean') return raw ? 0 : 1;

  if (typeof raw === 'string') {
    const text = raw.trim().toLowerCase();
    if (['true', 'yes', 'y'].includes(text)) return 0;
    if (['false', 'no', 'n'].includes(text)) return 1;
    if (/^[a-z]$/.test(text)) {
      return parseTrueFalseAnswer({ ...entry, answer: text.toUpperCase().charCodeAt(0) - 65 }, options);
    }
    const parsed = Number.parseInt(text, 10);
    if (!Number.isNaN(parsed)) return parseTrueFalseAnswer({ ...entry, answer: parsed }, options);
    return -1;
  }

  if (typeof raw === 'number' && Number.isInteger(raw)) {
    if (options.length >= 2) {
      const index = normalizeAnswer(raw, options.length);
      if (index < 0) return -1;
      const chosen = options[index].trim().toLowerCase();
      if (chosen === 'true' || chosen === 'yes') return 0;
      if (chosen === 'false' || chosen === 'no') return 1;
      return -1;
    }
    return normalizeAnswer(raw, 2);
  }

  return -1;
}

function parseMultipleAnswers(entry: Record<string, unknown>, options: string[]): number[] {
  const raw = entry.answers ?? entry.correctAnswers ?? entry.correct ?? entry.answer;
  if (Array.isArray(raw) && raw.every((value) => typeof value === 'boolean')) {
    return raw
      .map((value, index) => (value ? index : -1))
      .filter((index) => index >= 0 && index < options.length);
  }
  const list = Array.isArray(raw) ? raw : [raw];
  const normalized = list
    .map((value) => normalizeAnswer(value, options.length))
    .filter((index) => index >= 0);
  return [...new Set(normalized)].sort((a, b) => a - b);
}

function inferQuestionType(entry: Record<string, unknown>, options: string[]): QuestionType | null {
  if (typeof entry.answer === 'boolean' || typeof entry.correct === 'boolean') return 'true-false';

  const lowered = options.map((option) => option.trim().toLowerCase());
  if (
    lowered.length === 2 &&
    lowered.every((option) => ['true', 'false', 'yes', 'no'].includes(option))
  ) {
    return 'true-false';
  }

  if (
    options.length >= 2 &&
    firstText(entry.scenario, entry.situation, entry.context)
  ) {
    return 'situational';
  }

  if (
    Array.isArray(entry.answers) ||
    Array.isArray(entry.correctAnswers) ||
    (Array.isArray(entry.answer) && entry.answer.length > 1)
  ) {
    return 'multiple-selection';
  }

  if (options.length === 0) {
    if (
      Array.isArray(entry.items) ||
      (Array.isArray(entry.answer) && entry.answer.some((value) => typeof value === 'string'))
    ) {
      return 'enumeration-unordered';
    }
    if (firstText(entry.term, entry.identified)) return 'identification';
    if (firstText(entry.expectedAnswer, entry.referenceAnswer, entry.keyPoints, entry.answer)) {
      return 'explanation';
    }
  }

  return options.length >= 2 ? 'multiple-choice' : null;
}

function salvageQuestionObjects(raw: string): unknown[] {
  const questionsIndex = raw.indexOf('"questions"');
  const bracket = raw.indexOf('[', questionsIndex >= 0 ? questionsIndex : 0);
  if (bracket < 0) return [];

  const items: unknown[] = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let objectStart = -1;

  for (let index = bracket + 1; index < raw.length; index++) {
    const char = raw[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') {
      if (depth === 0) objectStart = index;
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0 && objectStart >= 0) {
        try {
          items.push(JSON.parse(raw.slice(objectStart, index + 1)));
        } catch {
          // Skip an individual broken object, keep the rest.
        }
        objectStart = -1;
      }
    } else if (char === ']' && depth === 0) {
      break;
    }
  }

  return items;
}

function pageReference(value: unknown, pageCount: number): number | undefined {
  const parsed =
    typeof value === 'string'
      ? Number.parseInt(value.match(/\d+/)?.[0] ?? '', 10)
      : value;
  if (typeof parsed !== 'number' || !Number.isInteger(parsed)) return undefined;
  return parsed >= 1 && parsed <= pageCount ? parsed : undefined;
}

function parseQuestions(
  raw: string,
  wanted: number,
  selectedTypes: QuestionType[],
  pageCount: number,
  skillFocus: SkillFocus | 'mix'
): QuizQuestion[] {
  const parsed = parseJsonObject(raw);
  const candidate = parsed as { questions?: unknown } | unknown[] | null;
  const parsedList = Array.isArray(candidate) ? candidate : candidate?.questions;
  const list = Array.isArray(parsedList) ? parsedList : salvageQuestionObjects(raw);
  if (list.length === 0) return [];

  const valid: QuizQuestion[] = [];
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue;
    const entry = item as Record<string, unknown>;
    const question = typeof entry.question === 'string' ? entry.question.trim() : '';
    const options = textOptions(entry);
    const type = normalizeQuestionType(entry.type) ?? inferQuestionType(entry, options);
    if (!type || !selectedTypes.includes(type)) continue;
    if (!question && type !== 'situational') continue;
    const rationale = firstText(entry.rationale, entry.why, entry.reasoning);
    const page = pageReference(entry.page ?? entry.sourcePage ?? entry.pageNumber, pageCount);
    const skill = normalizeSkill(entry.skill ?? entry.skillFocus ?? entry.bloom ?? entry.cognitiveLevel);
    const before = valid.length;

    if (
      type === 'explanation' ||
      type === 'identification' ||
      type === 'enumeration-ordered' ||
      type === 'enumeration-unordered'
    ) {
      const expectedAnswer = firstText(
        entry.expectedAnswer,
        entry.referenceAnswer,
        entry.answer,
        entry.keyPoints,
        entry.expected,
        entry.items
      );
      if (!expectedAnswer) continue;
      valid.push({ type, question, expectedAnswer, ...(page ? { page } : {}) });
    } else if (type === 'true-false') {
      const answer = parseTrueFalseAnswer(entry, options);
      if (answer < 0) continue;
      valid.push({
        type,
        question,
        options: ['True', 'False'],
        answer,
        ...(rationale ? { rationale } : {}),
        ...(page ? { page } : {}),
      });
    } else if (type === 'situational') {
      const scenario = firstText(entry.scenario, entry.situation, entry.context);
      const answer = normalizeAnswer(entry.answer ?? entry.correct, options.length);
      if (!scenario || options.length < 2 || answer < 0) continue;
      valid.push({
        type,
        scenario,
        question: question || 'What is the best action in this situation?',
        options,
        answer,
        ...(rationale ? { rationale } : {}),
        ...(page ? { page } : {}),
      });
    } else if (type === 'multiple-selection') {
      const answers = parseMultipleAnswers(entry, options);
      if (!question || options.length < 2 || answers.length < 1) continue;
      valid.push({
        type,
        question,
        options,
        answers,
        ...(rationale ? { rationale } : {}),
        ...(page ? { page } : {}),
      });
    } else {
      const answer = normalizeAnswer(entry.answer ?? entry.correct, options.length);
      if (options.length < 2 || answer < 0) continue;
      valid.push({
        type,
        question,
        options,
        answer,
        ...(rationale ? { rationale } : {}),
        ...(page ? { page } : {}),
      });
    }

    if (valid.length > before) {
      const added = valid[valid.length - 1];
      added.skill =
        skillFocus === 'mix'
          ? (skill ?? FALLBACK_SKILL[added.type])
          : skillFocus;
    }

    if (valid.length === wanted) break;
  }
  return valid;
}

function distributeQuestions(count: number, types: QuestionType[]): { type: QuestionType; count: number }[] {
  const base = Math.floor(count / types.length);
  const remainder = count % types.length;
  return types
    .map((type, index) => ({ type, count: base + (index < remainder ? 1 : 0) }))
    .filter((entry) => entry.count > 0);
}

function shuffle<T>(items: T[]): T[] {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index--) {
    const swap = Math.floor(Math.random() * (index + 1));
    [copy[index], copy[swap]] = [copy[swap], copy[index]];
  }
  return copy;
}

function randomizeQuestions(questions: QuizQuestion[]): QuizQuestion[] {
  return shuffle(questions).map((question) => {
    switch (question.type) {
      case 'multiple-choice':
      case 'situational': {
        const order = shuffle(question.options.map((_, index) => index));
        return {
          ...question,
          options: order.map((index) => question.options[index]),
          answer: order.indexOf(question.answer),
        };
      }
      case 'multiple-selection': {
        const order = shuffle(question.options.map((_, index) => index));
        return {
          ...question,
          options: order.map((index) => question.options[index]),
          answers: question.answers
            .map((answer) => order.indexOf(answer))
            .filter((answer) => answer >= 0)
            .sort((a, b) => a - b),
        };
      }
      default:
        return question;
    }
  });
}

export const quizRoute: Route = async (request, env) => {
  const url = new URL(request.url);
  if (url.pathname !== '/api/tools/quiz/generate' || request.method !== 'POST') return null;

  if (!env.GEMINI_API_KEY) {
    return error('Quiz model is not configured', 503);
  }

  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (!(await checkRateLimit(env.DB, ip, 'quiz:POST'))) {
    return error('Rate limit exceeded', 429);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return error('Request body must be valid JSON', 400);
  }

  const payload = (body ?? {}) as Record<string, unknown>;
  const text = typeof payload.text === 'string' ? payload.text.trim() : '';
  if (text.length < MIN_TEXT) {
    return error(`Field 'text' must be at least ${MIN_TEXT} characters`, 400);
  }

  const rawPages = payload.pages;
  const pageTexts = Array.isArray(rawPages)
    ? rawPages
        .slice(0, MAX_PAGES)
        .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
    : [];
  const hasPages = pageTexts.some((entry) => entry.length > 0);
  const pageCount = hasPages ? pageTexts.length : 0;

  let document: string;
  if (hasPages) {
    const blocks: string[] = [];
    let length = 0;
    for (let index = 0; index < pageTexts.length; index++) {
      const block = `[Page ${index + 1}]\n${pageTexts[index]}`;
      if (length + block.length > MAX_TEXT) break;
      blocks.push(block);
      length += block.length + 2;
    }
    document = blocks.join('\n\n');
  } else {
    document = text.slice(0, MAX_TEXT);
  }

  const rawCount = payload.count;
  if (
    rawCount !== undefined &&
    (typeof rawCount !== 'number' ||
      !Number.isInteger(rawCount) ||
      rawCount < MIN_QUESTIONS ||
      rawCount > MAX_QUESTIONS)
  ) {
    return error(
      `Field 'count' must be an integer between ${MIN_QUESTIONS} and ${MAX_QUESTIONS}`,
      400,
    );
  }
  const questionCount = typeof rawCount === 'number' ? rawCount : DEFAULT_QUESTIONS;

  const autoTypes = payload.autoTypes === true;
  let selectedTypes: QuestionType[] = ['multiple-choice'];
  if (autoTypes) {
    selectedTypes = [...QUESTION_TYPES];
  } else if (payload.types !== undefined) {
    if (!Array.isArray(payload.types) || payload.types.length === 0) {
      return error(`Field 'types' must select at least one question type`, 400);
    }
    const normalized = payload.types.map(normalizeQuestionType);
    if (normalized.some((type) => type === null)) {
      return error(`Field 'types' contains an unsupported question type`, 400);
    }
    selectedTypes = [...new Set(normalized.filter((type): type is QuestionType => type !== null))];
  }

  const rawDifficulty = payload.difficulty;
  if (
    rawDifficulty !== undefined &&
    (typeof rawDifficulty !== 'string' ||
      !['easy', 'medium', 'hard', 'mixed'].includes(rawDifficulty.toLowerCase()))
  ) {
    return error(`Field 'difficulty' must be easy, medium or hard`, 400);
  }
  const difficulty =
    typeof rawDifficulty === 'string' ? rawDifficulty.toLowerCase() : 'medium';
  const skillFocus: SkillFocus | 'mix' = normalizeSkill(payload.skillFocus) ?? 'mix';
  const allowOutsideContent = payload.allowOutsideContent === true;
  const highlightKeywords = payload.highlightKeywords === true;
  const instructions =
    typeof payload.instructions === 'string'
      ? payload.instructions.trim().slice(0, MAX_INSTRUCTIONS)
      : '';

  const distribution = distributeQuestions(questionCount, selectedTypes);
  const typeInstructions = autoTypes
    ? [
        `- Choose the most appropriate question types for this document from: ${QUESTION_TYPES.map((type) => QUESTION_TYPE_LABELS[type]).join(', ')}.`,
        '- Match each type to what the content supports, for example definitions for identification, processes for ordered enumeration, comparisons for multiple choice, and applied decisions for situational.',
        '- Use a variety of types when the document covers different kinds of material.',
      ]
    : [
        `- Prefer these question types, roughly in this proportion: ${distribution.map((entry) => `${QUESTION_TYPE_LABELS[entry.type]} (${entry.count})`).join(', ')}.`,
        '- Adapt to the content: if a preferred type does not fit the document (for example there is nothing to enumerate), skip it and give its questions to another preferred type instead. Never force a type the content cannot support.',
      ];
  const modelName = env.GEMINI_QUIZ_MODEL || DEFAULT_MODEL;
  const genAI = new GoogleGenerativeAI(env.GEMINI_API_KEY);
  const generationConfig = { temperature: 0.4, maxOutputTokens: 16384 };
  const jsonModel = genAI.getGenerativeModel({
    model: modelName,
    generationConfig: { ...generationConfig, responseMimeType: 'application/json' },
  });
  const plainModel = genAI.getGenerativeModel({
    model: modelName,
    generationConfig,
  });

  const shapeExamples: string[] = [];
  if (selectedTypes.includes('multiple-choice')) {
    shapeExamples.push('{"type":"multiple-choice","question":"...","options":["...","...","...","..."],"answer":0,"rationale":"...","page":1}');
  }
  if (selectedTypes.includes('true-false')) {
    shapeExamples.push('{"type":"true-false","question":"...","answer":true,"rationale":"...","page":1}');
  }
  if (selectedTypes.includes('situational')) {
    shapeExamples.push('{"type":"situational","scenario":"...","question":"What is the best action?","options":["...","...","...","..."],"answer":0,"rationale":"...","page":1}');
  }
  if (selectedTypes.includes('multiple-selection')) {
    shapeExamples.push('{"type":"multiple-selection","question":"Which of the following are correct? Select all that apply.","options":["...","...","...","...","..."],"answers":[0,2],"rationale":"...","page":1}');
  }
  if (selectedTypes.includes('identification')) {
    shapeExamples.push('{"type":"identification","question":"Identify the term described: ...","expectedAnswer":"...","page":1}');
  }
  if (selectedTypes.includes('enumeration-ordered')) {
    shapeExamples.push('{"type":"enumeration-ordered","question":"List, in order, the steps ...","expectedAnswer":"first step; second step; third step","page":1}');
  }
  if (selectedTypes.includes('enumeration-unordered')) {
    shapeExamples.push('{"type":"enumeration-unordered","question":"List all ... mentioned in the text.","expectedAnswer":"first item; second item; third item","page":1}');
  }
  if (selectedTypes.includes('explanation')) {
    shapeExamples.push('{"type":"explanation","question":"...","expectedAnswer":"...","page":1}');
  }

  const prompt = [
    'You write quizzes from document text. Respond with JSON only, no commentary.',
    '',
    `Create exactly ${questionCount} questions in total from the document text below.`,
    ...typeInstructions,
    'Rules:',
    '- Every question must be answerable from the text alone.',
    '- Cover different parts of the text and vary the difficulty.',
    '- Never repeat the same fact in two questions.',
    '- Keep options and expected answers short.',
    '- Include a short "rationale" (one sentence) on every question explaining why the correct answer is right.',
    hasPages
      ? '- The document is split into numbered pages, each starting with a "[Page N]" marker.'
      : '',
    hasPages
      ? '- Set "page" on every question to the page number where the answer is found, using the marker number.'
      : '',
    `- Target difficulty: ${difficulty}.`,
    ...(DIFFICULTY_CRITERIA[difficulty] ?? []),
    difficulty === 'mixed'
      ? '- Mix the difficulties: about a third easy, a third medium, and a third hard, with at least one of each, and apply the same criteria as the single levels.'
      : '- Apply the difficulty consistently to every question type and still keep every answer verifiable from the text.',
    skillFocus === 'mix'
      ? '- Vary the cognitive demand across all levels: memorization, understanding, applying, analyzing, and evaluating. Set "skill" on every question to the level it actually targets.'
      : `- Every question must target the ${SKILL_LABELS[skillFocus]} level. Set "skill" to "${skillFocus}" on every question.`,
    allowOutsideContent
      ? '- You may include questions that connect the text to closely related outside knowledge, as long as each question is clearly connected to the document.'
      : '- Use only facts stated in the text. Do not add outside knowledge.',
    '- Question text and expected answers may use simple Markdown: **bold**, *italic*, `inline code`, and short lists. Options must stay plain text.',
    highlightKeywords
      ? '- Wrap 1 to 3 key terms per question in **double asterisks**, always at least one when the question has a clear keyword, in the question text and in the scenario of situational questions, but never in the options, so the interface can highlight them consistently.'
      : '- Do not use bold for emphasis.',
    '- Never give hints or highlights on the answers: no bold, italics or markdown in the options, no "all of the above" tricks, and keep every option similar in length and tone so the correct one is not obvious.',
    '- Multiple-choice questions need 4 options with exactly one correct answer.',
    '- True-false questions are statements with a boolean answer, no options.',
    '- Situational questions present a realistic scenario from the text and ask for the best action, with 4 action options and exactly one best answer.',
    '- Multiple-selection questions ask to select all that apply, have 5 options, and at least two correct answers listed in the answers array.',
    '- Explanation questions ask the student to explain something in their own words, and expectedAnswer is the concise correct answer or key points.',
    '- Identification questions describe a term, person, or concept and expect a single short term as expectedAnswer.',
    '- Enumeration questions ask the student to list items, and expectedAnswer must contain every required item separated by semicolons. Ordered enumeration requires the exact sequence (steps, stages, chronology) and its expectedAnswer must be in that order; unordered enumeration accepts any order and must say so in the question. Ask for at most 20 items and never list more than 20 in expectedAnswer.',
    ...(instructions
      ? [
          '',
          `Additional request from the student: ${instructions}`,
          'Follow the additional request when it does not conflict with the rules above.',
        ]
      : []),
    '',
    'Respond with JSON only, in this shape:',
    '{"questions":[' + shapeExamples.join(',') + ']}',
    `Set "type" on every question to one of: ${selectedTypes.join(', ')}.`,
    '"answer" for multiple-choice is the zero-based index of the correct option.',
    '',
    'Document text:',
    document,
  ].join('\n');

  let questions: QuizQuestion[] = [];
  let usedModel = modelName;
  const fallbackModel = env.GEMINI_QUIZ_FALLBACK_MODEL || DEFAULT_FALLBACK_MODEL;
  const modelsToTry = [...new Set([modelName, fallbackModel])];

  const estimatedInputTokens = Math.ceil(prompt.length / 4);
  const reservedOutputTokens = questionCount * OUTPUT_TOKENS_PER_QUESTION;
  const eligibleModels = modelsToTry.filter((candidate) => {
    const limit = MODEL_INPUT_LIMITS[candidate] ?? DEFAULT_INPUT_LIMIT;
    return estimatedInputTokens + reservedOutputTokens <= limit;
  });
  if (eligibleModels.length === 0) {
    return error(
      `This request needs about ${estimatedInputTokens + reservedOutputTokens} tokens, which exceeds the limit of every available model. Shorten the document or lower the question count.`,
      400
    );
  }

  for (const candidate of eligibleModels) {
    if (questions.length > 0) break;

    for (let attempt = 0; attempt < 2 && questions.length === 0; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      }
      try {
        const candidateModel = genAI.getGenerativeModel({
          model: candidate,
          generationConfig:
            attempt === 0
              ? { ...generationConfig, responseMimeType: 'application/json' }
              : generationConfig,
        });
        const result = await candidateModel.generateContent(
          attempt === 0
            ? prompt
            : `${prompt}\n\nYour previous reply could not be parsed. Reply with the JSON object only, no prose and no code fences.`
        );
        const raw = result.response.text();
        questions = parseQuestions(raw, questionCount, QUESTION_TYPES, pageCount, skillFocus);
        if (questions.length > 0) {
          usedModel = candidate;
        } else {
          console.error(`[quiz] ${candidate} attempt ${attempt + 1}: no valid questions in: ${raw.slice(0, 300)}`);
        }
      } catch (err: unknown) {
        console.error(`[quiz] ${candidate} attempt ${attempt + 1} failed: ${messageOf(err).slice(0, 300)}`);
      }
    }
  }

  if (questions.length === 0) {
    return error('The model returned no valid questions', 502);
  }

  return json({ questions: randomizeQuestions(questions), model: usedModel });
};
