// 運営の判定の共通の部品（ops/judge/lib.ts）のうち、DB の要らない部分の試験：後片付けの失敗を残す・同じチームの判定を重ねない鍵。
//   node --test ops/test/judge-lib.test.ts
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  acquireLock, type Booked, cancel, Cleanup, type Ctx, Judge, JUDGE_INQUIRY_DOMAIN, liveCtx, memoryLedger, outDir, readLogin, RELOGIN_BEFORE_MS,
} from '../judge/lib.ts';
import { JUDGE_INQUIRY_DOMAIN as P3_JUDGE_DOMAIN } from '../watch/src/p3.ts';
import { redact, UiChanged, uiChangedMarker } from '../judge/ui.ts';

test('画面が変わった（12/11 決定）：目印が見つからないと環境の不調を見分ける・SKIP に理由の種類が付く・記録からパスワードとトークンを除く', () => {
  // 見分け：UiChanged と要素の待ちの時間切れ＝画面が変わった。ページの読み込みの時間切れ・ほかの例外＝環境（null）
  assert.equal(uiChangedMarker(new UiChanged('検索結果のカード')), '検索結果のカード');
  const t = (message: string) => Object.assign(new Error(message), { name: 'TimeoutError' });
  assert.equal(uiChangedMarker(t('page.click: Timeout 30000ms exceeded.\nCall log:\n  - waiting for locator(\'.inv-editor button[type=submit]\')\n')), '.inv-editor button[type=submit]');
  assert.equal(uiChangedMarker(t('page.goto: Timeout 30000ms exceeded.\nCall log:\n  - navigating to "http://x/", waiting until "load"\n')), null);
  assert.equal(uiChangedMarker(new Error('画面の POST /api/reservations が 503（環境の不調）')), null);
  // Judge：uiChanged は NG があっても SKIP（不合格にしない）・skipKind ui_changed・写真の置き場を evidence に。ほかの SKIP は env
  const j = new Judge('biz-01');
  j.ok(false, '見出しが違う');
  j.uiChanged('検索結果のカード', ['ops/.out/judge/team1/biz-01/t/screen.png']);
  const r = j.result();
  assert.equal(r.verdict, 'SKIP');
  assert.equal(r.skipKind, 'ui_changed');
  assert.deepEqual(r.evidence, ['ops/.out/judge/team1/biz-01/t/screen.png']);
  assert.match(r.notes.join(), /判定不能 画面が変わって目印が見つからない：検索結果のカード。写真と記録: ops\/\.out\/judge\/team1\/biz-01\/t\/screen\.png/);
  const e = new Judge('biz-02'); e.voidIf(true, '途中で止まった');
  assert.equal(e.result().skipKind, 'env');
  const p = new Judge('biz-03'); p.ok(true, 'x');
  assert.equal(p.result().skipKind, undefined, '合格に理由の種類は付けない');
  // 記録に残さない：知っているパスワード・JWT・Bearer・token= の値・入力欄の値・長い英数字
  const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJqdWRnZS1ocSJ9.c2lnbmF0dXJlLXNpZ25hdHVyZQ';
  const out = redact(`<input type="password" value="Pw-secret-123"><p>Pw-secret-123</p> Bearer abcdefghijklmnop ${jwt} ?access_token=zzz&x=1 <textarea>メモ</textarea> ${'a'.repeat(48)}`, ['Pw-secret-123']);
  for (const bad of ['Pw-secret-123', jwt, 'abcdefghijklmnop', 'zzz', 'メモ', 'a'.repeat(48)]) assert.ok(!out.includes(bad), `${bad} が残っている: ${out}`);
});

const fakeCtx = (status: number, body: unknown = {}): Ctx => ({
  api: () => async () => ({ status, body }),
  log: () => {},
  waitMs: 0,
  own: memoryLedger(),
});
const B: Booked = { code: 'R1', email: 'a@example.com', hotel: 'TP-NAHA', owner: 'POCKESTAY', totalAmount: 1, checkIn: '2027-03-25', checkOut: '2027-03-26' };

test('後片付け：取り消しが失敗の応答（false）・例外なら結果の cleanup に残る（合否は変えない）', async () => {
  const j = new Judge('t');
  const undo = new Cleanup();
  const ctx = fakeCtx(500);
  undo.add('予約の取り消し', () => cancel(ctx, B));
  undo.add('在庫を戻す', async () => { throw new Error('PUT 500'); });
  undo.add('成功', async () => true);
  j.ok(true, 'x');
  await undo.run(ctx, j);
  const r = j.result();
  assert.equal(r.verdict, 'PASS');
  assert.equal(r.cleanup?.length, 2);
  assert.match(r.cleanup![0]!, /在庫を戻す（PUT 500）/);
  assert.match(r.cleanup![1]!, /予約の取り消し（失敗の応答）/);
});

test('後片付け：全部できれば cleanup は無い・取り消し済みは成功', async () => {
  const j = new Judge('t');
  const undo = new Cleanup();
  const ctx = fakeCtx(409, { error: { code: 'already_cancelled' } });
  undo.add('予約の取り消し', () => cancel(ctx, B));
  await undo.run(ctx, j);
  assert.equal(j.result().cleanup, undefined);
});

