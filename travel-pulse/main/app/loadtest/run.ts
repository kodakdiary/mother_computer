// 負荷試験。使い方は app/loadtest/README.md
//   node --env-file=../.env run.ts <browse|book|rush|check> [--base URL] [--concurrency N] [--duration 秒] ...
// 管理者トークンは環境変数 LOADTEST_ADMIN_TOKEN（無ければ ADMIN_DEV_TOKEN）から読む。画面には出さない
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { addDays, call, jstDate, pick, printSummary, randInt, Recorder, runFor, type Target } from './lib.ts';

interface Hotel {
  code: string;
  roomTypes: { id: number; code: string; capacity: number }[];
}
interface Room {
  roomTypeId: number;
  capacity: number;
  available: number;
}
interface Inv {
  date: string;
  total: number;
  booked: number;
}

const { positionals, values: o } = parseArgs({
  allowPositionals: true,
  options: {
    base: { type: 'string', default: 'http://127.0.0.1:8080' },
    concurrency: { type: 'string', default: '20' },
    duration: { type: 'string', default: '20' },
    timeout: { type: 'string', default: '10' },
    days: { type: 'string', default: '60' }, // book: 今日から何日先までの宿泊を予約するか
    clients: { type: 'string', default: '200' }, // rush: 同時に押しかける人数
    quota: { type: 'string', default: '20' }, // rush: タイムセールの販売数
    'starts-in': { type: 'string', default: '5' }, // rush: 何秒後に販売開始するか
    hotel: { type: 'string', default: 'TP-OKINAWA' },
    room: { type: 'string', default: 'STD' },
    'allow-remote': { type: 'boolean', default: false },
  },
});

const scenario = positionals[0];
const num = (k: keyof typeof o) => {
  const n = Number(o[k]);
  if (!Number.isFinite(n) || n <= 0) fail(`--${k} は正の数で指定してください`);
  return n;
};

function fail(msg: string): never {
  console.error(`✗ ${msg}`);
  process.exit(2);
}

// 手元以外への負荷は、明示した時だけ（打ち間違いで他所のサイトに負荷をかけない）
const url = new URL(o.base!);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && !o['allow-remote']) {
  fail(`手元以外（${url.host}）へは --allow-remote を付けたときだけ実行します`);
}
const t: Target = {
  base: url.origin,
  adminToken: undefined, // needAdmin() が相手のログイン方式に合わせて入れる
  timeoutMs: num('timeout') * 1000,
};
console.log(`対象: ${t.base}／シナリオ: ${scenario ?? '(未指定)'}`);

const guest = (i: number | string) => ({
  guests: 2,
  name: `負荷 試験${i}`,
  email: `loadtest+${i}@example.com`,
  phone: '090-0000-0000',
});

async function hotels(): Promise<Hotel[]> {
  const r = await call<{ hotels: Hotel[] }>(t, null, 'hotels', '/api/hotels');
  if (r.status !== 200) fail(`ホテル一覧が取れません（${r.status} ${r.code}）`);
  return r.body.hotels;
}

