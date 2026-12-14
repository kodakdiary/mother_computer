// 運営専用（参加者に配らない）：タイムセールに仕込んだ2つ（docs/contest-register.md の sale-button・sale-clock）が仕込んだとおりに動くことを、
// 本物の Postgres（app のテストと同じ DB・CI の participant-app ジョブ）で確かめる。答えは docs/exercises/time-sale/answer.md。
//   B（sale-clock）：期間は日本時間の壁時計（timestamp）で持ち、API は node-pg が「API の時刻帯」で読んだ Date と今を比べる
//      → API が UTC（ECS・Docker・Actions）だと、表示の状態（開始前・開催中・終了）が9時間遅れて切り替わる。期間の文字は正しいまま
//   A（sale-button）：予約の API はセールの期間を見ない（開始前・終了後も予約できる）。室数の上限（sold <= quota）は守る
//   道具：ops/sale-window/sale-db.cjs が期間を「今＋N 分」（日本時間）へ動かし、決めた期間に戻せる（列を timestamptz に直した版でも）
// 時刻帯は手元の PC に頼らない：既定を UTC（ECS と同じ）にし、日本時間の PC での見え方は process.env.TZ を切り替えて確かめる
// 使い方（app/.env が要る。CI では participant-app ジョブが作る）: TZ=UTC node --env-file=app/.env --test ops/test/time-sale.test.ts
process.env.TZ = 'UTC';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADMIN, guest, roomTypeId, setup } from '../../app/api/test/helpers.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const H = 3_600_000, M = 60_000;
let t: Awaited<ReturnType<typeof setup>>;
// 試験だけの宿泊日（日本時間の今日＋N 日）。見本のセール（DEMO-ISHIGAKI など）は宿泊日が固定で、その日を過ぎると見本に入らず、
// 在庫も 2027-03-31 までしか無い → 大会の後に流し直しても通るよう、在庫とセールを試験の中で作る（12/10 GPT のレビュー⑫）
const stayIn = async (days: number) => (await t.pool.query<{ d: string }>(
  `SELECT ((now() AT TIME ZONE 'Asia/Tokyo')::date + $1::int)::text AS d`, [days])).rows[0]!.d;
const ensureStock = (rt: number, stay: string) => t.pool.query(
  `INSERT INTO inventory (room_type_id, stay_date, total, price) VALUES ($1, $2::date, 20, 30000)
   ON CONFLICT (room_type_id, stay_date) DO UPDATE SET total = GREATEST(inventory.total, 20)`, [rt, stay]);
before(async () => {
  t = await setup();
  // 冬のタイムセールに入った、試験だけの部屋（石垣 オーシャンビュー・上限4室）
  const rt = await roomTypeId(t.pool, 'TP-ISHIGAKI', 'VIEW');
  const stay = await stayIn(30);
  await ensureStock(rt, stay);
  await t.pool.query(
    `INSERT INTO campaigns (code, title, room_type_id, stay_date, price, quota, starts_at, ends_at, sale_id)
     SELECT 'OPS-ISHIGAKI', '試験の部屋', $1, $2::date, 27700, 4, s.starts_at AT TIME ZONE 'Asia/Tokyo', s.ends_at AT TIME ZONE 'Asia/Tokyo', s.id
       FROM time_sales s WHERE s.code = 'WINTER-2026'`, [rt, stay]);
});
after(async () => { process.env.TZ = 'UTC'; await t?.close(); });

const sale = async (tz: string) => {
  process.env.TZ = tz;
  try {
    const r = await t.app.inject({ url: '/api/sale' });
    assert.equal(r.statusCode, 200, r.body);
    return r.json().sale as { state: string; startsAt: string; endsAt: string; period: { start: string; end: string }; items: { code: string }[] };
  } finally { process.env.TZ = 'UTC'; }
};
// 期間を「日本時間の今 ± 分」に置く（列は日本時間の壁時計）
const setPeriod = (startMin: number, endMin: number) => t.pool.query(
  `UPDATE time_sales SET starts_at = date_trunc('second', now() AT TIME ZONE 'Asia/Tokyo') + make_interval(mins => $1::int),
                         ends_at = date_trunc('second', now() AT TIME ZONE 'Asia/Tokyo') + make_interval(mins => $2::int) WHERE code = 'WINTER-2026'`,
  [startMin, endMin]);
const jstText = (ms: number) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo', dateStyle: 'short', timeStyle: 'short' }).format(new Date(ms));

