export interface Env {
  DB: D1Database;
  PDF_BUCKET?: R2Bucket;
  ADMIN_KEY?: string;
  GREETING?: string;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  GEMINI_VISION_MODEL?: string;
  GEMINI_QUIZ_MODEL?: string;
  GEMINI_QUIZ_FALLBACK_MODEL?: string;
  GEMINI_EXPLANATION_MODEL?: string;
  OPENROUTER_API_KEY?: string;
  OPENROUTER_VISION_MODEL?: string;
  PDF_UPLOAD_SECRET?: string;
  COMMUNITY_KEY?: string;
  ABLY_API_KEY?: string;
  TOOLS_API_SECRET?: string;
}

// A handler returns a Response if it handled the request, or null to fall
// through to the next handler in the dispatch chain.
export type Route = (request: Request, env: Env) => Promise<Response | null>;