// 管理者として動く試験（rush・check）用。先に相手のログイン方式を聞く
// - dev：LOADTEST_ADMIN_TOKEN（無ければ ADMIN_DEV_TOKEN）
// - cognito：LOADTEST_USERNAME / LOADTEST_PASSWORD で Cognito にログイン（手元の固定トークンは使わない）
// パスワードもトークンも画面に出さない
const devToken = process.env.LOADTEST_ADMIN_TOKEN || process.env.ADMIN_DEV_TOKEN || undefined;
async function needAdmin() {
  if (t.adminToken) return;
  const c = await call<{ mode: string; region?: string; clientId?: string }>(t, null, 'auth-config', '/api/auth-config');
  if (c.status !== 200) fail(`ログイン方式が取れません（${c.status} ${c.code}）`);
  if (c.body.mode !== 'cognito') {
    if (!devToken) fail('管理者トークンがありません（LOADTEST_ADMIN_TOKEN か ADMIN_DEV_TOKEN）');
    t.adminToken = devToken;
    return;
  }
  const user = process.env.LOADTEST_USERNAME;
  const pass = process.env.LOADTEST_PASSWORD;
  if (!user || !pass) fail('この環境は Cognito ログインです。LOADTEST_USERNAME と LOADTEST_PASSWORD を設定してください（docs/master-runbook.md 6）');
  const res = await fetch(`https://cognito-idp.${c.body.region}.amazonaws.com/`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'AWSCognitoIdentityProviderService.InitiateAuth' },
    body: JSON.stringify({ AuthFlow: 'USER_PASSWORD_AUTH', ClientId: c.body.clientId, AuthParameters: { USERNAME: user, PASSWORD: pass } }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await res.json().catch(() => ({}))) as { AuthenticationResult?: { AccessToken?: string }; ChallengeName?: string; __type?: string };
  const token = body.AuthenticationResult?.AccessToken;
  if (!token) fail(`Cognito にログインできません（${res.status} ${body.__type ?? body.ChallengeName ?? ''}）。仮パスワードのままなら本パスワードを設定してください`);
  t.adminToken = token;
}

async function inventory(roomTypeId: number, from: string, to: string): Promise<Inv[]> {
  const r = await call<{ inventory: Inv[] }>(t, null, 'inventory', `/api/admin/inventory?roomTypeId=${roomTypeId}&from=${from}&to=${to}`, { admin: true });
  if (r.status !== 200) fail(`在庫が取れません（${r.status} ${r.code}）`);
  return r.body.inventory;
}

// ---------- 閲覧：一覧・空室検索・タイムセールを見て回る ----------
async function browse() {
  const hs = await hotels();
  const rec = new Recorder();
  const ms = await runFor(num('duration') * 1000, num('concurrency'), async () => {
    const r = Math.random();
    if (r < 0.2) await call(t, rec, 'GET hotels', '/api/hotels');
    else if (r < 0.7) {
      const ci = jstDate(randInt(0, num('days')));
      await call(t, rec, 'GET availability', `/api/availability?hotel=${pick(hs).code}&checkIn=${ci}&checkOut=${addDays(ci, randInt(1, 3))}&guests=${randInt(1, 4)}`);
    } else if (r < 0.85) await call(t, rec, 'GET reviews', `/api/hotels/${pick(hs).code}/reviews`); // ホテル詳細を開くと呼ばれる（段階2）
    else await call(t, rec, 'GET campaigns', '/api/campaigns');
  });
  printSummary(rec, ms);
  return rec.unexpected === 0;
}

// ---------- 予約：検索して空いている部屋を予約する（満室は正しい拒否として数える） ----------
async function book() {
  const hs = await hotels();
  const rec = new Recorder();
  let n = 0;
  const ms = await runFor(num('duration') * 1000, num('concurrency'), async () => {
    const hotel = pick(hs);
    const ci = jstDate(randInt(1, num('days')));
    const co = addDays(ci, randInt(1, 3));
    const s = await call<{ rooms: Room[] }>(t, rec, 'GET availability', `/api/availability?hotel=${hotel.code}&checkIn=${ci}&checkOut=${co}&guests=2`);
    const rooms = (s.body?.rooms ?? []).filter((x) => x.available > 0);
    if (rooms.length === 0) return;
    await call(t, rec, 'POST reservations', '/api/reservations', {
      method: 'POST',
      json: { roomTypeId: pick(rooms).roomTypeId, checkIn: ci, checkOut: co, ...guest(`b${Date.now()}-${n++}`) },
      headers: { 'idempotency-key': randomUUID() },
      expect: ['sold_out'],
    });
  });
  printSummary(rec, ms);
  return rec.unexpected === 0;
}

