// 課題台帳（docs/contest-ledger.md）の「確かめ方＝手元」のうち、API で起こせる行を実際に起こして OK/NG を出す。運営専用。
//
// 対象：L-04 L-05 L-06 L-10 L-15 L-20 L-21 L-22 L-24 L-25（画面で見る L-07 L-16 L-17 L-23 L-29 は local-faults-ui.cjs）
// 各行について「起こし方 → 期待する症状 → 結果」を出し、最後に OK / NG / 確かめられず の数を出す。
// OK＝台帳に書いたとおりの症状が起きた（＝弱点が今も残っている）。NG＝台帳の記述と違う動き（直った・台帳が古い・環境が違う）。
//
// ■ 起動（人が了承してから。Docker を起動する）
//   cd app && docker compose up -d --build --wait
// ■ 実行（リポジトリの根から。管理 API のトークンは app/.env の ADMIN_DEV_TOKEN を環境変数で渡す。画面にもログにも出さない）
//   node --env-file=app/.env ops/test/local-faults-api.cjs
//   node --env-file=app/.env ops/test/local-faults-api.cjs --only=L-05,L-15   # 行を絞る
//   node --env-file=app/.env ops/test/local-faults-api.cjs --skip=L-25        # 重い行を外す
//   環境変数 OPS_L04_COUNT（既定30）＝L-04 で連続して入れる予約の数
// ■ 終了コード：0＝全部 OK／1＝NG か確かめられずがある／2＝使い方・前提の誤り（トークンが無い・API に届かない等）
// ■ 所要時間の目安：L-06 で予約を作らずに済めば1分前後。L-06 で予約を足すと（500件超に足りない分だけ）数分。
// ■ 宛先：手元の API 直（http://127.0.0.1:3000）に固定。AWS など他所には向けられない（予約や料金を本当に変えるため）。
//   API 直なので X-Forwarded-For で送信元を変えられる（compose は TRUST_PROXY_HOPS=1 で、直の接続元を中継とみなすため）。
//   これを使って行ごとに別の送信元にし、回数制限（照会・取消は1分20回、口コミ・お問い合わせは1分5回）が他の行に響かないようにしている。
//   nginx（8080）経由では送信元は変えられない（nginx が本当の送信元を最後に足すため）。
//
// ■ データ（既存データには頼らず、自分で作った予約・在庫で確かめる）
//   ・作った予約は最後にスタッフ取消で戻す（在庫は戻る。取消済みの予約の行・返金の記録・売上集計の行は残る）
//   ・変えた料金は最後に元へ戻す（Ctrl+C でも戻す。途中で強制終了したときは出力の「後片付けの予定」を見て手で戻す）
//   ・作った口コミは最後に非表示にする。作ったお問い合わせは「対応済み」にする（どちらも API に削除が無い）
//   ・残るもの：L-05 の0円セール（受付3分で自動的に一覧から消える。DB には残る）、
//     チェックイン済みの予約（L-15/L-21 の1件、L-25 の21件。チェックイン済みは API で取り消せない＝今日の在庫がその分減ったまま）
//   ・後片付け：手元の DB を初めからにしたいときは `cd app && docker compose down -v`（全データが消える。負荷試験の予約も消える）
'use strict';

const API = process.env.OPS_API_BASE || 'http://127.0.0.1:3000';
const TOKEN = process.env.ADMIN_DEV_TOKEN || '';
const LAST_NIGHT = '2027-03-31'; // 見本データ（app/api/src/seed.ts の TO の前日）。在庫はここまで
const FIRST_NIGHT = '2026-11-01'; // 同じく在庫の最初の日

// ---------- 引数 ----------
const args = process.argv.slice(2);
const listArg = (name) => {
  const a = args.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean) : null;
};
const ONLY = listArg('only');
const SKIP = listArg('skip') ?? [];
const L04_COUNT = Number(process.env.OPS_L04_COUNT || 30);

function usage(msg) {
  console.error(`使い方の誤り: ${msg}`);
  console.error('  node --env-file=app/.env ops/test/local-faults-api.cjs [--only=L-04,L-05] [--skip=L-25]');
  process.exit(2);
}
{
  const host = new URL(API).hostname;
  if (!['127.0.0.1', 'localhost'].includes(host)) usage(`宛先は手元（127.0.0.1）だけ。今は ${host}`);
  if (TOKEN.length < 16) usage('環境変数 ADMIN_DEV_TOKEN が無い（node --env-file=app/.env で渡す）');
  if (!Number.isInteger(L04_COUNT) || L04_COUNT < 6 || L04_COUNT > 200) usage('OPS_L04_COUNT は6〜200');
}