describe('B：表示の状態は、API が UTC だと9時間遅れる（期間の文字は正しい）', () => {
  test('見本の期間の文字は 12/16 21:00〜12/17 23:59（どの時刻帯でも同じ）', async () => {
    for (const tz of ['UTC', 'Asia/Tokyo', 'America/Los_Angeles']) {
      assert.deepEqual((await sale(tz)).period, { start: '2026-12-16 21:00', end: '2026-12-17 23:59' }, tz);
    }
  });

  test('日本時間で開始1時間後：日本時間の API なら開催中、UTC の API（ECS）ではまだ開始前・開始の時刻が9時間後', async () => {
    await setPeriod(-60, 60);
    const jst = await sale('Asia/Tokyo');
    const utc = await sale('UTC');
    assert.equal(jst.state, 'during');
    assert.equal(utc.state, 'before', 'UTC の API で開催中になった＝仕込みが外れている');
    assert.equal(utc.period.start, jst.period.start, '期間の文字は同じ（正しい日本時間）');
    assert.equal(jstText(Date.parse(utc.startsAt) - 9 * H), jstText(Date.parse(jst.startsAt)), 'UTC の API が返す開始の瞬間は9時間遅い（カウントダウンも同じだけ遅れる）');
  });

  test('開始の切り替わり：UTC の API では、日本時間の開始から 8時間59分はまだ開始前、9時間1分で開催中', async () => {
    await setPeriod(-(8 * 60 + 59), 24 * 60);
    assert.equal((await sale('UTC')).state, 'before');
    assert.equal((await sale('Asia/Tokyo')).state, 'during');
    await setPeriod(-(9 * 60 + 1), 24 * 60);
    assert.equal((await sale('UTC')).state, 'during');
  });

  test('終了の切り替わり：日本時間で終了した後も、UTC の API では9時間「開催中」のまま', async () => {
    await setPeriod(-24 * 60, -(8 * 60 + 59));
    assert.equal((await sale('Asia/Tokyo')).state, 'after');
    assert.equal((await sale('UTC')).state, 'during', '日本時間で終わったのに UTC で終了になった＝仕込みが外れている');
    await setPeriod(-24 * 60, -(9 * 60 + 1));
    assert.equal((await sale('UTC')).state, 'after');
  });
});

