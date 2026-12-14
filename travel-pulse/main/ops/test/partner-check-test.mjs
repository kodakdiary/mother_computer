// ops/partner-check.mjs の試験（12/9 GPT レビュー⑨）。AWS・本物の API には触らない。
// 偽物の API（node の http。入口・Cognito のログインを兼ねる）と偽物の aws（このファイルを --fake-aws で呼ぶ）で、
// 正しい環境なら合格し、「他社が 404 以外で断られる」「予約一覧の配列が無い・施設コードが無い・他社の予約が混ざる」
// 「予約を作れない」「入口とユーザープールが別の環境」は NG（終了コード 1）になることを確かめる。
// 使い方: node ops/test/partner-check-test.mjs
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '../..');

// ---- 偽物の aws（cognito-idp だけ）。プール tp-team6・アプリ client-team6 ----
if (process.argv[2] === '--fake-aws') {
  const a = process.argv.slice(3);
  const sub = a[1];
  const out = (o) => { process.stdout.write(JSON.stringify(o)); process.exit(0); };
  const user = a[a.indexOf('--username') + 1];
  const ops = { 'velt-test': 'VELTORIA', 'miora-test': 'MIORA' };
  if (sub === 'list-user-pools') out({ UserPools: [{ Name: 'tp-team6', Id: 'ap-northeast-1_team6' }, { Name: 'tp-team5', Id: 'ap-northeast-1_team5' }, { Name: 'tp-team60', Id: 'ap-northeast-1_x' }] });
  if (sub === 'list-user-pool-clients') out({ UserPoolClients: [{ ClientId: 'client-' + a[a.indexOf('--user-pool-id') + 1].split('_')[1] }] });
  if (sub === 'admin-list-groups-for-user') out({ Groups: [{ GroupName: 'partner' }, { GroupName: 'op-' + ops[user] }] });
  out({});
}

// ---- 偽物の API ----
const HOTELS = [{ code: 'V1', op: 'VELTORIA', rt: 1 }, { code: 'V2', op: 'VELTORIA', rt: 2 }, { code: 'M1', op: 'MIORA', rt: 3 }];
function fakeApi(mode) {
  const res = []; let n = 0; const inv = { 1: { total: 5, price: 100 }, 2: { total: 5, price: 100 }, 3: { total: 5, price: 100 } };
  const srv = http.createServer((req, rsp) => {
    let raw = ''; req.on('data', (c) => (raw += c)); req.on('end', () => {
      const send = (s, o) => { rsp.writeHead(s, { 'content-type': 'application/json' }); rsp.end(JSON.stringify(o)); };
      const nf = () => send(mode === 'other400' ? 400 : 404, { error: { code: mode === 'other400' ? 'bad_request' : 'not_found' } });
      const u = new URL(req.url, 'http://x'); const body = raw ? JSON.parse(raw) : {};
      if (req.headers['x-amz-target']) return send(200, { AuthenticationResult: { AccessToken: body.AuthParameters.USERNAME } });
      if (u.pathname === '/api/auth-config') return send(200, { mode: 'cognito', region: 'ap-northeast-1', clientId: mode === 'otherpool' ? 'client-team5' : 'client-team6' });
      if (u.pathname === '/api/hotels') return send(200, { hotels: HOTELS.map((h) => ({ code: h.code, roomTypes: [{ id: h.rt }] })) });
      if (req.method === 'POST' && u.pathname === '/api/reservations') {
        if (srv.onPost) srv.onPost();
        if (mode === 'nocreate') return send(409, { error: { code: 'sold_out' } });
        if (mode === 'netfail' && n >= 1) { req.socket.destroy(); return; }   // 1社目の予約は成立・2社目で通信が切れる
        const h = HOTELS.find((x) => x.rt === body.roomTypeId); const r = { code: 'R' + ++n, hotelCode: h.code, status: 'confirmed' }; res.push(r);
        return send(201, { reservation: r });
      }
      const op = { 'velt-test': 'VELTORIA', 'miora-test': 'MIORA' }[(req.headers.authorization || '').slice(7)];
      if (!op) return send(401, { error: { code: 'unauthorized' } });
      const mine = HOTELS.filter((h) => h.op === op).map((h) => h.code);
      const ownHotel = (c) => mine.includes(c); const ownRt = (id) => HOTELS.some((h) => h.rt === Number(id) && h.op === op);
      if (u.pathname === '/api/admin/me') return send(200, { role: 'partner', operator: op, partnerPortal: true, hotels: mine });
      if (u.pathname === '/api/admin/reservations') {
        const hq = u.searchParams.get('hotel');
        // 全施設まとめて（hotel=ALL）：allmode は自社分だけ返す（参加者が作り直した形＝注意だけ）、allleak は他社分も返す（NG）
        if (hq === 'ALL' && mode === 'allmode') return send(200, { reservations: res.filter((r) => ownHotel(r.hotelCode)) });
        if (hq === 'ALL' && mode === 'allleak') return send(200, { reservations: res });
        if (!ownHotel(hq)) return nf();
        let list = mode === 'leak' ? res : res.filter((r) => r.hotelCode === hq);
        if (mode === 'noarray') return send(200, {});
        if (mode === 'nohotelcode') list = list.map(({ hotelCode, ...r }) => r);
        return send(200, { reservations: list });
      }
      const cm = u.pathname.match(/^\/api\/admin\/reservations\/(\w+)\/cancel$/);
      if (cm) {
        const r = res.find((x) => x.code === cm[1]);
        if (!r || !ownHotel(r.hotelCode)) return nf();
        if (r.status === 'cancelled') return send(409, { error: { code: 'already_cancelled' } });
        r.status = 'cancelled'; return send(200, { reservation: r });
      }
      if (u.pathname === '/api/admin/dashboard' || u.pathname === '/api/admin/reviews') return ownHotel(u.searchParams.get('hotel')) ? send(200, {}) : nf();
      if (u.pathname === '/api/admin/inventory' && req.method === 'GET') {
        const id = u.searchParams.get('roomTypeId'); return ownRt(id) ? send(200, { inventory: [{ date: 'd', ...inv[id] }] }) : nf();
      }
      if (u.pathname === '/api/admin/inventory' && req.method === 'PUT') {
        if (!ownRt(body.roomTypeId)) return nf();
        inv[body.roomTypeId] = { total: body.total, price: body.price }; return send(200, { inventory: {} });
      }
      send(404, { error: { code: 'not_found' } });
    });
  });
  return srv;
}