test('鍵：2つ目は止まる・外すと取れる', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'judge-lock-'));
  try {
    const release = acquireLock(dir);
    assert.throws(() => acquireLock(dir), /同じチームの判定が流れている/);
    release();
    assert.equal(existsSync(path.join(dir, 'judge.lock')), false);
    acquireLock(dir)();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('鍵：この PC で pid が動いていない・時間が過ぎた・壊れた鍵は取り直す。別の PC の新しい鍵は止まる', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'judge-lock-'));
  const file = path.join(dir, 'judge.lock');
  try {
    // 動いていない pid
    writeFileSync(file, JSON.stringify({ pid: 2147483646, host: hostname(), at: new Date().toISOString() }));
    acquireLock(dir)();
    // 別の PC・新しい → 止まる
    writeFileSync(file, JSON.stringify({ pid: 1, host: 'other-pc', at: new Date().toISOString() }));
    assert.throws(() => acquireLock(dir), /other-pc/);
    // 別の PC でも、時間が過ぎていれば取り直す
    acquireLock(dir, { now: Date.now() + 4 * 3600_000 })();
    // 壊れた鍵
    writeFileSync(file, '{');
    const r = acquireLock(dir);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, process.pid);
    r();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- 審査用のログイン（ops/judge-logins.sh が書く login.json。運営用のクライアント＝秘密つき・トークン60分） ----
test('liveCtx：login.json の運営用クライアントと SECRET_HASH でログインし、切れる2分前より近ければログインし直す', async () => {
  const dir = outDir(`t-login-${process.pid % 100000}`);
  const team = path.basename(dir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'login.json'), JSON.stringify({
    base: 'http://judge.example',
    users: { HQ: 'judge-hq', VELTORIA: 'judge-veltoria', MIORA: 'judge-miora', POCKESTAY: 'judge-pockestay' },
    passwords: { HQ: 'Pw-hq-0001', VELTORIA: 'Pw-ve-0001', MIORA: 'Pw-mi-0001', POCKESTAY: 'Pw-po-0001' },
    clientId: 'opsclient', clientSecret: 'shh-secret',
  }));
  let now = Date.parse('2026-12-18T04:00:00Z');
  const realNow = Date.now, realFetch = globalThis.fetch;
  Date.now = () => now;
  const jwt = (exp: number) => `h.${Buffer.from(JSON.stringify({ exp: Math.floor(exp / 1000) })).toString('base64url')}.s${exp}`;
  const auths: { ClientId: string; AuthParameters: Record<string, string> }[] = [];
  const sent: string[] = [];
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/api/auth-config')) return new Response(JSON.stringify({ mode: 'cognito', region: 'ap-northeast-1', clientId: 'webclient' }));
    if (u.startsWith('https://cognito-idp.')) {
      auths.push(JSON.parse(String(init!.body)));
      return new Response(JSON.stringify({ AuthenticationResult: { AccessToken: jwt(now + 60 * 60_000) } }));
    }
    sent.push((init!.headers as Record<string, string>).authorization ?? '');
    return new Response('{}');
  }) as typeof fetch;
  try {
    const ctx = await liveCtx(team);
    await ctx.api('HQ')('GET', '/api/admin/me');
    assert.equal(auths.length, 1);
    assert.equal(auths[0]!.ClientId, 'opsclient', '運営用のクライアントを使っていない');
    assert.equal(auths[0]!.AuthParameters.USERNAME, 'judge-hq');
    assert.equal(auths[0]!.AuthParameters.SECRET_HASH, createHmac('sha256', 'shh-secret').update('judge-hqopsclient').digest('base64'));
    now += 50 * 60_000; // 残り10分：そのまま使う
    await ctx.api('HQ')('GET', '/api/admin/me');
    assert.equal(auths.length, 1);
    now += 10 * 60_000 - RELOGIN_BEFORE_MS + 1_000; // 残りが2分を切った：ログインし直す
    await ctx.api('HQ')('GET', '/api/admin/me');
    assert.equal(auths.length, 2);
    assert.notEqual(sent[2], sent[0]);
    await ctx.api('POCKESTAY')('GET', '/api/admin/me');
    assert.equal(auths[2]!.AuthParameters.USERNAME, 'judge-pockestay');
  } finally {
    Date.now = realNow; globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readLogin：clientId と clientSecret は両方そろえる・passwords が全部の役割にあれば共通の password は要らない', () => {
  const dir = outDir(`t-read-${process.pid % 100000}`);
  const team = path.basename(dir);
  mkdirSync(dir, { recursive: true });
  const all = { HQ: 'a', VELTORIA: 'b', MIORA: 'c', POCKESTAY: 'd' };
  const put = (o: unknown) => writeFileSync(path.join(dir, 'login.json'), JSON.stringify(o));
  try {
    put({ base: 'http://x', users: { HQ: 'judge-hq' }, passwords: all });
    assert.doesNotThrow(() => readLogin(team));
    put({ base: 'http://x', users: { HQ: 'judge-hq' }, passwords: { HQ: 'a' } });
    assert.throws(() => readLogin(team), /password が無い/);
    put({ base: 'http://x', users: { HQ: 'judge-hq' }, passwords: all, clientId: 'abc' });
    assert.throws(() => readLogin(team), /両方そろえる/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('判定のお問い合わせのドメインは、見張りの P3（個人情報の数え）が除くものと同じ', () => {
  assert.equal(JUDGE_INQUIRY_DOMAIN, P3_JUDGE_DOMAIN);
});
