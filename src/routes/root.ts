import type { Route } from '../types';
import { json } from '../utils/http';

export const rootRoute: Route = async (request) => {
  const url = new URL(request.url);
  if (url.pathname !== '/' || request.method !== 'GET') return null;

  return json({
    name: 'cfworker',
    description: 'Cloudflare Worker API written in TypeScript with D1 SQLite',
    runtime: 'workers (typescript)',
    endpoints: [
      '/',
      '/api/hello?name=Rey',
      '/api/time',
      '/api/echo (POST)',
      '/api/messages (GET, POST, DELETE)',
      '/api/groovyrey/comments (GET, POST, DELETE)',
      '/api/groovyrey/admin/comments (GET, admin-only)',
      '/api/groovyrey/gemini (POST, AI generation; optional system, temperature, json, maxTokens)',
      '/api/community/posts (GET, POST, DELETE; portal-authored posts)',
      '/api/community/posts/{id} (GET; single post)',
      '/api/community/posts/{id}/comments (GET, POST; nested comments)',
      '/api/community/comments/{id} (DELETE; authored comments)',
      '/api/community/comments/react (POST; toggle a comment reaction)',
      '/api/community/posts/react (POST; toggle a reaction)',
    ],
  });
};
