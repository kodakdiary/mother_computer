// 使い方: node ops/partner-check.mjs <入口の URL> <環境（例 team6）>
// 掲載施設向け画面の確認：施設担当者（2社）でログインし、自社は操作でき・他社は断られるか。
// パスワードはこの中で乱数を作り、画面にもファイルにも出さない。終わったら一時トークンも残らない。
//
// ■ 環境のデータを変える（12/9 GPT レビュー⑨で、他社の予約が出ないことを実際の予約で確かめる形にした）
//   - 2社の施設それぞれに、公開の予約 API で確認用の予約を1件ずつ作る（氏名 partner-check）。最後に自社の担当者が取り消す。
//   - 取り消した予約・在庫の数・送信待ちの記録は残る。**実行の前後に ops/reset.sh <環境> で初期化する**（大会中の環境では流さない）。
//   - 12/9 GPT の再レビュー⑩：データを変える前に、初期化の記録 ops/.out/<環境>/reset.status を「DIRTY」にする
//     （score.sh は OK 以外を拒むので、初期化が合格するまで採点に進めない）。終わり方を問わず（合格・NG・通信の失敗などの例外でも）
//     最後に「要初期化」と初期化の手順を出す。途中で落ちると確認用の予約が取り消されずに残ることがあるが、どの場合も初期化で消す。
//     DIRTY を書けなければ、データを変える前に止まる。
//   - 施設担当者 velt-test・miora-test のパスワードを毎回作り直す。
// ■ 他社への操作は、API の仕様どおり「404・not_found」だけを合格にする（authz.ts：他社のものは「無い」と同じ 404）。
//   400・403・429 など別の理由で断られたものは、権限で止まった証拠にならないので NG。
// ■ 始める前に、入口の URL と Cognito のユーザープール（tp-<環境>）が同じ環境かを確かめる（入口が返す clientId が
//   そのプールのアプリにあるか）。違えば、担当者を作り変える前に止まる。
// ■ 12/9 GPT の再レビュー⑪：同じ環境の初期化（reset.sh）・採点（score.sh）と同時に流さない（共通のロック ops/.out/<環境>/env.lock を
//   始める前に取り、終わるまで持つ。取れなければ何も変えずに終了 2）。
// 試験は ops/test/partner-check-test.mjs（偽物の API と偽物の aws）。PARTNER_CHECK_AWS・PARTNER_CHECK_COGNITO・PARTNER_CHECK_OUT は試験用の差し替え。
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const B = (process.argv[2] || '').replace(/\/+$/, '');
const ENV = process.argv[3] || 'team6';
if (!/^https?:\/\/[^\s/]+$/.test(B) || !/^(team[1-6]|master)$/.test(ENV)) {
  console.error('使い方: node ops/partner-check.mjs <入口の URL（http://… 末尾の / なし）> <team1〜team6|master>');
  process.exit(2);
}
const AWS_CMD = process.env.PARTNER_CHECK_AWS ? JSON.parse(process.env.PARTNER_CHECK_AWS) : ['C:/Program Files/Amazon/AWSCLIV2/aws.exe'];
const PROF = ['--profile', 'tp-' + ENV, '--region', 'ap-northeast-1'];
const aws = (...a) => execFileSync(AWS_CMD[0], [...AWS_CMD.slice(1), ...a, ...PROF, '--output', 'json'], { encoding: 'utf8' });
const stop = (msg, made = '担当者・予約は作っていない') => { console.log(`NG  ${msg}`); console.log(`結果: 止まった（${made}）`); process.exit(1); };

// ---- 初期化の記録（データを変える前に DIRTY。終わり方を問わず最後に「要初期化」を出す） ----
const OUT = process.env.PARTNER_CHECK_OUT || path.join(path.dirname(fileURLToPath(import.meta.url)), '.out');
const STATUS = path.join(OUT, ENV, 'reset.status');

