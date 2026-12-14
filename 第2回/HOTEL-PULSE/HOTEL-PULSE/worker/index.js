// The build inlines each asset into this module for the Sites Worker ESM runtime.
import page from '../public/index.html';
import stylesheet from '../public/style.css';
import app from 'hotel-pulse:browser-app';
import lobby from '../public/lobby.webp';
import { handleApi } from '../src/api.mjs';

const assets = new Map([
  ['/style.css', [stylesheet, 'text/css; charset=utf-8']],
  ['/app.js', [app, 'text/javascript; charset=utf-8']],
  ['/lobby.webp', [lobby, 'image/webp']],
]);
const securityHeaders = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'",
};

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith('/api/')) return handleApi(request, env);
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Not found', { status: 404 });
    }
    if (pathname === '/') {
      return new Response(request.method === 'HEAD' ? null : page, {
        headers: {
          ...securityHeaders,
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'private, no-store',
        },
      });
    }
    const asset = assets.get(pathname);
    if (asset) {
      const [body, type] = asset;
      return new Response(request.method === 'HEAD' ? null : body, {
        headers: { 'content-type': type, 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff' },
      });
    }
    return new Response('Not found', { status: 404 });
  },
};