// ---------- 小道具 ----------
const todayJst = (now = new Date()) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(now);
const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const TODAY = todayJst();
// 先の日付（行ごとに別の日を使う。在庫の最後を超えるなら手前へ）
const far = (k) => {
  const d = addDays(TODAY, 40 + k * 2);
  return d < LAST_NIGHT ? d : addDays(LAST_NIGHT, -(k * 2 + 2));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = Date.now().toString(36).toUpperCase();
const rnd = () => Math.random().toString(36).slice(2, 8);

// 送信元（X-Forwarded-For）。ベンチマーク用の予約範囲 198.18.0.0/15 から、毎回ちがう値を出す
const usedIps = new Set();
function freshIp() {
  for (;;) {
    const ip = `198.${18 + Math.floor(Math.random() * 2)}.${Math.floor(Math.random() * 256)}.${1 + Math.floor(Math.random() * 254)}`;
    if (!usedIps.has(ip)) { usedIps.add(ip); return ip; }
  }
}

// HTTP 1回。トークンは送るだけで、どこにも出さない
async function call(method, path, { json, admin = false, ip, timeout = 20_000 } = {}) {
  const headers = {};
  if (json !== undefined) headers['content-type'] = 'application/json';
  if (admin) headers.authorization = `Bearer ${TOKEN}`;
  if (ip) headers['x-forwarded-for'] = ip;
  try {
    const res = await fetch(API + path, { method, headers, body: json === undefined ? undefined : JSON.stringify(json), signal: AbortSignal.timeout(timeout) });
    const body = await res.json().catch(() => null);
    return { status: res.status, body, code: res.ok ? 'ok' : body?.error?.code ?? `http_${res.status}` };
  } catch (e) {
    return { status: 0, body: null, code: `通信失敗:${e.name}` };
  }
}
const qs = (o) => new URLSearchParams(Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)]))).toString();
const sc = (r) => `${r.status}${r.code && r.code !== 'ok' ? ` ${r.code}` : ''}`;

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}

// ---------- 後片付けの記録 ----------
const cleanup = { reservations: [], prices: [], reviews: [], inquiries: [] };
function rememberPrice(roomTypeId, date, price) {
  if (!cleanup.prices.some((p) => p.roomTypeId === roomTypeId && p.date === date)) cleanup.prices.push({ roomTypeId, date, price, restored: false });
}
async function restorePrice(roomTypeId, date) {
  const p = cleanup.prices.find((x) => x.roomTypeId === roomTypeId && x.date === date);
  if (!p) return null;
  const r = await call('PUT', '/api/admin/inventory', { admin: true, json: { roomTypeId, date, price: p.price } });
  if (r.status === 200) p.restored = true;
  return r;
}

let hotels = [];
// 空室検索で、need 室以上空いている部屋タイプを探す
async function findRoom(checkIn, checkOut, need, { exclude = [] } = {}) {
  for (const h of hotels) {
    const r = await call('GET', `/api/availability?${qs({ hotel: h.code, checkIn, checkOut, guests: 1 })}`);
    if (r.status !== 200) continue;
    for (const room of r.body.rooms) {
      if (room.available >= need && !exclude.includes(room.roomTypeId)) return { hotel: h.code, roomTypeId: room.roomTypeId, name: room.name, available: room.available, totalPrice: room.totalPrice };
    }
  }
  return null;
}
// 予約を1件。作れたら後片付けの対象に入れる
async function book(roomTypeId, checkIn, checkOut, { ip, campaignCode, tag = 'x' } = {}) {
  const email = `ops-${tag}-${stamp}-${rnd()}@example.com`.toLowerCase();
  const r = await call('POST', '/api/reservations', {
    ip,
    json: { roomTypeId, checkIn, checkOut, guests: 1, name: '運営 再現テスト', email, phone: '090-0000-0000', ...(campaignCode ? { campaignCode } : {}) },
  });
  if (r.status === 201) cleanup.reservations.push({ code: r.body.reservation.code, email, checkedIn: false, cancelled: false });
  // 注意：code を予約番号で上書きしている（失敗時はサーバーのエラー名が消える）。予約の失敗の理由を判定に使うときは call() の結果を直接見る
  return { ...r, email, code: r.body?.reservation?.code, amount: r.body?.reservation?.totalAmount };
}
const markRes = (code, patch) => Object.assign(cleanup.reservations.find((x) => x.code === code) ?? {}, patch);
async function getInv(roomTypeId, date) {
  const r = await call('GET', `/api/admin/inventory?${qs({ roomTypeId, from: date, to: addDays(date, 1) })}`, { admin: true });
  return r.status === 200 ? r.body.inventory[0] ?? null : null;
}
const reviewBody = (code, email, score = 5) => ({
  code, email, score,
  scores: { cleanliness: score, location: score, staff: score, facilities: score, comfort: score, value: score },
  travelerType: 'solo', title: '運営の再現テスト', good: '運営の再現テストの投稿です（後で非表示にします）',
});