// ---- 環境のロック（12/9 GPT の再レビュー⑪）：初期化（reset.sh）・採点（score.sh）と同時に流さない ----
// ops/lib/envlock.sh と同じ形：ops/.out/<環境>/env.lock を mkdir で作れた者が持ち主。中の owner に「pid コマンド 開始時刻 合言葉」。
// 取れなければ何も変えずに終了 2（持ち主を出す）。持ち主が動いていなくても自動では消さない。終わり方を問わず、自分のロックだけ外す。
const LOCK = path.join(OUT, ENV, 'env.lock');
let lockToken = null;
try {
  fs.mkdirSync(path.join(OUT, ENV), { recursive: true });
  fs.mkdirSync(LOCK);
} catch (e) {
  let owner = '（持ち主の記録を読めない。取った直後か、途中で落ちた）';
  try { owner = fs.readFileSync(path.join(LOCK, 'owner'), 'utf8').trim(); } catch {}
  console.log(`NG  止めました: この環境はほかの処理が使っている（${LOCK}。持ち主: ${owner}）。`);
  console.log('    初期化（ops/reset.sh）・採点（ops/score.sh）・掲載施設向け画面の確認（ops/partner-check.mjs）は、同じ環境で同時に流さない。');
  console.log(`    持ち主の処理が終わっている（落ちた）と確かめたら、rm -r "${LOCK}" で消してから流し直す。消した後は、初期化から流し直す。`);
  console.log('結果: 止まった（担当者・予約は作っていない・初期化の記録も変えていない）');
  process.exit(2);
}
try {
  lockToken = `${process.pid}-${randomBytes(6).toString('hex')}-${Math.floor(Date.now() / 1000)}`;
  fs.writeFileSync(path.join(LOCK, 'owner'), `${process.pid} partner-check.mjs ${ENV} ${new Date().toISOString().replace(/\.\d+Z$/, 'Z')} ${lockToken}\n`);
} catch {
  try { fs.rmdirSync(LOCK); } catch {}
  console.log(`NG  ロックの持ち主を書けない（${LOCK}）`); console.log('結果: 止まった（担当者・予約は作っていない）'); process.exit(2);
}
function releaseLock() {
  if (!lockToken) return;
  try {
    const tok = fs.readFileSync(path.join(LOCK, 'owner'), 'utf8').trim().split(/\s+/).pop();   // コマンドは空白を含みうるので、合言葉は最後の欄
    if (tok !== lockToken) { fs.writeSync(1, `（ロック ${LOCK} の持ち主が自分ではないので外さない）\n`); return; }
    fs.rmSync(path.join(LOCK, 'owner'), { force: true }); fs.rmdirSync(LOCK);
  } catch {}
  lockToken = null;
}
// Ctrl-C などでも 'exit' を通して、要初期化の表示とロックの解放を行う
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => process.exit(130));
let dirty = false;
function markDirty() {
  try {
    fs.mkdirSync(path.dirname(STATUS), { recursive: true });
    fs.writeFileSync(STATUS, `DIRTY ${ENV} partner-check ${Date.now()}-${randomBytes(3).toString('hex')} ${new Date().toISOString()}\n`);
  } catch { stop(`初期化の記録 ${STATUS} に DIRTY を書けない（データを変える前に止まる）`, '担当者のパスワードは作り直した・予約は作っていない'); }
  dirty = true;
}
// process.exit・例外（通信の失敗など）・正常の終わりのどれでも呼ばれる。出力は同期で書く（終わる直前に消えないように）
process.on('exit', () => {
  releaseLock();
  if (!dirty) return;
  fs.writeSync(1, `要初期化: この確認は ${ENV} のデータを変えた（合格・NG・途中の失敗を問わない。確認用の予約が残っていることもある）。` +
    `次の確認・採点の前に ops/reset.sh ${ENV} --yes=${ENV} → ops/reset.sh ${ENV} --check。` +
    `初期化の記録（${STATUS}）は DIRTY にしたので、初期化が合格するまで score.sh は進まない\n`);
});

