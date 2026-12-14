// Cognito ログイン：本物の検証部品（aws-jwt-verify）に、テスト用の鍵で作ったトークンを通す。
// 鍵はテストの中だけで作り、AWS には繋がない（公開鍵の一覧をあらかじめ渡しておく）
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { JwtExpiredError } from 'aws-jwt-verify/error';
import { createAdminCheck, createCognitoVerifier } from '../src/auth.ts';
import { type Config, loadConfig } from '../src/config.ts';
import { ADMIN, setup } from './helpers.ts';

const POOL = 'ap-northeast-1_TestPool1';
const CLIENT = 'testclient123';
const ISS = `https://cognito-idp.ap-northeast-1.amazonaws.com/${POOL}`;

const good = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
function jwt(claims: Record<string, unknown> = {}, key: KeyObject = good.privateKey, header: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64({ alg: 'RS256', kid: 'k1', typ: 'JWT', ...header });
  const p = b64({
    sub: 'u-1', iss: ISS, client_id: CLIENT, token_use: 'access', 'cognito:groups': ['staff'],
    username: 'staff1', scope: 'aws.cognito.signin.user.admin', iat: now, auth_time: now, exp: now + 600,
    ...claims,
  });
  return `${h}.${p}.${sign('sha256', Buffer.from(`${h}.${p}`), key).toString('base64url')}`;
}

function verifier() {
  const v = createCognitoVerifier(POOL, CLIENT);
  const jwk = good.publicKey.export({ format: 'jwk' });
  v.cacheJwks({ keys: [{ ...jwk, kid: 'k1', alg: 'RS256', use: 'sig' } as never] });
  return v;
}

const DEV = ADMIN || 'x'.repeat(32);
// 固定トークンをわざと持たせる（cognito では持っていても使わないことを確かめるため）
const cognitoConfig: Partial<Config> = { authMode: 'cognito', adminDevToken: DEV, cognitoUserPoolId: POOL, cognitoClientId: CLIENT };
const silent = { error: () => {} };

describe('Cognito のトークン確認', () => {
  const check = createAdminCheck({ ...cognitoConfig } as Config, silent, verifier());
  const rejects = (t: string) => assert.rejects(check(t), (e: { status?: number }) => e.status === 401);

  test('正しいアクセストークン（staff グループ）は通る', async () => {
    await check(jwt());
  });
  test('空・壊れたトークンは 401', async () => {
    await rejects('');
    await rejects('abc.def.ghi');
  });
  test('期限切れは 401', async () => rejects(jwt({ exp: Math.floor(Date.now() / 1000) - 60 })));
  test('別のアプリ（クライアント）向けは 401', async () => rejects(jwt({ client_id: 'someoneelse' })));
  test('別のユーザープール発行は 401', async () => rejects(jwt({ iss: 'https://cognito-idp.ap-northeast-1.amazonaws.com/ap-northeast-1_Other' })));
  test('ID トークンは 401（アクセストークンだけ受け付ける）', async () => rejects(jwt({ token_use: 'id', aud: CLIENT })));
  test('staff グループに入っていない人は 401', async () => {
    await rejects(jwt({ 'cognito:groups': ['guest'] }));
    await rejects(jwt({ 'cognito:groups': undefined }));
  });
  test('別の鍵で署名した偽造トークンは 401', async () => rejects(jwt({}, other.privateKey)));
  test('中身を書き換えたトークンは 401', async () => {
    const [h, , s] = jwt().split('.');
    await rejects(`${h}.${b64({ iss: ISS, client_id: CLIENT, token_use: 'access', 'cognito:groups': ['staff'], exp: 9999999999 })}.${s}`);
  });
  test('署名なし（alg=none）は 401', async () => {
    const [, p] = jwt().split('.');
    await rejects(`${b64({ alg: 'none', kid: 'k1' })}.${p}.`);
  });
  test('cognito のときは固定トークンでは入れない（設定に残っていても）', async () => rejects(DEV));
});

describe('検証失敗の記録', () => {
  test('鍵が取れない等のこちらの障害は記録し、期限切れ等の利用者側は記録しない', async () => {
    const logged: string[] = [];
    const log = { error: (_o: object, m: string) => { logged.push(m); } };
    const net = createAdminCheck({ ...cognitoConfig } as Config, log, { verify: async () => { throw new Error('ECONNRESET'); } } as never);
    await assert.rejects(net('t'), (e: { status?: number }) => e.status === 401);
    assert.equal(logged.length, 1);
    const exp = createAdminCheck({ ...cognitoConfig } as Config, log, { verify: async () => { throw new JwtExpiredError('expired', 0); } } as never);
    await assert.rejects(exp('t'), (e: { status?: number }) => e.status === 401);
    assert.equal(logged.length, 1);
  });
});