// 相手（サーバー）の時計と手元の時計の差（ミリ秒）。販売開始はサーバーの時計で判定されるため、
// 手元の時計がずれていても「相手の時刻で n 秒後」に合わせる（AWS 初回で PC が16秒進んでいて全員「開始前」になった）
async function serverClockOffset(): Promise<number> {
  const samples: number[] = [];
  for (let i = 0; i < 5; i++) {
    const before = Date.now();
    const res = await fetch(t.base + '/api/health', { signal: AbortSignal.timeout(t.timeoutMs) });
    const after = Date.now();
    const date = Date.parse(res.headers.get('date') ?? '');
    if (Number.isNaN(date)) fail('サーバーの時刻（Date ヘッダー）が取れません');
    // Date ヘッダーは秒単位（切り捨て）なので +500ms を中央値とみなす
    samples.push(date + 500 - (before + after) / 2);
  }
  samples.sort((a, b) => a - b);
  return samples[2]!;
}

// ---------- タイムセール殺到：販売開始の瞬間に大勢が同時に申し込む ----------
async function rush() {
  await needAdmin();
  const clients = num('clients');
  const quota = num('quota');
  const hotel = (await hotels()).find((h) => h.code === o.hotel) ?? fail(`ホテル ${o.hotel} がありません`);
  const room = hotel.roomTypes.find((r) => r.code === o.room) ?? fail(`部屋タイプ ${o.room} がありません`);

  // 販売数ぶん空いている日を探す（他の予約で埋まっていると結果が読めないため）
  let stayDate = '';
  let before = 0;
  let free = 0;
  for (let d = 14; d <= 90 && !stayDate; d++) {
    const day = jstDate(d);
    const [inv] = await inventory(room.id, day, addDays(day, 1));
    if (inv && inv.total - inv.booked >= quota) {
      stayDate = day;
      before = inv.booked;
      free = inv.total - inv.booked;
    }
  }
  if (!stayDate) fail(`販売数 ${quota} 室ぶん空いている日が見つかりません`);

  const offset = await serverClockOffset();
  if (Math.abs(offset) > 2000) console.log(`注意：手元の時計がサーバーより ${(-offset / 1000).toFixed(1)} 秒ずれています（サーバーの時計に合わせて実行）`);
  const code = `RUSH-${Date.now().toString(36).toUpperCase()}`;
  const startsAt = Date.now() + offset + num('starts-in') * 1000; // サーバーの時計での開始時刻
  const created = await call(t, null, 'campaign', '/api/admin/campaigns', {
    method: 'POST',
    admin: true,
    json: {
      code,
      title: `負荷試験 ${code}`,
      roomTypeId: room.id,
      stayDate,
      price: 9900,
      quota,
      startsAt: new Date(startsAt).toISOString(),
      endsAt: new Date(startsAt + 30 * 60_000).toISOString(),
    },
  });
  if (created.status !== 201) fail(`タイムセールを作れません（${created.status} ${created.code}）`);
  console.log(`タイムセール ${code}：${hotel.code} ${room.code} ${stayDate}・販売 ${quota} 室・${clients} 人が ${o['starts-in']} 秒後に一斉に申し込み`);

  const rec = new Recorder();
  // 手元の時計で「サーバーの開始時刻」になるまで待つ
  await new Promise((r) => setTimeout(r, Math.max(0, startsAt - offset - Date.now())));
  const t0 = Date.now();
  // 時計のずれで「まだ開始前」と言われた人は少し待って押し直す（実際の利用者と同じ）
  await Promise.all(
    Array.from({ length: clients }, async (_, i) => {
      const payload = { roomTypeId: room.id, checkIn: stayDate, checkOut: addDays(stayDate, 1), campaignCode: code, ...guest(`${code}-${i}`) };
      const key = randomUUID();
      for (;;) {
        const r = await call(t, rec, 'POST reservations (rush)', '/api/reservations', {
          method: 'POST',
          json: payload,
          headers: { 'idempotency-key': key },
          expect: ['campaign_sold_out', 'sold_out', 'campaign_not_active'],
        });
        // 時計合わせの誤差（秒単位の Date ヘッダー）を吸収するため、開始前と言われたら最大15秒まで押し直す
        if (r.code !== 'campaign_not_active' || Date.now() - t0 > 15_000) break;
        await new Promise((res) => setTimeout(res, 100));
      }
    }),
  );
  const elapsed = Date.now() - t0;
  printSummary(rec, elapsed);

  // 不変条件：売れた数＝min(人数, 販売数, 空き)、在庫の増え方＝売れた数、残り＝販売数−売れた数
  const sold = rec.samples.filter((s) => s.status === 201).length;
  const expected = Math.min(clients, quota, free);
  const [after] = await inventory(room.id, stayDate, addDays(stayDate, 1));
  const camp = (await call<{ campaigns: { code: string; remaining: number }[] }>(t, null, 'campaigns', '/api/campaigns')).body.campaigns.find((c) => c.code === code);
  const checks: [string, boolean, string][] = [
    ['売れた数が販売数どおり', sold === expected, `売れた ${sold}／期待 ${expected}`],
    ['在庫の増え方が売れた数と一致', (after?.booked ?? -1) - before === sold, `在庫 ${before}→${after?.booked}`],
    ['残り表示が正しい', camp?.remaining === quota - sold, `残り ${camp?.remaining}`],
    ['在庫が上限を超えていない', !!after && after.booked <= after.total, `${after?.booked}/${after?.total}`],
    ['想定外のエラーなし', rec.unexpected === 0, `${rec.unexpected} 件`],
  ];
  return report(checks);
}