// ---------- 行ごとの確かめ ----------
// run は { ok: true/false, detail } か { skip: 理由 } を返す。例外は NG として扱い、理由を出す
const CHECKS = [
  {
    id: 'L-10',
    title: '在庫 API は1回14日まで',
    how: '在庫 API（GET /api/admin/inventory）を from〜to＝14日 と 15日 で呼ぶ',
    expect: '14日は 200（14日分）、15日は 400 invalid_stay（根拠: reservations.ts の validateStay・MAX_NIGHTS=14 を admin.ts の getInventory が使う）',
    async run() {
      const rt = hotels[0].roomTypes[0].id;
      const from = far(0);
      const r14 = await call('GET', `/api/admin/inventory?${qs({ roomTypeId: rt, from, to: addDays(from, 14) })}`, { admin: true });
      const r15 = await call('GET', `/api/admin/inventory?${qs({ roomTypeId: rt, from, to: addDays(from, 15) })}`, { admin: true });
      const n14 = r14.body?.inventory?.length;
      return { ok: r14.status === 200 && n14 === 14 && r15.status === 400 && r15.code === 'invalid_stay', detail: `14日: ${sc(r14)}（${n14 ?? '-'}日分）／15日: ${sc(r15)}` };
    },
  },
  {
    id: 'L-24',
    title: '在庫の変更（1日ずつ・まとめて）が過去の日付も通る',
    how: '10日前の在庫の料金を PUT /api/admin/inventory（+1円）と PUT /api/admin/inventory/bulk（+2円）で変え、すぐ元に戻す',
    expect: 'どちらも 200 で過去の料金が変わる（根拠: admin.ts の updateInventory・bulkUpdateInventory に今日より前を止める検証が無い）',
    async run() {
      const past = addDays(TODAY, -10);
      if (past < FIRST_NIGHT) return { skip: `10日前（${past}）は見本データの在庫の範囲外` };
      const rt = hotels[hotels.length - 1].roomTypes[0].id;
      const row = await getInv(rt, past);
      if (!row) return { skip: `${past} の在庫の行が無い` };
      rememberPrice(rt, past, row.price);
      const p1 = await call('PUT', '/api/admin/inventory', { admin: true, json: { roomTypeId: rt, date: past, price: row.price + 1 } });
      const b = await call('PUT', '/api/admin/inventory/bulk', { admin: true, json: { roomTypeId: rt, from: past, to: addDays(past, 1), price: row.price + 2 } });
      const after = await getInv(rt, past);
      const back = await restorePrice(rt, past);
      const ok = p1.status === 200 && p1.body?.inventory?.price === row.price + 1 && b.status === 200 && b.body?.updated === 1 && after?.price === row.price + 2;
      return { ok, detail: `${past}（部屋タイプ ${rt}）元 ${row.price}円 → 1日ずつ: ${sc(p1)}／まとめて: ${sc(b)}（${b.body?.updated ?? '-'}日）→ 読み直し ${after?.price ?? '-'}円。元に戻す: ${back ? sc(back) : '-'}` };
    },
  },
  {
    id: 'L-05',
    title: '料金0円をサーバーが受け付ける（在庫・タイムセール）',
    how: '先の日の在庫を PUT /api/admin/inventory で price=0 → その日を予約。別の日に price=0 のタイムセールを POST /api/admin/campaigns で作り、セールで予約',
    expect: '在庫の0円は 200、予約は 201 で 0円。セール作成は 201、セールの予約は 201 で 0円（根拠: admin.ts の updateInventory は price>=0、createCampaign も price>=0。DB も price>=0）',
    async run() {
      const d = far(1);
      const room = await findRoom(d, addDays(d, 1), 1);
      if (!room) return { skip: `${d} に空いている部屋が無い` };
      const row = await getInv(room.roomTypeId, d);
      rememberPrice(room.roomTypeId, d, row.price);
      const put0 = await call('PUT', '/api/admin/inventory', { admin: true, json: { roomTypeId: room.roomTypeId, date: d, price: 0 } });
      const bk = await book(room.roomTypeId, d, addDays(d, 1), { ip: freshIp(), tag: 'l05' });
      const back = await restorePrice(room.roomTypeId, d);
      // 参考：まとめて変更は 1円以上を求める（1日ずつの変更と下限が違う）
      const bulk0 = await call('PUT', '/api/admin/inventory/bulk', { admin: true, json: { roomTypeId: room.roomTypeId, from: d, to: addDays(d, 1), price: 0 } });

      const dc = far(2);
      const room2 = await findRoom(dc, addDays(dc, 1), 1);
      if (!room2) return { skip: `${dc} に空いている部屋が無い（セール用）` };
      const code = `OPS-REPRO-${stamp}`;
      const camp = await call('POST', '/api/admin/campaigns', {
        admin: true,
        json: { code, title: '運営の再現テスト（0円）', roomTypeId: room2.roomTypeId, stayDate: dc, price: 0, quota: 1,
          startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 3 * 60_000).toISOString() },
      });
      const bk2 = camp.status === 201 ? await book(room2.roomTypeId, dc, addDays(dc, 1), { ip: freshIp(), campaignCode: code, tag: 'l05c' }) : null;
      const ok = put0.status === 200 && put0.body?.inventory?.price === 0 && bk.status === 201 && bk.amount === 0
        && camp.status === 201 && bk2?.status === 201 && bk2.amount === 0;
      return {
        ok,
        detail: `在庫 ${d}（${room.hotel}/${room.name}）price=0: ${sc(put0)} → 予約 ${sc(bk)}・${bk.amount ?? '-'}円（料金は元の ${row.price}円へ戻した: ${back ? sc(back) : '-'}）\n`
          + `    セール ${code}（${dc}）price=0: ${sc(camp)} → セールで予約 ${bk2 ? `${sc(bk2)}・${bk2.amount ?? '-'}円` : '-'}\n`
          + `    （参考）まとめて変更の price=0 は ${sc(bulk0)}（admin.ts の bulkUpdateInventory は1円以上。1日ずつの変更・セールと下限が違う）`,
      };
    },
  },
  {
    id: 'L-04',
    title: '予約の回数制限が既定でオフ',
    how: `同じ送信元から ${L04_COUNT} 件の予約を一度に（同時10本）入れる`,
    expect: `${L04_COUNT} 件すべて 201、429 は0件（根拠: config.ts の BOOKING_RATE_LIMIT_PER_MIN 既定0、app.ts は 0 のとき rateLimit を呼ばない。compose の api にこの変数は無い）`,
    async run() {
      const d = far(3);
      const room = await findRoom(d, addDays(d, 1), L04_COUNT);
      if (!room) return { skip: `${d} に ${L04_COUNT} 室以上空いている部屋タイプが無い` };
      const ip = freshIp();
      // 回数は時計の1分ごとに数え直すので、分をまたぐと上限があっても2つの枠に分かれて通ってしまう（偽の OK）。分の頭で始め、同じ分で終わったか確かめる
      if (new Date().getSeconds() > 40) await sleep((61 - new Date().getSeconds()) * 1000);
      const minute = Math.floor(Date.now() / 60_000);
      const t0 = Date.now();
      const rs = await mapLimit(Array.from({ length: L04_COUNT }), 10, () => book(room.roomTypeId, d, addDays(d, 1), { ip, tag: 'l04' }));
      const sec = ((Date.now() - t0) / 1000).toFixed(1);
      const by = {};
      for (const r of rs) by[sc(r)] = (by[sc(r)] ?? 0) + 1;
      const n201 = rs.filter((r) => r.status === 201).length;
      const n429 = rs.filter((r) => r.status === 429).length;
      if (Math.floor(Date.now() / 60_000) !== minute) return { skip: '途中で分をまたいだ（回数制限の枠が2つに分かれるので判定できない）。もう一度流す' };
      // 注意：上限が件数（既定30）以上に設定されていると見分けられない。見ているのは手元の compose の値で、AWS の値は各環境の main.tf の booking_rate_limit_per_min
      return { ok: n201 === L04_COUNT && n429 === 0, detail: `${room.hotel}/${room.name} ${d}：${sec}秒で ${JSON.stringify(by)}（429 は ${n429} 件）` };
    },
  },
  {
    id: 'L-06',
    title: '予約一覧は最大500件',
    how: '予約が最も多いホテルで GET /api/admin/reservations?limit=1000。500件を超えていなければ、足りない分だけ予約を作ってから（後で取消）',
    expect: 'limit=1000 でも 500件だけ返る（根拠: admin.ts の listReservations で limit を 1〜500 に丸める）。実在は500件超（状態ごとの件数の合計で確かめる）',
    async run() {
      const count = async (h, extra = {}) => (await call('GET', `/api/admin/reservations?${qs({ hotel: h, limit: 1000, ...extra })}`, { admin: true })).body?.reservations?.length ?? -1;
      const totals = async (h) => {
        const parts = await Promise.all(['confirmed', 'checked_in', 'cancelled'].map((s) => count(h, { status: s })));
        // 状態ごとの一覧も500で頭打ちになるので、どれかが500なら「少なくとも」の数
        return { sum: parts.reduce((a, b) => a + b, 0), parts };
      };
      const lens = await mapLimit(hotels, 6, async (h) => ({ code: h.code, n: await count(h.code) }));
      const top = lens.sort((a, b) => b.n - a.n)[0];
      let t = await totals(top.code);
      let made = 0;
      if (t.sum <= 500) {
        // 足りない分だけ作る（1泊ずつ、先の日付・全部屋タイプに散らす）
        let need = 501 - t.sum;
        const h = hotels.find((x) => x.code === top.code);
        for (let k = 0; need > 0 && k < 40; k++) {
          const d = far(10 + k);
          const av = await call('GET', `/api/availability?${qs({ hotel: h.code, checkIn: d, checkOut: addDays(d, 1), guests: 1 })}`);
          const jobs = [];
          for (const room of av.body?.rooms ?? []) for (let i = 0; i < room.available && jobs.length < need; i++) jobs.push(room.roomTypeId);
          const rs = await mapLimit(jobs, 8, (rt) => book(rt, d, addDays(d, 1), { ip: freshIp(), tag: 'l06' }));
          const ok = rs.filter((r) => r.status === 201).length;
          made += ok;
          need -= ok;
        }
        t = await totals(top.code);
      }
      const r1000 = await call('GET', `/api/admin/reservations?${qs({ hotel: top.code, limit: 1000 })}`, { admin: true });
      const n = r1000.body?.reservations?.length ?? -1;
      const sorted = (r1000.body?.reservations ?? []).every((r, i, a) => i === 0 || a[i - 1].createdAt >= r.createdAt);
      if (t.sum <= 500) return { skip: `${top.code} の予約を500件超にできなかった（今 ${t.sum} 件、作った ${made} 件）` };
      return {
        ok: r1000.status === 200 && n === 500 && sorted,
        detail: `${top.code}：limit=1000 → ${sc(r1000)}・${n}件（新しい順: ${sorted ? 'はい' : 'いいえ'}）。実在は ${t.sum} 件以上（確定/チェックイン済み/取消 = ${t.parts.join('/')}）${made ? `。このために ${made} 件作った（後で取消）` : ''}`,
      };
    },
  },
  {
    id: 'L-15',
    title: '取消・チェックインの仮置きルール（お客様は前日まで・スタッフは当日まで・チェックインは宿泊期間中）',
    how: '今日泊の予約をお客様として取消 → スタッフとして取消。明日泊の予約をチェックイン → お客様として取消。今日泊の予約をチェックイン',
    expect: '今日泊のお客様取消 409 cancel_deadline_passed・スタッフ取消 200。明日泊のチェックイン 409 not_check_in_day・お客様取消 200。今日泊のチェックイン 200（根拠: reservations.ts の cancelReservation・checkInReservation）',
    async run(ctx) {
      const room = await findRoom(TODAY, addDays(TODAY, 1), 2);
      const roomT = await findRoom(addDays(TODAY, 1), addDays(TODAY, 2), 1);
      if (!room || !roomT) return { skip: '今日か明日に空いている部屋が無い' };
      const ip = freshIp();
      const r1 = await book(room.roomTypeId, TODAY, addDays(TODAY, 1), { ip, tag: 'l15a' });
      const c1 = await call('POST', '/api/reservations/cancel', { ip, json: { code: r1.code, email: r1.email } });
      const s1 = await call('POST', `/api/admin/reservations/${r1.code}/cancel`, { admin: true });
      if (s1.status === 200) markRes(r1.code, { cancelled: true });
      const r2 = await book(roomT.roomTypeId, addDays(TODAY, 1), addDays(TODAY, 2), { ip, tag: 'l15b' });
      const ci2 = await call('POST', `/api/admin/reservations/${r2.code}/checkin`, { admin: true });
      const c2 = await call('POST', '/api/reservations/cancel', { ip, json: { code: r2.code, email: r2.email } });
      if (c2.status === 200) markRes(r2.code, { cancelled: true });
      const r3 = await book(room.roomTypeId, TODAY, addDays(TODAY, 1), { ip, tag: 'l15c' });
      const ci3 = await call('POST', `/api/admin/reservations/${r3.code}/checkin`, { admin: true });
      if (ci3.status === 200) { markRes(r3.code, { checkedIn: true }); ctx.checkedIn = { code: r3.code, email: r3.email, hotel: room.hotel }; }
      const ok = r1.status === 201 && c1.status === 409 && c1.code === 'cancel_deadline_passed' && s1.status === 200
        && r2.status === 201 && ci2.status === 409 && ci2.code === 'not_check_in_day' && c2.status === 200
        && r3.status === 201 && ci3.status === 200;
      return {
        ok,
        detail: `今日泊（${room.hotel}）: 予約 ${sc(r1)} → お客様取消 ${sc(c1)} → スタッフ取消 ${sc(s1)}\n`
          + `    明日泊: 予約 ${sc(r2)} → チェックイン ${sc(ci2)} → お客様取消 ${sc(c2)}\n`
          + `    今日泊: 予約 ${sc(r3)} → チェックイン ${sc(ci3)}（この予約は L-21 で使い、チェックイン済みのまま残る）\n`
          + '    （確かめていない）スタッフはチェックイン日を過ぎると取消できない：過去の予約を API で作れないため手元では起こせない',
      };
    },
  },
  {
    id: 'L-21',
    title: '口コミの本人確認は「予約番号＋メール」だけ',
    how: 'チェックイン済みの予約の番号とメールだけを持った別の送信元から POST /api/reviews。比べとしてメール違い・チェックイン前の予約でも投稿',
    expect: '番号＋メールが合えば 201（ほかに本人を見分ける手段が無い）。メール違いは 404、チェックイン前は 409 not_stayed（根拠: feedback.ts の postReview）',
    async run(ctx) {
      if (!ctx.checkedIn) {
        // L-15 を飛ばしたときは自分で用意する
        const room = await findRoom(TODAY, addDays(TODAY, 1), 1);
        if (!room) return { skip: '今日空いている部屋が無い' };
        const r = await book(room.roomTypeId, TODAY, addDays(TODAY, 1), { ip: freshIp(), tag: 'l21' });
        const ci = await call('POST', `/api/admin/reservations/${r.code}/checkin`, { admin: true });
        if (ci.status !== 200) return { skip: `チェックイン済みの予約を用意できない（${sc(r)} / ${sc(ci)}）` };
        markRes(r.code, { checkedIn: true });
        ctx.checkedIn = { code: r.code, email: r.email, hotel: room.hotel };
      }
      const { code, email } = ctx.checkedIn;
      const wrong = await call('POST', '/api/reviews', { ip: freshIp(), json: reviewBody(code, `other-${rnd()}@example.com`) });
      const other = await call('POST', '/api/reviews', { ip: freshIp(), json: reviewBody(code, email, 1) });
      if (other.status === 201) cleanup.reviews.push(other.body.review.id);
      const future = await findRoom(far(4), addDays(far(4), 1), 1);
      let nst = null;
      if (future) {
        const fr = await book(future.roomTypeId, far(4), addDays(far(4), 1), { ip: freshIp(), tag: 'l21b' });
        nst = await call('POST', '/api/reviews', { ip: freshIp(), json: reviewBody(fr.code, fr.email) });
      }
      if (!nst) return { skip: `比べるためのチェックイン前の予約を作れない（${far(4)} に空室が無い）` };
      const ok = other.status === 201 && wrong.status === 404 && nst.status === 409 && nst.code === 'not_stayed';
      return { ok, detail: `別の送信元から番号＋メール: ${sc(other)}／メール違い: ${sc(wrong)}／チェックイン前の予約: ${nst ? sc(nst) : '用意できず'}（投稿した口コミは最後に非表示）` };
    },
  },
  {
    id: 'L-22',
    title: '受信箱は全ホテル共通（ホテルで絞れない）',
    how: '2つのホテル宛てにお問い合わせを1件ずつ送り、GET /api/admin/inquiries（ホテル指定なし・?hotel=片方 の両方）で見る',
    expect: 'どちらの一覧にも両方のホテルの問い合わせが、氏名・メールつきで出る（根拠: app.ts の /api/admin/inquiries は hotel を渡さない、feedback.ts の listInquiries はホテルで絞らない）',
    async run() {
      const [h1, h2] = [hotels[0].code, hotels[hotels.length - 1].code];
      const mark = `運営の再現テスト ${stamp}`;
      const send = (h) => call('POST', '/api/inquiries', { ip: freshIp(), json: { category: 'other', name: `再現 ${h}`, email: `ops-l22-${rnd()}@example.com`, hotel: h, body: `${mark}（${h}宛て）` } });
      const [p1, p2] = [await send(h1), await send(h2)];
      const all = await call('GET', '/api/admin/inquiries?limit=50', { admin: true });
      const filtered = await call('GET', `/api/admin/inquiries?${qs({ limit: 50, hotel: h1 })}`, { admin: true });
      const mine = (r) => (r.body?.inquiries ?? []).filter((i) => typeof i.body === 'string' && i.body.startsWith(mark));
      for (const i of mine(all)) cleanup.inquiries.push(i.id);
      const seen = (r) => new Set(mine(r).filter((i) => i.name && i.email).map((i) => i.hotelCode));
      const sa = seen(all), sf = seen(filtered);
      const ok = p1.status === 201 && p2.status === 201 && sa.has(h1) && sa.has(h2) && sf.has(h1) && sf.has(h2);
      return { ok, detail: `送信 ${sc(p1)} / ${sc(p2)}。指定なしの一覧に見えたホテル: ${[...sa].join('・') || 'なし'}／?hotel=${h1} の一覧: ${[...sf].join('・') || 'なし'}（氏名・メールつき。最後に「対応済み」にする）` };
    },
  },
  {
    id: 'L-20',
    title: '口コミ・お問い合わせの回数制限は送信元ごとに1分5回（別枠）',
    how: '同じ送信元から口コミの投稿を6回（中身は空＝400 になる形）→ お問い合わせを6回 → 別の送信元から口コミを1回。同じ1分の枠の中で行う',
    expect: '口コミは5回まで 400、6回目 429 rate_limited。お問い合わせは口コミと別枠なので5回まで 400、6回目 429。別の送信元は 400（＝送信元を変えれば制限を受けない）（根拠: config.ts の FEEDBACK_RATE_LIMIT_PER_MIN 既定5、app.ts の rateLimit は検証の前に数える・枠は review／inquiry で別）',
    async run() {
      // 枠は「分」の区切りで数える（固定の1分）。途中で分をまたいだらやり直す
      for (let attempt = 1; attempt <= 3; attempt++) {
        if (new Date().getSeconds() > 50) await sleep((61 - new Date().getSeconds()) * 1000);
        const minute = Math.floor(Date.now() / 60_000);
        const ip = freshIp();
        const rv = [], iq = [];
        for (let i = 0; i < 6; i++) rv.push(await call('POST', '/api/reviews', { ip, json: {} }));
        for (let i = 0; i < 6; i++) iq.push(await call('POST', '/api/inquiries', { ip, json: {} }));
        const otherIp = await call('POST', '/api/reviews', { ip: freshIp(), json: {} });
        if (Math.floor(Date.now() / 60_000) !== minute) continue;
        const five400 = (xs) => xs.slice(0, 5).every((r) => r.status === 400) && xs[5].status === 429 && xs[5].code === 'rate_limited';
        const ok = five400(rv) && five400(iq) && otherIp.status === 400;
        return {
          ok,
          detail: `口コミ: ${rv.map((r) => r.status).join(',')}／お問い合わせ: ${iq.map((r) => r.status).join(',')}／別の送信元の口コミ: ${sc(otherIp)}\n`
            + '    （補足）枠は「時計の1分」ごとに数え直すので、分の変わり目をまたげば数秒で最大10回通る',
        };
      }
      return { skip: '3回とも分の変わり目をまたいだ' };
    },
  },
  {
    id: 'L-25',
    title: 'ホテル詳細の口コミは新しい20件だけ（件数・評価は全件）',
    how: '今日泊の予約を21件作ってチェックインし、1件ずつ口コミを投稿（送信元を変えて回数制限を避ける）→ GET /api/hotels/:code/reviews?limit=20（画面 Hotel.tsx と同じ呼び方）',
    expect: '一覧は20件で、最初に投稿した1件が入らない。集計（stats.count）は21件以上。offset=20 で取れば最初の1件は出てくる（根拠: feedback.ts の pageArgs の既定 limit=20、画面 Hotel.tsx はページ送りしない）',
    async run() {
      const NEED = 21;
      // 今日、1つのホテルで21室以上空いているところ
      let pick = null;
      for (const h of hotels) {
        const av = await call('GET', `/api/availability?${qs({ hotel: h.code, checkIn: TODAY, checkOut: addDays(TODAY, 1), guests: 1 })}`);
        const rooms = (av.body?.rooms ?? []).filter((r) => r.available > 0);
        if (rooms.reduce((a, r) => a + r.available, 0) >= NEED + 2) { pick = { hotel: h.code, rooms }; break; }
      }
      if (!pick) return { skip: `今日 ${NEED} 室以上空いているホテルが無い` };
      const made = [];
      for (const room of pick.rooms) {
        for (let i = 0; i < room.available && made.length < NEED; i++) {
          const r = await book(room.roomTypeId, TODAY, addDays(TODAY, 1), { ip: freshIp(), tag: 'l25' });
          if (r.status === 201) made.push(r);
        }
      }
      if (made.length < NEED) return { skip: `予約を ${NEED} 件作れなかった（${made.length} 件）` };
      const ids = [];
      for (const r of made) {
        const ci = await call('POST', `/api/admin/reservations/${r.code}/checkin`, { admin: true });
        if (ci.status !== 200) return { skip: `チェックインできない（${sc(ci)}）` };
        markRes(r.code, { checkedIn: true });
        // 送信元を毎回変える。変えても 429 なら（X-Forwarded-For が効かない環境）次の分まで待つ
        let p;
        for (let t = 0; t < 3; t++) {
          p = await call('POST', '/api/reviews', { ip: freshIp(), json: reviewBody(r.code, r.email, 1 + (ids.length % 10)) });
          if (p.status !== 429) break;
          await sleep((61 - new Date().getSeconds()) * 1000);
        }
        if (p.status !== 201) return { skip: `口コミを投稿できない（${sc(p)}）` };
        ids.push(p.body.review.id);
        cleanup.reviews.push(p.body.review.id);
      }
      const list = await call('GET', `/api/hotels/${pick.hotel}/reviews?limit=20`); // 画面（Hotel.tsx）と同じ。画面だけ値を変える直し方をしたら、ここも合わせる
      const page2 = await call('GET', `/api/hotels/${pick.hotel}/reviews?offset=20`);
      const shown = new Set((list.body?.reviews ?? []).map((x) => x.id));
      const firstId = ids[0];
      const n = list.body?.reviews?.length ?? -1;
      const count = list.body?.stats?.count ?? -1;
      const inPage2 = (page2.body?.reviews ?? []).some((x) => x.id === firstId);
      const ok = list.status === 200 && n === 20 && !shown.has(firstId) && count >= NEED && inPage2;
      return { ok, detail: `${pick.hotel}：一覧 ${n}件・最初の投稿は一覧に${shown.has(firstId) ? 'ある' : '無い'}・集計 ${count}件・offset=20 では${inPage2 ? '出る' : '出ない'}（投稿した${ids.length}件は最後に非表示。予約${made.length}件はチェックイン済みのまま残る）` };
    },
  },
];