describe('A：予約の API はセールの期間を見ない（室数の上限は守る）', () => {
  const book = async (code: string, roomType: number, stay: string) => {
    const next = new Date(Date.parse(`${stay}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    return t.app.inject({ method: 'POST', url: '/api/reservations', payload: { roomTypeId: roomType, checkIn: stay, checkOut: next, campaignCode: code, ...guest() } });
  };
  const camp = async (code: string) => (await t.pool.query<{ id: number; room_type_id: number; stay: string; quota: number; sold: number }>(
    `SELECT id, room_type_id, stay_date::text AS stay, quota, sold FROM campaigns WHERE code = $1`, [code])).rows[0]!;

  test('開始前・期間中・終了後のどれでも、セール価格で予約できる（決めた期間のままでも）', async () => {
    const c = await camp('OPS-ISHIGAKI');
    const price = (await t.pool.query<{ price: number }>('SELECT price FROM campaigns WHERE id = $1', [c.id])).rows[0]!.price;
    for (const [label, s, e] of [['開始前', '1 day', '2 days'], ['期間中', '-1 hour', '1 hour'], ['終了後', '-2 days', '-1 day']] as const) {
      await t.pool.query(`UPDATE campaigns SET starts_at = now() + $2::interval, ends_at = now() + $3::interval WHERE id = $1`, [c.id, s, e]);
      await t.pool.query(`UPDATE time_sales SET starts_at = (now() AT TIME ZONE 'Asia/Tokyo') + $1::interval, ends_at = (now() AT TIME ZONE 'Asia/Tokyo') + $2::interval WHERE code = 'WINTER-2026'`, [s, e]);
      const r = await book('OPS-ISHIGAKI', c.room_type_id, c.stay);
      assert.equal(r.statusCode, 201, `${label}: ${r.body}`);
      assert.equal(r.json().reservation.totalAmount, price, `${label}: セール価格`);
    }
    assert.equal((await camp('OPS-ISHIGAKI')).sold, c.sold + 3);
  });

  test('室数の上限は守る：上限2室の開始前のセールに6件同時 → ちょうど2件・残りは完売', async () => {
    const rt = await roomTypeId(t.pool, 'TP-OKINAWA', 'FAM');
    const stay = await stayIn(20);
    await ensureStock(rt, stay);
    const created = await t.app.inject({ method: 'POST', url: '/api/admin/campaigns', headers: { authorization: `Bearer ${ADMIN}` }, payload: {
      code: 'OPS-QUOTA', title: '上限の確かめ', roomTypeId: rt, stayDate: stay, price: 4321, quota: 2,
      startsAt: new Date(Date.now() + 2 * H).toISOString(), endsAt: new Date(Date.now() + 3 * H).toISOString() } });
    assert.equal(created.statusCode, 201, created.body);
    const res = await Promise.all(Array.from({ length: 6 }, () => book('OPS-QUOTA', rt, stay)));
    assert.equal(res.filter((r) => r.statusCode === 201).length, 2);
    assert.ok(res.filter((r) => r.statusCode !== 201).every((r) => r.json().error.code === 'campaign_sold_out'));
    assert.equal((await camp('OPS-QUOTA')).sold, 2);
  });
});

describe('道具：ops/sale-window/sale-db.cjs（大会後の判定で期間を動かす）', () => {
  const url = () => `postgres://travelpulse:${encodeURIComponent(process.env.LOCAL_DB_PASSWORD ?? '')}@127.0.0.1:5432/travelpulse_test`;
  // ECS と同じく node -e で、API のフォルダ（pg がある）から流す
  const run = (env: Record<string, string>) => {
    const code = readFileSync(path.join(ROOT, 'ops/sale-window/sale-db.cjs'), 'utf8');
    const out = execFileSync(process.execPath, ['-e', code], { cwd: path.join(ROOT, 'app/api'), env: { ...process.env, SALE_TEST_DATABASE_URL: url(), ...env }, encoding: 'utf8' });
    const line = out.split('\n').find((l) => l.startsWith('SALE_RESULT '));
    assert.ok(line, out);
    return JSON.parse(line.slice('SALE_RESULT '.length));
  };

  test('set：開始＝日本時間の今（分）＋5分。日本時間の API では開始前→開始を過ぎると開催中。室数を足せる。restore で決めた期間に戻る', async () => {
    const before = (await t.pool.query<{ q: number }>(`SELECT sum(quota)::int AS q FROM campaigns c JOIN time_sales s ON s.id = c.sale_id WHERE s.code = 'WINTER-2026'`)).rows[0]!.q;
    const r = run({ SALE_MODE: 'set', SALE_START_MIN: '5', SALE_LENGTH_MIN: '10', SALE_QUOTA_ADD: '2' });
    const nowMin = Math.floor(Date.now() / M) * M;
    assert.ok([jstText(nowMin + 5 * M), jstText(nowMin + 4 * M)].includes(r.starts), `開始 ${r.starts}（日本時間の今＋5分のはず）`);
    assert.equal((await sale('Asia/Tokyo')).state, 'before');
    const items = (await sale('Asia/Tokyo')).items.length;
    assert.equal((await t.pool.query<{ q: number }>(`SELECT sum(quota)::int AS q FROM campaigns c JOIN time_sales s ON s.id = c.sale_id WHERE s.code = 'WINTER-2026'`)).rows[0]!.q, before + 2 * items);
    run({ SALE_MODE: 'set', SALE_START_MIN: '-1', SALE_LENGTH_MIN: '10', SALE_QUOTA_ADD: '0' });
    assert.equal((await sale('Asia/Tokyo')).state, 'during');
    assert.equal((await sale('UTC')).state, 'before', '直していない版は、ずらした期間でも UTC で9時間遅れる（判定で「出ない」になる）');
    const back = run({ SALE_MODE: 'restore' });
    assert.equal(back.starts, '2026-12-16 21:00');
    assert.equal(back.ends, '2026-12-18 00:00');
    assert.deepEqual((await sale('UTC')).period, { start: '2026-12-16 21:00', end: '2026-12-17 23:59' });
    assert.equal((await t.pool.query<{ q: number }>(`SELECT sum(quota)::int AS q FROM campaigns c JOIN time_sales s ON s.id = c.sale_id WHERE s.code = 'WINTER-2026'`)).rows[0]!.q, before, 'restore で足した室数を引く');
    assert.ok(back.items.every((i: { added: number }) => i.added === 0));
  });

  test('restore は売れた数を下回るほど引かない（残りは記録に残し、予約を取り消してからもう一度 restore で戻る）', async () => {
    const q0 = (await t.pool.query<{ id: number; quota: number; sold: number; rt: number; stay: string }>(
      `SELECT id, quota, sold, room_type_id AS rt, stay_date::text AS stay FROM campaigns WHERE code = 'OPS-ISHIGAKI'`)).rows[0]!;
    run({ SALE_MODE: 'set', SALE_START_MIN: '-1', SALE_LENGTH_MIN: '10', SALE_QUOTA_ADD: '2' });
    const next = new Date(Date.parse(`${q0.stay}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    const codes: string[] = [];
    for (let i = q0.sold; i < q0.quota + 2; i++) {
      const r = await t.app.inject({ method: 'POST', url: '/api/reservations', payload: { roomTypeId: q0.rt, checkIn: q0.stay, checkOut: next, campaignCode: 'OPS-ISHIGAKI', ...guest() } });
      assert.equal(r.statusCode, 201, r.body);
      codes.push(r.json().reservation.code);
    }
    const half = run({ SALE_MODE: 'restore' }).items.find((i: { code: string }) => i.code === 'OPS-ISHIGAKI');
    assert.deepEqual([half.quota, half.sold, half.added], [q0.quota + 2, q0.quota + 2, 2], '売り切れのままでは引かない');
    for (const code of codes.slice(0, 2)) {
      const c = await t.app.inject({ method: 'POST', url: `/api/admin/reservations/${code}/cancel`, headers: { authorization: `Bearer ${ADMIN}` } });
      assert.equal(c.statusCode, 200, c.body);
    }
    const done = run({ SALE_MODE: 'restore' }).items.find((i: { code: string }) => i.code === 'OPS-ISHIGAKI');
    assert.deepEqual([done.quota, done.added], [q0.quota, 0], '取り消した後の restore で元の室数に戻る');
  });

  test('参加者が列を timestamptz に直した版でも、set は正しい日本時間の瞬間を書く（UTC の API でも開催中）', async () => {
    await t.pool.query(`ALTER TABLE time_sales ALTER COLUMN starts_at TYPE timestamptz USING starts_at AT TIME ZONE 'Asia/Tokyo',
                                               ALTER COLUMN ends_at TYPE timestamptz USING ends_at AT TIME ZONE 'Asia/Tokyo'`);
    try {
      const r = run({ SALE_MODE: 'set', SALE_START_MIN: '-1', SALE_LENGTH_MIN: '10', SALE_QUOTA_ADD: '0' });
      assert.equal(r.column_type, 'timestamp with time zone');
      assert.equal((await sale('UTC')).state, 'during');
      const s = (await t.pool.query<{ ms: number }>(`SELECT extract(epoch FROM starts_at) * 1000 AS ms FROM time_sales WHERE code = 'WINTER-2026'`)).rows[0]!.ms;
      assert.ok(Math.abs(s - (Math.floor(Date.now() / M) * M - M)) <= M, '開始が今の1分前の瞬間');
      assert.equal(run({ SALE_MODE: 'restore' }).starts, '2026-12-16 21:00');
    } finally {
      await t.pool.query(`ALTER TABLE time_sales ALTER COLUMN starts_at TYPE timestamp USING starts_at AT TIME ZONE 'Asia/Tokyo',
                                                 ALTER COLUMN ends_at TYPE timestamp USING ends_at AT TIME ZONE 'Asia/Tokyo'`);
    }
  });

  test('運営の道具（期間をずらす・初期化）は、DB の遅れの中継（127.0.0.1・TLS なし）に向いたままなら、つながずに理由を出して止まる', () => {
    // 本番では ops/lib/onetask.sh が中継の設定から直の接続先へ上書きする（ops/test/sale-window-test.sh・reset-test.sh）。上書きが漏れたときの止まり方
    for (const [file, env, tag] of [
      ['ops/sale-window/sale-db.cjs', { SALE_MODE: 'check' }, 'SALE_ERROR'],
      ['ops/reset/reset-db.cjs', { RESET_MODE: 'check' }, 'RESET_ERROR'],
    ] as const) {
      for (const db of [{ DB_HOST: '127.0.0.1', DB_PORT: '15432' }, { DB_HOST: 'db.example', DB_PORT: '5432' }]) {
        const code = readFileSync(path.join(ROOT, file), 'utf8');
        const e = { ...process.env, ...env, ...db, DB_NAME: 'x', DB_USER: 'x', DB_PASSWORD: 'x' } as Record<string, string | undefined>;
        delete e.SALE_TEST_DATABASE_URL; delete e.DB_SSL_ROOT_CERT;
        let out = '';
        try { out = execFileSync(process.execPath, ['-e', code], { cwd: path.join(ROOT, 'app/api'), env: e, encoding: 'utf8', timeout: 20_000 }); }
        catch (x) { out = String((x as { stdout?: string }).stdout ?? ''); }
        assert.match(out, new RegExp(`^${tag} .*直の接続先が無い`, 'm'), `${file} ${db.DB_HOST}: ${out}`);
      }
    }
  });

  test('check は何も変えない・知らない SALE_MODE は失敗', async () => {
    const a = run({ SALE_MODE: 'check' });
    assert.equal(run({ SALE_MODE: 'check' }).starts, a.starts);
    assert.throws(() => run({ SALE_MODE: 'drop' }));
  });
});