describe('cognito モードの API', () => {
  let t: Awaited<ReturnType<typeof setup>>;
  before(async () => {
    t = await setup({ config: cognitoConfig, adminCheck: createAdminCheck({ ...cognitoConfig } as Config, silent, verifier()) });
  });
  after(async () => t.close());

  const get = (auth?: string) =>
    t.app.inject({ method: 'GET', url: '/api/admin/reservations?hotel=TP-TOKYO&limit=1', headers: auth ? { authorization: auth } : {} });

  test('トークンなし・固定トークンは 401、正しいトークンは 200', async () => {
    assert.equal((await get()).statusCode, 401);
    assert.equal((await get(`Bearer ${DEV}`)).statusCode, 401);
    assert.equal((await get(`Bearer ${jwt()}`)).statusCode, 200);
  });

  test('画面向けのログイン設定は公開情報だけを返す', async () => {
    const r = await t.app.inject({ method: 'GET', url: '/api/auth-config' });
    assert.deepEqual(r.json(), { mode: 'cognito', region: 'ap-northeast-1', clientId: CLIENT });
  });
});

describe('cognito モードの API（確認を差し替えない本来の組み立て）', () => {
  let t: Awaited<ReturnType<typeof setup>>;
  before(async () => {
    t = await setup({ config: cognitoConfig }); // adminCheck を渡さない＝buildApp が config から作る
  });
  after(async () => t.close());

  test('固定トークン・トークンなし・偽造トークンは 401（鍵の取得前に弾く）', async () => {
    for (const auth of [undefined, `Bearer ${DEV}`, 'Bearer abc.def.ghi']) {
      const r = await t.app.inject({ method: 'GET', url: '/api/admin/dashboard?hotel=TP-TOKYO', headers: auth ? { authorization: auth } : {} });
      assert.equal(r.statusCode, 401, String(auth));
    }
  });
});

describe('cognito の起動設定', () => {
  const base = { REDIS_URL: 'redis://x', SQS_QUEUE_URL: 'http://x', DATABASE_URL: 'postgres://x/y', AUTH_MODE: 'cognito' };
  const withEnv = (env: Record<string, string>, fn: () => void) => {
    const saved = { ...process.env };
    try {
      for (const k of ['COGNITO_USER_POOL_ID', 'COGNITO_CLIENT_ID', 'ADMIN_DEV_TOKEN', 'NODE_ENV']) delete process.env[k];
      Object.assign(process.env, base, env);
      fn();
    } finally {
      process.env = saved;
    }
  };
  test('プール ID・クライアント ID が無い・形が違うと起動しない', () => {
    withEnv({}, () => assert.throws(() => loadConfig(), /COGNITO_USER_POOL_ID/));
    withEnv({ COGNITO_USER_POOL_ID: 'nope', COGNITO_CLIENT_ID: CLIENT }, () => assert.throws(() => loadConfig(), /COGNITO_USER_POOL_ID/));
    withEnv({ COGNITO_USER_POOL_ID: POOL }, () => assert.throws(() => loadConfig(), /COGNITO_CLIENT_ID/));
  });
  test('production でも起動でき、固定トークンが環境に残っていても持たない', () => {
    withEnv({ COGNITO_USER_POOL_ID: POOL, COGNITO_CLIENT_ID: CLIENT, NODE_ENV: 'production', ADMIN_DEV_TOKEN: 'x'.repeat(32) }, () => {
      const c = loadConfig();
      assert.equal(c.authMode, 'cognito');
      assert.equal(c.adminDevToken, undefined);
    });
  });
});

describe('同じプールの別のクライアント（COGNITO_EXTRA_CLIENT_IDS）', () => {
  test('並べたクライアントのトークンは通り、並べていないクライアントは断る', async () => {
    const v = createCognitoVerifier(POOL, [CLIENT, 'extraclient9'], ['staff', 'partner']);
    const jwk = good.publicKey.export({ format: 'jwk' });
    v.cacheJwks({ keys: [{ ...jwk, kid: 'k1', alg: 'RS256', use: 'sig' } as never] });
    const check = createAdminCheck({ ...cognitoConfig, cognitoExtraClientIds: ['extraclient9'] } as Config, silent, v);
    await check(jwt());
    await check(jwt({ client_id: 'extraclient9' }));
    await assert.rejects(check(jwt({ client_id: 'otherclient1' })), (e: { status?: number }) => e.status === 401);
  });
});