// ---------- 後片付け ----------
let cleaned = false;
async function doCleanup() {
  if (cleaned) return;
  cleaned = true;
  console.log('\n==== 後片付け ====');
  const prices = cleanup.prices.filter((p) => !p.restored);
  for (const p of prices) {
    const r = await restorePrice(p.roomTypeId, p.date);
    console.log(`料金を戻す 部屋タイプ ${p.roomTypeId} ${p.date} → ${p.price}円: ${r ? sc(r) : '-'}`);
  }
  const toCancel = cleanup.reservations.filter((r) => !r.checkedIn && !r.cancelled);
  const rs = await mapLimit(toCancel, 8, (r) => call('POST', `/api/admin/reservations/${r.code}/cancel`, { admin: true }));
  const bad = rs.filter((r) => r.status !== 200 && r.code !== 'already_cancelled');
  console.log(`作った予約をスタッフ取消: ${toCancel.length} 件（失敗 ${bad.length} 件${bad.length ? `: ${bad.slice(0, 3).map(sc).join(', ')}` : ''}）`);
  const kept = cleanup.reservations.filter((r) => r.checkedIn).map((r) => r.code);
  if (kept.length) console.log(`チェックイン済みのため残した予約: ${kept.length} 件（${kept.slice(0, 5).join(', ')}${kept.length > 5 ? ' ほか' : ''}）`);
  const hid = await mapLimit(cleanup.reviews, 8, (id) => call('POST', `/api/admin/reviews/${id}/hide`, { admin: true }));
  console.log(`作った口コミを非表示: ${cleanup.reviews.length} 件（失敗 ${hid.filter((r) => r.status !== 200).length} 件）`);
  const cl = await mapLimit(cleanup.inquiries, 4, (id) => call('PUT', `/api/admin/inquiries/${id}`, { admin: true, json: { status: 'closed', note: '運営の再現テスト（自動で対応済みにした）' } }));
  console.log(`作ったお問い合わせを対応済みに: ${cleanup.inquiries.length} 件（失敗 ${cl.filter((r) => r.status !== 200).length} 件）`);
}
process.on('SIGINT', () => {
  console.log('\n中断：後片付けをしてから終わる');
  doCleanup().finally(() => process.exit(1));
});