function run(mode, env = 'team6', pre = null) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-'));
  if (pre) pre(out);
  let heldDuring = false;
  return new Promise((resolve) => {
    const srv = fakeApi(mode);
    srv.onPost = () => { try { if (/ partner-check\.mjs /.test(fs.readFileSync(path.join(out, env, 'env.lock', 'owner'), 'utf8'))) heldDuring = true; } catch {} };
    srv.keepAliveTimeout = 120000;   // 偽物の aws の呼び出しが遅い（数秒）間に、つなぎっぱなしの接続を切らない
    srv.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${srv.address().port}`;
      const p = spawn(process.execPath, [path.join(ROOT, 'ops/partner-check.mjs'), base, env], {
        env: { ...process.env, PARTNER_CHECK_AWS: JSON.stringify([process.execPath, SELF, '--fake-aws']), PARTNER_CHECK_COGNITO: base + '/', PARTNER_CHECK_OUT: out },
      });
      let log = ''; p.stdout.on('data', (c) => (log += c)); p.stderr.on('data', (c) => (log += c));
      p.on('close', (code) => { srv.close(); const f = path.join(out, env, 'reset.status'); const status = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null; const lockLeft = fs.existsSync(path.join(out, env, 'env.lock')); fs.rmSync(out, { recursive: true, force: true }); resolve({ code, out: log, status, heldDuring, lockLeft }); });
    });
  });
}

let ok = 0; let ng = 0;
const expect = (name, cond, out) => { if (cond) { ok++; console.log(`OK  ${name}`); } else { ng++; console.log(`NG  ${name}\n${out}`); } };

const good = await run('ok');
expect('正しい環境：合格（終了 0・NG なし）', good.code === 0 && /NG 0/.test(good.out) && !/^NG /m.test(good.out), good.out);
expect('正しい環境：予約を作って「自社分は出る・他社分は出ない」まで確かめた', /自社の確認用の予約は出る・他社の確認用の予約は出ない/.test(good.out) && /他社の予約の取り消しは 404/.test(good.out), good.out);
// 12/9 GPT の再レビュー⑩：成功・失敗を問わず「初期化が必要」を出し、初期化の記録を「合格でない」にして採点（score.sh）へ進めない
const RESET = /要初期化: .*ops\/reset\.sh team6 --yes=team6.*--check/;
expect('正しい環境：合格でも「初期化が必要」を出し、初期化の記録を DIRTY にする（採点に進めない）', RESET.test(good.out) && /^DIRTY team6 partner-check /.test(good.status || ''), `${good.out}\nstatus=${good.status}`);
const am = await run('allmode');
expect('全施設まとめての予約一覧が自社分だけで返る（参加者が作り直した形）→ 注意だけで合格', am.code === 0 && /注意 .*全施設まとめての予約一覧・ダッシュボードが 200/.test(am.out) && /NG 0 \/ 注意 2/.test(am.out), am.out);
const nf = await run('netfail');
expect('2社目の予約で通信が切れる → 終了コードが 0 でなく、「初期化が必要」を出し、記録は DIRTY', nf.code !== 0 && RESET.test(nf.out) && /^DIRTY team6 /.test(nf.status || ''), `${nf.out}\nstatus=${nf.status}`);
const cases = [
  ['other400', '他社が 400 で断られる（404 でない）', /NG .*他社は 404（自社 200・他社 400 bad_request）/],
  ['noarray', '施設の予約一覧に配列が無い', /NG .*形が正しい.*配列なし/],
  ['nohotelcode', '予約に施設コードが無い', /NG .*形が正しい/],
  ['leak', '他社の予約が混ざる', /NG .*その施設だけ（ほかの施設 1 件）/],
  ['allleak', '全施設まとめての予約一覧に他社の予約が混ざる', /NG .*全施設まとめての予約一覧に他社の予約が混ざらない（他社 1 件）/],
  ['nocreate', '確認用の予約を作れない', /NG .*確認用の予約を作れた/],
  ['otherpool', '入口が別の環境（tp-team5）のユーザープールを使う', /NG .*tp-team6 のユーザープールを使っていない/],
];
for (const [mode, label, re] of cases) {
  const r = await run(mode);
  expect(`${label} → NG で終了 1`, r.code === 1 && re.test(r.out), r.out);
}
const om = await run('otherpool');
expect('入口とプールが違うときは担当者を作り変える前に止まる（データを変えていないので初期化の記録も変えない）', !/グループは partner/.test(om.out) && /担当者・予約は作っていない/.test(om.out) && om.status === null && !/要初期化/.test(om.out), om.out);
// 12/9 GPT の再レビュー⑪：初期化・採点と同時に流さない（同じロック ops/.out/<環境>/env.lock）
expect('確認の間は環境のロック（持ち主 partner-check.mjs）を持ち、終われば外す', good.heldDuring && !good.lockLeft, `held=${good.heldDuring} left=${good.lockLeft}\n${good.out}`);
expect('通信が切れて終わっても、ロックは外す', !nf.lockLeft, nf.out);
const busy = await run('ok', 'team6', (out) => { fs.mkdirSync(path.join(out, 'team6', 'env.lock'), { recursive: true }); fs.writeFileSync(path.join(out, 'team6', 'env.lock', 'owner'), '4242 score.sh team6 2026-12-09T05:00:00Z tok\n'); fs.writeFileSync(path.join(out, 'team6', 'reset.status'), 'USED team6 a9a4445 r1 t 496744632741 ap-northeast-1\n'); });
expect('採点（score.sh）がロックを持っていれば、何も変えずに終了 2（記録は USED のまま・ロックは消さない・持ち主を出す）', busy.code === 2 && /^USED /.test(busy.status || '') && busy.lockLeft && /score\.sh/.test(busy.out) && !/要初期化/.test(busy.out), `code=${busy.code} status=${busy.status}\n${busy.out}`);
const badEnv = await run('ok', 'team7');
expect('環境の指定が team1〜6・master 以外なら使い方を出して終了 2', badEnv.code === 2, badEnv.out);

console.log(`結果: OK ${ok} / NG ${ng}`);
process.exit(ng ? 1 : 0);
