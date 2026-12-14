// 入口のパスワード（infra/modules/app-env/edge-auth.js）の試験。CloudFront の外で、偽物の KVS を差して動かす
// 使い方: node ops/test/edge-auth-test.mjs
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import nodeCrypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(here, '../../infra/modules/app-env/edge-auth.js'), 'utf8');

// 本物と同じ置き換え（templatefile）と、import を差し替えられる形への変換
if (!src.includes("import cf from 'cloudfront';") || !src.includes("import crypto from 'crypto';")) {
  console.log('NG  edge-auth.js の import の形が想定と違う（試験の変換を直す）');
  process.exit(1);
}
if ((src.match(/\$\{/g) || []).length !== 2) {
  console.log('NG  edge-auth.js の templatefile の印が想定外');
  process.exit(1);
}
const body = src
  .replace("import cf from 'cloudfront';", '')
  .replace("import crypto from 'crypto';", '')
  .replace('${KVS_ID}', 'test-kvs-id');

let ok = 0, ng = 0;
const check = (name, cond) => { if (cond) { ok++; console.log(`OK  ${name}`); } else { ng++; console.log(`NG  ${name}`); } };

function load(kvsGet, contest = null, now = Date.now()) {
  const seen = [];
  const cf = { kvs: (id) => { seen.push(id); return { get: kvsGet }; } };
  const make = new Function('cf', 'crypto', 'Buffer', 'Date', `${body.replace('${CONTEST_TIMES}', JSON.stringify(contest))}\nreturn handler;`);
  return { handler: make(cf, nodeCrypto, Buffer, { now: () => now, parse: Date.parse }), seen };
}
const sha = (s) => createHash('sha256').update(s).digest('hex');
const basic = (u, p) => 'Basic ' + Buffer.from(`${u}:${p}`).toString('base64');
const ev = (uri, auth, method = 'GET') => ({ request: { uri, method, headers: auth === undefined ? {} : { authorization: { value: auth } } } });
const passed = (r) => r && r.uri !== undefined && r.statusCode === undefined;
const denied = (r) => r && r.statusCode === 401 && /^Basic /.test(r.headers['www-authenticate']?.value ?? '');

const good = sha('team6:Correct-Horse-1');
const { handler, seen } = load(async (k) => { if (k !== 'cred') throw new Error('no key'); return good; });

check('KVS の ID を templatefile の値で開く', seen[0] === 'test-kvs-id');
let r = await handler(ev('/', basic('team6', 'Correct-Horse-1')));
check('正しいユーザー名とパスワード → 通す', passed(r));
check('通すときは Basic をアプリへ渡さない', passed(r) && r.headers.authorization === undefined);
check('違うパスワード → 401', denied(await handler(ev('/', basic('team6', 'wrong')))));
check('違うユーザー名（別チーム）→ 401', denied(await handler(ev('/', basic('team5', 'Correct-Horse-1')))));
check('Authorization なし → 401', denied(await handler(ev('/'))));
check('Basic の形が壊れている（base64 でない）→ 401', denied(await handler(ev('/', 'Basic ***'))));
check('Basic の中に「:」がない → 401', denied(await handler(ev('/', 'Basic ' + Buffer.from('team6').toString('base64')))));
check('ユーザー名が空 → 401', denied(await handler(ev('/', basic('', 'Correct-Horse-1')))));
check('API（/api/hotels）も Basic が要る → 401', denied(await handler(ev('/api/hotels'))));
check('API（/api/hotels）に正しい Basic → 通す', passed(await handler(ev('/api/hotels', basic('team6', 'Correct-Horse-1')))));

r = await handler(ev('/api/admin/me', 'Bearer eyJ.abc.def'));
check('Bearer＋/api/admin/… → 通す（検証は API 側）', passed(r));
check('Bearer を通すときは Authorization を残す', passed(r) && r.headers.authorization?.value === 'Bearer eyJ.abc.def');
check('Bearer＋/api/admin → 通す', passed(await handler(ev('/api/admin', 'Bearer x'))));
check('Bearer＋/api/hotels（管理以外）→ 401', denied(await handler(ev('/api/hotels', 'Bearer x'))));
check('Bearer＋/admin（画面）→ 401', denied(await handler(ev('/admin', 'Bearer x'))));
check('Bearer＋/api/administrator（似た名前）→ 401', denied(await handler(ev('/api/administrator', 'Bearer x'))));
check('Bearer が空 → 401', denied(await handler(ev('/api/admin/me', 'Bearer '))));

const empty = load(async () => { throw new Error('key not found'); }).handler;
check('KVS に値が無い（読めない）→ 401', denied(await empty(ev('/', basic('team6', 'Correct-Horse-1')))));
const bad = load(async () => 'not-a-hash').handler;
check('KVS の値の形が違う → 401', denied(await bad(ev('/', basic('team6', 'Correct-Horse-1')))));
const blank = load(async () => '').handler;
check('KVS の値が空 → 401', denied(await blank(ev('/', basic('team6', 'Correct-Horse-1')))));

const schedule = JSON.parse(readFileSync(path.join(here, '../contest/schedule.json'), 'utf8'));
const contest = {
  start: schedule.participantStart, end: schedule.participantEnd,
  nightLocks: schedule.nights.slice(0, -1).map((night) => ({
    start: `${night}T${schedule.window.from}:00+09:00`, end: `${night}T${schedule.window.to}:00+09:00`,
  })),
};
const byTime = [
  ['2026-12-14T08:59:59+09:00', false], ['2026-12-14T09:00:00+09:00', true],
  ...[15, 16, 17].flatMap((day) => [
    [`2026-12-${day - 1}T23:59:59+09:00`, true], [`2026-12-${day}T00:00:00+09:00`, false],
    [`2026-12-${day}T02:59:59+09:00`, false], [`2026-12-${day}T03:00:00+09:00`, true],
  ]),
  ['2026-12-17T23:59:59+09:00', true], ['2026-12-18T00:00:00+09:00', false],
  ['2026-12-18T02:59:59+09:00', false], ['2026-12-18T03:00:00+09:00', false],
];
for (const [at, allowed] of byTime) {
  const { handler } = load(async () => good, contest, Date.parse(at));
  const requests = [ev('/api/admin/me', 'Bearer already-issued'), ev('/api/admin/inventory', 'Bearer x', 'PUT'),
    ev('/api/unknown-change', basic('team6', 'Correct-Horse-1'), 'POST')];
  const results = await Promise.all(requests.map((event) => handler(event)));
  const read = await handler(ev('/api/hotels', basic('team6', 'Correct-Horse-1')));
  const customer = await handler(ev('/api/reservations', basic('team6', 'Correct-Horse-1'), 'POST'));
  check(`${at} の閲覧・設定変更・既存トークンの境界`,
    results.every((r) => allowed ? passed(r) : r.statusCode === 403) && passed(read) && passed(customer));
}
const saleNight = load(async () => good, contest, Date.parse('2026-12-17T00:00:00+09:00')).handler;
const saleAuth = basic('team6', 'Correct-Horse-1');
for (const route of ['/api/reservations/lookup', '/api/reservations/cancel', '/api/reviews', '/api/inquiries']) {
  check(`公開販売中の第3夜も一般利用者の ${route} はアプリの判定へ渡す`, passed(await saleNight(ev(route, saleAuth, 'POST'))));
}
check('一般予約 API も Basic が必要', denied(await saleNight(ev('/api/reservations', '', 'POST'))));

console.log(`結果: OK ${ok} / NG ${ng}`);
process.exit(ng === 0 ? 0 : 1);