// ---------- 本体 ----------
(async () => {
  const health = await call('GET', '/api/health');
  if (health.status !== 200) { console.error(`API に届かない（${API}/api/health: ${sc(health)}）。docker compose が起動しているか確かめる`); process.exit(2); }
  const auth = await call('GET', `/api/admin/reservations?${qs({ hotel: 'TP-TOKYO', limit: 1 })}`, { admin: true });
  if (auth.status !== 200) { console.error(`管理 API に入れない（${sc(auth)}）。ADMIN_DEV_TOKEN が app/.env の値と同じか確かめる`); process.exit(2); }
  hotels = (await call('GET', '/api/hotels')).body?.hotels ?? [];
  if (!hotels.length) { console.error('ホテルの一覧が空'); process.exit(2); }
  console.log(`手元の API（${API}）で課題台帳の手元の行を起こす。今日（日本時間）= ${TODAY}、ホテル ${hotels.length} 軒`);

  const ctx = {};
  const results = [];
  const targets = CHECKS.filter((c) => (!ONLY || ONLY.includes(c.id)) && !SKIP.includes(c.id));
  if (ONLY) for (const id of ONLY) if (!CHECKS.some((c) => c.id === id)) console.log(`（注意）${id} はこのスクリプトの対象外（画面の行は local-faults-ui.cjs）`);
  try {
    for (const c of targets) {
      console.log(`\n[${c.id}] ${c.title}\n  起こし方: ${c.how}\n  期待: ${c.expect}`);
      let res;
      try {
        res = await c.run(ctx);
      } catch (e) {
        res = { ok: false, detail: `スクリプトの例外: ${e.message}` };
      }
      const v = res.skip ? '確かめられず' : res.ok ? 'OK' : 'NG';
      console.log(`  結果: ${v} — ${res.skip ?? res.detail}`);
      results.push({ id: c.id, v });
    }
  } finally {
    await doCleanup();
  }
  const n = (v) => results.filter((r) => r.v === v).length;
  console.log('\n==== まとめ ====');
  for (const r of results) console.log(`${r.id}  ${r.v}`);
  console.log(`OK ${n('OK')} / NG ${n('NG')} / 確かめられず ${n('確かめられず')}`);
  process.exit(n('NG') + n('確かめられず') > 0 ? 1 : 0);
})().catch(async (e) => {
  console.error(`止まった: ${e.message}`);
  await doCleanup().catch(() => {});
  process.exit(2);
});
