import { assets } from 'hotel-pulse-assets';
import { handlePresentationApi, hasSitesIdentity, verifyAdmin } from '../server/api.mjs';

const csp = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; object-src 'none'; form-action 'none'; base-uri 'none'";
const secureHeaders = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' };
const protectedHeaders = { ...secureHeaders, 'Cache-Control': 'private, no-store', 'X-Frame-Options': 'DENY' };

function assetResponse(request, name, admin = false) {
  const asset = assets.get(name);
  if (!asset) return new Response('Not found', { status: 404, headers: secureHeaders });

  const headers = new Headers(admin ? protectedHeaders : secureHeaders);
  headers.set('Content-Type', asset.type);
  if (!admin) headers.set('Cache-Control', name.endsWith('.html') ? 'no-store' : 'no-cache');
  if (name.endsWith('.html')) {
    headers.set('Content-Security-Policy', admin ? `${csp}; frame-ancestors 'none'` : csp);
  }
  return new Response(request.method === 'HEAD' ? null : asset.content, { headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) return handlePresentationApi(request, env);
    if (!['GET', 'HEAD'].includes(request.method)) {
      return new Response('Method not allowed', { status: 405, headers: { ...secureHeaders, Allow: 'GET, HEAD' } });
    }

    if (url.pathname === '/') return assetResponse(request, 'index.html');
    if (url.pathname === '/admin' || url.pathname === '/admin/') {
      if (!hasSitesIdentity(request)) {
        const returnTo = `/admin${url.search}`;
        return new Response(null, {
          status: 302,
          headers: { ...protectedHeaders, Location: `/signin-with-chatgpt?return_to=${encodeURIComponent(returnTo)}` },
        });
      }
      if (!verifyAdmin(request, env)) return new Response('このページは運営者専用です。', { status: 403, headers: protectedHeaders });
      return assetResponse(request, 'admin.html', true);
    }

    const assetName = url.pathname.slice(1);
    if (assetName.endsWith('.html')) return new Response('Not found', { status: 404, headers: secureHeaders });
    return assetResponse(request, assetName);
  },
};