// ---------- 点検：全部屋・全日の在庫が上限を超えていないか（試験の後に流す） ----------
async function check() {
  await needAdmin();
  const hs = await hotels();
  const days = num('days');
  const checks: [string, boolean, string][] = [];
  let bad = 0;
  let rows = 0;
  for (const h of hs) {
    for (const rt of h.roomTypes) {
      for (let d = 0; d < days; d += 14) {
        const from = jstDate(d);
        const inv = await inventory(rt.id, from, addDays(from, Math.min(14, days - d)));
        rows += inv.length;
        for (const x of inv) {
          if (x.booked < 0 || x.booked > x.total) {
            bad++;
            console.error(`✗ ${h.code} ${rt.code} ${x.date}: ${x.booked}/${x.total}`);
          }
        }
      }
    }
  }
  checks.push(['在庫の売り越しなし', bad === 0, `${rows} 件中 ${bad} 件が異常`]);
  // 集計の遅れ（worker が追いついているか）
  const dash = await call<{ pipeline?: { pendingEvents: number; oldestPendingSeconds: number | null; delayed: boolean } }>(
    t,
    null,
    'dashboard',
    `/api/admin/dashboard?hotel=${hs[0]!.code}&from=${jstDate(0)}&to=${jstDate(1)}`,
    { admin: true },
  );
  const p = dash.body?.pipeline;
  checks.push(['売上集計が追いついている', !!p && !p.delayed, p ? `未集計 ${p.pendingEvents} 件・最古 ${p.oldestPendingSeconds ?? 0} 秒` : `取得失敗 ${dash.status}`]);
  return report(checks);
}

function report(checks: [string, boolean, string][]): boolean {
  for (const [name, ok, detail] of checks) console.log(`${ok ? '✓' : '✗'} ${name}（${detail}）`);
  return checks.every(([, ok]) => ok);
}

const scenarios: Record<string, () => Promise<boolean>> = { browse, book, rush, check };
const run = scenarios[scenario ?? ''] ?? fail(`シナリオを指定してください: ${Object.keys(scenarios).join(' | ')}`);
const ok = await run();
console.log(ok ? '結果: 合格' : '結果: 不合格');
process.exit(ok ? 0 : 1);
