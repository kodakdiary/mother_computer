// 運営専用（参加者に配らない）：配る画面（app/web/src/api.ts・admin/cognito.ts）の管理画面のトークンの自動延長を、偽物の Cognito・API で確かめる。
//   期限の1分前に送る前に取り直す・401 なら1回だけ取り直して送り直す・同時に呼ばれても1回だけ・
//   Cognito が断った（止められたユーザー・全端末サインアウト・期限切れ）ら取り直しをやめて 401 のまま＝画面がログインに戻す。
// 締め切り後のログインの凍結（docs/watch.md 13.・台帳 L-88）で、止めた参加者が延長で居座らないことの確かめ。
// 画面は Vite の SSR で読み込む（ブラウザは使わない）。使い方: npm ci --prefix app/web && node --test ops/test/web-refresh.test.ts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'app', 'web');
const req = createRequire(join(WEB, 'package.json'));
const { createServer } = await import(pathToFileURL(req.resolve('vite')).href) as typeof import('vite');
const server = await createServer({ root: WEB, logLevel: 'error', server: { middlewareMode: true, hmr: false }, appType: 'custom', optimizeDeps: { noDiscovery: true, include: [] } });
after(() => server.close());
const mod = await server.ssrLoadModule('/src/api.ts') as typeof import('../../app/web/src/api.ts');

// 偽物のブラウザの保存場所
const store = new Map<string, string>();
(globalThis as unknown as { sessionStorage: Storage }).sessionStorage = {
  getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(), key: () => null, length: 0,
};
const jwt = (expSec: number, tag: string) => `h.${Buffer.from(JSON.stringify({ exp: expSec, tag })).toString('base64url')}.s`;
const now = () => Math.floor(Date.now() / 1000);

// 偽物の Cognito（REFRESH_TOKEN_AUTH）と API。cognito: 'ok'＝新しいトークンを返す／それ以外＝その __type で断る
let cognito: 'ok' | string = 'ok';
let cognitoCalls = 0;
let apiCalls: string[] = [];
let validToken = '';
globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
  const u = String(url);
  if (u.startsWith('https://cognito-idp.')) {
    cognitoCalls++;
    const body = JSON.parse(String(init?.body)) as { AuthFlow: string; ClientId: string; AuthParameters: { REFRESH_TOKEN: string } };
    assert.equal(body.AuthFlow, 'REFRESH_TOKEN_AUTH');
    assert.equal(body.ClientId, 'webclient');
    assert.equal(body.AuthParameters.REFRESH_TOKEN, 'rt-1');
    await new Promise((r) => setTimeout(r, 20));
    if (cognito !== 'ok') return new Response(JSON.stringify({ __type: cognito, message: 'x' }), { status: 400 });
    validToken = jwt(now() + 600, `new${cognitoCalls}`);
    return new Response(JSON.stringify({ AuthenticationResult: { AccessToken: validToken, ExpiresIn: 600, TokenType: 'Bearer' } }), { status: 200 });
  }
  const auth = new Headers(init?.headers).get('authorization') ?? '';
  apiCalls.push(auth);
  if (auth !== `Bearer ${validToken}`) return new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'ログインが必要です' } }), { status: 401 });
  return new Response(JSON.stringify({ ok: true }), { status: 200 });
}) as typeof fetch;

function login(token: string, withRefresh = true) {
  store.clear(); cognito = 'ok'; cognitoCalls = 0; apiCalls = [];
  mod.adminToken.set(token);
  if (withRefresh) mod.adminToken.setRefresh({ region: 'ap-northeast-1', clientId: 'webclient', token: 'rt-1' });
}

test('期限まで1分を切ったら、送る前に取り直す（ログインし直さない）', async () => {
  const old = jwt(now() + 30, 'old');
  login(old); validToken = old;
  assert.deepEqual(await mod.api('/api/admin/me', { admin: true }), { ok: true });
  assert.equal(cognitoCalls, 1);
  assert.notEqual(mod.adminToken.get(), old);
  assert.equal(apiCalls.length, 1);
});

test('期限が先なら取り直さない', async () => {
  const t = jwt(now() + 500, 'fresh');
  login(t); validToken = t;
  await mod.api('/api/admin/me', { admin: true });
  assert.equal(cognitoCalls, 0);
});

test('401（時計のずれ等）なら1回だけ取り直して送り直す', async () => {
  const t = jwt(now() + 500, 'revoked-by-server');
  login(t); validToken = 'something-else';
  assert.deepEqual(await mod.api('/api/admin/me', { admin: true }), { ok: true });
  assert.equal(cognitoCalls, 1);
  assert.equal(apiCalls.length, 2);
});

for (const [type, why] of [
  ['NotAuthorizedException', '止められたユーザー（User is disabled）・全端末サインアウト後（Refresh Token has been revoked）・更新のトークンの期限切れ'],
]) {
  test(`Cognito が断ったら（${type}：${why}）取り直しをやめ、401 のまま（画面がログインに戻す）・何度も試さない`, async () => {
    const t = jwt(now() + 30, 'old');
    login(t); validToken = 'never'; cognito = type;
    await assert.rejects(mod.api('/api/admin/me', { admin: true }), (e: { status?: number }) => e.status === 401);
    assert.equal(cognitoCalls, 1, '取り直しは1回だけ（送る前に1回。断られた後の 401 では試さない）');
    assert.equal(store.has('tp-admin-refresh'), false, '断られた更新のトークンを持ち続けている');
    await assert.rejects(mod.api('/api/admin/me', { admin: true }), (e: { status?: number }) => e.status === 401);
    assert.equal(cognitoCalls, 1, '断られた後も Cognito に聞きに行っている');
  });
}

test('同時に何本送っても、取り直しは1回', async () => {
  const t = jwt(now() + 10, 'old');
  login(t); validToken = t;
  const r = await Promise.all([1, 2, 3, 4].map(() => mod.api('/api/admin/me', { admin: true })));
  assert.equal(r.length, 4);
  assert.equal(cognitoCalls, 1);
});

test('更新のトークンが無い（dev の固定トークン）なら Cognito を呼ばない', async () => {
  login('dev-fixed-token-1234567890', false); validToken = 'x';
  await assert.rejects(mod.api('/api/admin/me', { admin: true }), (e: { status?: number }) => e.status === 401);
  assert.equal(cognitoCalls, 0);
});

test('ログアウト（clear）で更新のトークンも消える', () => {
  login(jwt(now() + 500, 'a'));
  mod.adminToken.clear();
  assert.equal(store.size, 0);
});

test('お客様の API（admin でない）は取り直しも Authorization も付けない', async () => {
  login(jwt(now() + 10, 'old')); validToken = '';
  await assert.rejects(mod.api('/api/hotels'));
  assert.equal(cognitoCalls, 0);
  assert.equal(apiCalls[0], '');
});
