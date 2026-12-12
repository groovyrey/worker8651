export const ALLOWED_ORIGINS = [
  'https://groovyrey.github.io',
  'https://lccianhub.me',
  'https://www.lccianhub.me',
  'https://tools.lccianhub.me',
  'https://tools.groovyrey.tech',
  'https://criteria-crank-gentile.ngrok-free.dev',
];
export const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?$/;
export const PRIVATE_ORIGIN = /^https?:\/\/(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(:\d+)?$/;
export const CORS_METHODS = 'GET, POST, PUT, DELETE, OPTIONS';
export const CORS_HEADERS = 'Content-Type, X-Admin-Key';

// Rate limits: [max requests, window in seconds]
export const RATE_LIMITS: Record<string, [number, number]> = {
  'comments:POST': [3, 60],       // 3 comments per minute
  'admin:GET': [30, 60],          // 30 admin reads per minute
  'gemini:POST': [10, 60],        // 10 Gemini calls per minute
  'pdf:POST': [20, 60],           // 20 PDF vision calls per minute
  'pdf-queue:POST': [120, 60],    // 120 queue claim or release calls per minute
  'pdf-queue:GET': [300, 60],     // 300 queue polls per minute
  'pdf-upload:POST': [10, 60],    // 10 upload sign or complete calls per minute
  'pdf-upload:PUT': [10, 60],     // 10 direct uploads per minute
  'quiz:POST': [10, 60],          // 10 quiz generations per minute
  'stats:GET': [60, 60],          // 60 stats reads per minute
  'stats:POST': [30, 60],         // 30 stats writes per minute
  'saved:GET': [60, 60],          // 60 saved-file reads per minute
  'saved:POST': [10, 60],         // 10 saved-file writes per minute
  'saved:DELETE': [20, 60],       // 20 saved-file deletes per minute
  'saved:PATCH': [20, 60],        // 20 saved-file edits per minute
  'quiz-evaluate:POST': [30, 60], // 30 explanation evaluations per minute
  'community:GET': [60, 60],      // 60 community reads per minute
  'community:POST': [5, 60],      // 5 community posts per minute
  'community:DELETE': [10, 60],   // 10 community deletes per minute
  'community:REACT': [60, 60],    // 60 community reactions per minute
  'community:COMMENT': [10, 60],  // 10 community comments per minute
  'default:GET': [60, 60],        // 60 GET requests per minute
  'default:POST': [20, 60],       // 20 POST requests per minute
};