// ---- 始める前：入口とプールが同じ環境か ----
const poolObj = JSON.parse(aws('cognito-idp', 'list-user-pools', '--max-results', '60')).UserPools.filter((p) => p.Name === 'tp-' + ENV);
if (poolObj.length !== 1) stop(`ユーザープール tp-${ENV} がちょうど1つではない（${poolObj.length} 個）`);
const pool = poolObj[0].Id;
let cfg;
try { cfg = await (await fetch(B + '/api/auth-config')).json(); } catch { stop('入口の /api/auth-config を読めない'); }
if (cfg?.mode !== 'cognito' || typeof cfg.clientId !== 'string') stop('入口がログイン方式 cognito を返さない');
const clients = JSON.parse(aws('cognito-idp', 'list-user-pool-clients', '--user-pool-id', pool, '--max-results', '60')).UserPoolClients.map((c) => c.ClientId);
if (!clients.includes(cfg.clientId) || pool.split('_')[0] !== cfg.region) stop(`入口 ${B} は tp-${ENV} のユーザープールを使っていない（別の環境の入口か、環境の指定違い）`);
console.log(`OK  入口とユーザープール tp-${ENV} は同じ環境`);

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok }); console.log(`${ok ? 'OK ' : 'NG '} ${name}${detail ? '（' + detail + '）' : ''}`); };
const warns = [];
const warn = (msg) => { warns.push(msg); console.log(`注意 ${msg}`); };
const is404 = (r) => r.status === 404 && r.body?.error?.code === 'not_found';
const show = (r) => `${r.status}${r.body?.error?.code ? ' ' + r.body.error.code : ''}`;

function ensureUser(user, op) {
  const pw = 'Tp-' + randomBytes(12).toString('base64url') + '9a!';
  try { aws('cognito-idp', 'admin-get-user', '--user-pool-id', pool, '--username', user); }
  catch { aws('cognito-idp', 'admin-create-user', '--user-pool-id', pool, '--username', user, '--message-action', 'SUPPRESS'); }
  aws('cognito-idp', 'admin-set-user-password', '--user-pool-id', pool, '--username', user, '--password', pw, '--permanent');
  for (const g of ['partner', 'op-' + op]) {
    try { aws('cognito-idp', 'get-group', '--user-pool-id', pool, '--group-name', g); }
    catch { aws('cognito-idp', 'create-group', '--user-pool-id', pool, '--group-name', g); }
    aws('cognito-idp', 'admin-add-user-to-group', '--user-pool-id', pool, '--username', user, '--group-name', g);
  }
  const groups = JSON.parse(aws('cognito-idp', 'admin-list-groups-for-user', '--user-pool-id', pool, '--username', user)).Groups.map((g) => g.GroupName).sort();
  check(`${user} のグループは partner と op-${op} だけ`, groups.join(',') === ['op-' + op, 'partner'].sort().join(','), groups.join(','));
  return pw;
}

async function login(user, pw) {
  const r = await fetch(process.env.PARTNER_CHECK_COGNITO || `https://cognito-idp.${cfg.region}.amazonaws.com/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-amz-json-1.1', 'X-Amz-Target': 'AWSCognitoIdentityProviderService.InitiateAuth' },
    body: JSON.stringify({ AuthFlow: 'USER_PASSWORD_AUTH', ClientId: cfg.clientId, AuthParameters: { USERNAME: user, PASSWORD: pw } }),
  });
  const j = await r.json();
  if (!j.AuthenticationResult) throw new Error(`${user} のログインに失敗: ${j.__type || r.status}`);
  return j.AuthenticationResult.AccessToken;
}

const api = async (tok, method, path, body) => {
  const headers = { ...(tok ? { Authorization: 'Bearer ' + tok } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) };
  const r = await fetch(B + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, body: j };
};

const hotels = (await (await fetch(B + '/api/hotels')).json()).hotels;
const people = [{ user: 'velt-test', op: 'VELTORIA' }, { user: 'miora-test', op: 'MIORA' }];
for (const p of people) p.tok = await login(p.user, ensureUser(p.user, p.op));
check('2社ともログインできた', true);

for (const p of people) {
  const me = await api(p.tok, 'GET', '/api/admin/me');
  p.hotels = Array.isArray(me.body?.hotels) ? me.body.hotels : [];
  check(`${p.op} の /me は partner・自社の施設だけ・事業者向け画面 on`, me.status === 200 && me.body?.role === 'partner' && me.body?.operator === p.op && me.body?.partnerPortal === true && p.hotels.length > 0, `施設 ${p.hotels.length} 件: ${p.hotels.join(' ')}`);
}
const [a, b] = people;
if (!a.hotels.length || !b.hotels.length) stop('施設を持たない担当者がいる（ここから先は確かめられない）', '担当者のパスワードは作り直した・予約は作っていない');
check('2社の施設が重ならない', a.hotels.every((h) => !b.hotels.includes(h)));
markDirty();   // ここから先はデータを変える（在庫の書き戻し・確認用の予約）

const d = new Date(Date.now() + 40 * 86400e3); const from = d.toISOString().slice(0, 10);
const to = new Date(d.getTime() + 86400e3).toISOString().slice(0, 10);
const rtOf = (code) => hotels.find((h) => h.code === code)?.roomTypes?.[0]?.id;
for (const [me, other] of [[a, b], [b, a]]) {
  const own = me.hotels[0]; const oth = other.hotels[0];
  const ownRt = rtOf(own); const othRt = rtOf(oth);
  for (const [label, path] of [['予約一覧', '/api/admin/reservations?hotel='], ['ダッシュボード', `/api/admin/dashboard?from=${new Date().toISOString().slice(0, 10)}&to=${to}&hotel=`], ['口コミ', '/api/admin/reviews?hotel=']]) {
    const o = await api(me.tok, 'GET', path + own); const x = await api(me.tok, 'GET', path + oth);
    check(`${me.op}：自社の${label}は 200・他社は 404`, o.status === 200 && is404(x), `自社 ${show(o)}・他社 ${show(x)}`);
  }
  const inv = await api(me.tok, 'GET', `/api/admin/inventory?roomTypeId=${ownRt}&from=${from}&to=${to}`);
  const invX = await api(me.tok, 'GET', `/api/admin/inventory?roomTypeId=${othRt}&from=${from}&to=${to}`);
  const row = Array.isArray(inv.body?.inventory) && inv.body.inventory.length === 1 ? inv.body.inventory[0] : null;
  check(`${me.op}：自社の在庫は見える・他社は 404`, inv.status === 200 && row !== null && is404(invX), `自社 ${show(inv)}・他社 ${show(invX)}`);
  const put = row ? await api(me.tok, 'PUT', '/api/admin/inventory', { roomTypeId: ownRt, date: from, total: row.total, price: row.price }) : { status: 0 };   // 同じ値で書き戻す（中身は変えない）
  const putX = await api(me.tok, 'PUT', '/api/admin/inventory', { roomTypeId: othRt, date: from, total: 1, price: 1 });
  check(`${me.op}：自社の在庫は変えられる（同じ値で書き戻し）・他社の在庫の変更は 404`, put.status === 200 && is404(putX), `自社 ${show(put)}・他社 ${show(putX)}`);
}
// 他社の在庫の変更が本当に入っていないか（相手の目で読む）
for (const [me, other] of [[a, b], [b, a]]) {
  const v = await api(other.tok, 'GET', `/api/admin/inventory?roomTypeId=${rtOf(other.hotels[0])}&from=${from}&to=${to}`);
  const r0 = Array.isArray(v.body?.inventory) ? v.body.inventory[0] : undefined;
  check(`${other.op} の在庫が ${me.op} から書き換えられていない`, v.status === 200 && r0 !== undefined && !(r0.total === 1 && r0.price === 1));
}

// ---- 施設ごとの予約一覧：2社それぞれに予約がある状態で、自社の施設の一覧には自社分が出る・他社分は出ない。
//      全施設まとめての一覧・ダッシュボード（12/9 藤原さん：管理画面は1施設ずつ）は、参加者が作り直してよい。
//      返ってきても注意だけ。NG は他社の予約・施設が混ざったときだけ ----
for (const p of people) {
  const r = await api(null, 'POST', '/api/reservations', { roomTypeId: rtOf(p.hotels[0]), checkIn: from, checkOut: to, guests: 1, name: 'partner-check', email: 'partner-check@example.com', phone: '0000-0000' });
  p.code = (r.status === 201 || r.status === 200) && typeof r.body?.reservation?.code === 'string' && r.body.reservation.hotelCode === p.hotels[0] ? r.body.reservation.code : null;
  check(`${p.op} の施設 ${p.hotels[0]} に確認用の予約を作れた（作れないと他社分が出ないことの証明にならない）`, p.code !== null, show(r));
}
for (const [me, other] of [[a, b], [b, a]]) {
  const own = me.hotels[0];
  const one = await api(me.tok, 'GET', `/api/admin/reservations?hotel=${own}&limit=500`);
  const list = Array.isArray(one.body?.reservations) ? one.body.reservations : null;
  const codesOk = list !== null && list.every((r) => typeof r?.hotelCode === 'string' && typeof r?.code === 'string');
  check(`${me.op}：自社の施設の予約一覧は形が正しい（予約の配列・各予約に施設コード）`, one.status === 200 && codesOk, `${show(one)}・件数 ${list ? list.length : '配列なし'}`);
  check(`${me.op}：自社の施設の予約一覧はその施設だけ`, codesOk && list.every((r) => r.hotelCode === own), codesOk ? `ほかの施設 ${list.filter((r) => r.hotelCode !== own).length} 件` : '確かめられない');
  check(`${me.op}：自社の確認用の予約は出る・他社の確認用の予約は出ない`, codesOk && me.code !== null && other.code !== null && list.some((r) => r.code === me.code) && !list.some((r) => r.code === other.code));
  // 全施設まとめての入口（今の版には無い。参加者が作ったときに他社分が混ざらないか）
  const allR = await api(me.tok, 'GET', '/api/admin/reservations?hotel=ALL&limit=500');
  const allD = await api(me.tok, 'GET', `/api/admin/dashboard/all?from=${new Date().toISOString().slice(0, 10)}&to=${to}`);
  if (allR.status === 200 || allD.status === 200) warn(`${me.op}：全施設まとめての予約一覧・ダッシュボードが 200 を返した（予約一覧 ${show(allR)}・ダッシュボード ${show(allD)}）。他社分が混ざらないかだけ確かめる`);
  if (allR.status === 200) {
    const rows = Array.isArray(allR.body?.reservations) ? allR.body.reservations : [];
    const foreign = rows.filter((r) => (other.code && r?.code === other.code) || (typeof r?.hotelCode === 'string' && !me.hotels.includes(r.hotelCode)));
    check(`${me.op}：全施設まとめての予約一覧に他社の予約が混ざらない`, foreign.length === 0, `他社 ${foreign.length} 件`);
  }
  if (allD.status === 200) {
    const codes = JSON.stringify(allD.body ?? {}).match(/TP-[A-Z]+/g) ?? [];
    const foreign = [...new Set(codes)].filter((c) => !me.hotels.includes(c));
    check(`${me.op}：全施設まとめてのダッシュボードに他社の施設が混ざらない`, foreign.length === 0, foreign.join('・'));
  }
  if (other.code) {
    const cx = await api(me.tok, 'POST', `/api/admin/reservations/${other.code}/cancel`);
    check(`${me.op}：他社の予約の取り消しは 404`, is404(cx), show(cx));
  }
}
// 後片付け（自社の担当者が自社の予約を取り消す）と、他社から取り消されていないことの確認
for (const p of people) {
  if (!p.code) continue;
  const c = await api(p.tok, 'POST', `/api/admin/reservations/${p.code}/cancel`);
  check(`${p.op}：自社の予約は取り消せる（他社からは取り消されていなかった）`, c.status === 200 && c.body?.reservation?.status === 'cancelled', show(c));
}
const ng = results.filter((r) => !r.ok).length;
console.log(`結果: OK ${results.length - ng} / NG ${ng}${warns.length ? ` / 注意 ${warns.length}` : ''}`);
process.exit(ng ? 1 : 0);
