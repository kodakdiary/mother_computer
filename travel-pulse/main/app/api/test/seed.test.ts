// AWS で API が複数台同時に起動しても、初期データは1回だけ入る（SEED_ON_START）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { migrate } from '../src/migrate.ts';
import { CAMPAIGNS, OPERATORS, reviewSeed, seed } from '../src/seed.ts';
import { todayJst } from '../src/reservations.ts';

// 見本のセールは宿泊日を過ぎたものを入れない。期待する件数はその日の日付で決まる
const LIVE_CAMPAIGNS = CAMPAIGNS.filter((c) => c.stay > todayJst()).length;

const PW = process.env.LOCAL_DB_PASSWORD;
if (!PW) throw new Error('LOCAL_DB_PASSWORD が未設定です（npm test で実行してください）');
const base = `postgres://travelpulse:${encodeURIComponent(PW)}@127.0.0.1:5432`;
const DB = 'travelpulse_seedtest';

test('3台が同時に初期データを入れようとしても、入るのは1回だけ', async () => {
  const admin = new pg.Client({ connectionString: `${base}/travelpulse` });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DB}`);
  try {
    const url = `${base}/${DB}`;
    await migrate(url);
    const results = await Promise.all([seed(url), seed(url), seed(url)]);
    assert.equal(results.filter(Boolean).length, 1);
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    const { rows } = await c.query<{ hotels: number; campaigns: number }>(
      'SELECT (SELECT COUNT(*) FROM hotels)::int AS hotels, (SELECT COUNT(*) FROM campaigns)::int AS campaigns',
    );
    await c.end();
    assert.deepEqual(rows[0], { hotels: 24, campaigns: LIVE_CAMPAIGNS });
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.end();
  }
});

// ホテルを増やしたとき、すでに動いている DB にも「無いホテルだけ」足す。既存の在庫・料金・予約には触らない
test('既存の DB には無いホテル・セールだけを足し、既存のデータは変えない', async () => {
  const admin = new pg.Client({ connectionString: `${base}/travelpulse` });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DB}`);
  try {
    const url = `${base}/${DB}`;
    await migrate(url);
    assert.equal(await seed(url), true);
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    // 運営が変えた料金（既存データ）と、後から増えたホテル（ここでは消して「まだ無い」状態を作る）
    await c.query(`UPDATE inventory SET price = 12345 WHERE stay_date = '2026-12-01' AND room_type_id = (SELECT rt.id FROM room_types rt JOIN hotels h ON h.id = rt.hotel_id WHERE h.code = 'TP-TOKYO' AND rt.code = 'STD')`);
    await c.query(`DELETE FROM reviews WHERE hotel_id = (SELECT id FROM hotels WHERE code = 'TP-MIYAKO')`);
    await c.query(`DELETE FROM reservations WHERE hotel_id = (SELECT id FROM hotels WHERE code = 'TP-MIYAKO')`);
    await c.query(`DELETE FROM inventory WHERE room_type_id IN (SELECT rt.id FROM room_types rt JOIN hotels h ON h.id = rt.hotel_id WHERE h.code = 'TP-MIYAKO')`);
    await c.query(`DELETE FROM room_types WHERE hotel_id = (SELECT id FROM hotels WHERE code = 'TP-MIYAKO')`);
    await c.query(`DELETE FROM hotels WHERE code = 'TP-MIYAKO'`);
    await c.query(`DELETE FROM campaigns WHERE code = 'DEMO-HAKONE'`);
    const before = (await c.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM inventory')).rows[0]!.n;

    assert.equal(await seed(url), true, '足りないホテルを足したら true');
    assert.equal(await seed(url), false, '全部そろっていれば何もしない');

    const { rows } = await c.query<{ hotels: number; campaigns: number; price: number; miyako: number; inv: number }>(
      `SELECT (SELECT COUNT(*) FROM hotels)::int AS hotels, (SELECT COUNT(*) FROM campaigns)::int AS campaigns,
              (SELECT price FROM inventory i JOIN room_types rt ON rt.id = i.room_type_id JOIN hotels h ON h.id = rt.hotel_id
                WHERE h.code = 'TP-TOKYO' AND rt.code = 'STD' AND i.stay_date = '2026-12-01') AS price,
              (SELECT COUNT(*) FROM room_types rt JOIN hotels h ON h.id = rt.hotel_id WHERE h.code = 'TP-MIYAKO')::int AS miyako,
              (SELECT COUNT(*) FROM inventory)::int AS inv`,
    );
    await c.end();
    assert.equal(rows[0]!.hotels, 24);
    assert.equal(rows[0]!.campaigns, LIVE_CAMPAIGNS);
    assert.equal(rows[0]!.price, 12345, '既存の料金は上書きしない');
    assert.equal(rows[0]!.miyako, 4);
    assert.ok(rows[0]!.inv > before, '足したホテルの在庫が入る');
    const rv = new pg.Client({ connectionString: url });
    await rv.connect();
    const n = (await rv.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM reviews')).rows[0]!.n;
    await rv.end();
    assert.equal(n, reviewSeed().rows.length, '足したホテルの口コミの見本も入り直す（二重にはならない）');
    // 見本のセールは宿泊日の0時（日本時間）までに受付を終える（泊まれなくなったセールを出し続けない）
    const late = await new pg.Client({ connectionString: url });
    await late.connect();
    const bad = (await late.query(`SELECT code FROM campaigns WHERE ends_at > (stay_date::timestamp AT TIME ZONE 'Asia/Tokyo')`)).rows;
    await late.end();
    assert.deepEqual(bad, [], '宿泊日を過ぎても受付中のセールがある');
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.end();
  }
});

// 予約プラットフォーム化（12/4）：宿泊事業者を入れ、全ホテルに持ち主を付ける。前の版で入れた（持ち主の無い）ホテルにも付けるが、名前は変えない
test('宿泊事業者を入れ、全ホテルに持ち主を付ける（前の版のホテルは名前を変えずに持ち主だけ付ける）', async () => {
  const admin = new pg.Client({ connectionString: `${base}/travelpulse` });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DB}`);
  try {
    const url = `${base}/${DB}`;
    await migrate(url);
    assert.equal(await seed(url), true);
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    const counts = async () => (await c.query<{ ops: number; orphans: number; owners: number }>(
      `SELECT (SELECT COUNT(*) FROM operators)::int AS ops,
              (SELECT COUNT(*) FROM hotels WHERE operator_id IS NULL)::int AS orphans,
              (SELECT COUNT(DISTINCT operator_id) FROM hotels)::int AS owners`)).rows[0]!;
    assert.deepEqual(await counts(), { ops: OPERATORS.length, orphans: 0, owners: OPERATORS.length }, '全社がどれかのホテルを持ち、持ち主の無いホテルは無い');
    // 前の版の DB を作る：持ち主を外し、名前を古いものにする
    await c.query(`UPDATE hotels SET operator_id = NULL, name = '旧い名前のホテル' WHERE code = 'TP-TOKYO'`);
    assert.equal(await seed(url), true, '持ち主を付けたら true');
    const t = (await c.query<{ name: string; op: string }>(
      `SELECT h.name, o.code AS op FROM hotels h JOIN operators o ON o.id = h.operator_id WHERE h.code = 'TP-TOKYO'`)).rows[0]!;
    assert.deepEqual(t, { name: '旧い名前のホテル', op: 'VELTORIA' }, '持ち主は付くが、名前は変えない（名前の入れ替えは全部の初期化で行う）');
    assert.equal(await seed(url), false, '全部そろっていれば何もしない');
    await c.end();
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.end();
  }
});

// 口コミの見本：1件ずつ宿泊済みの予約が付き、在庫・決済・売上・キューには何も足さない（売上の集計に混ざらない）
test('口コミの見本は宿泊済みの過去の予約に付き、在庫・決済・売上・キューに触れない', async () => {
  const admin = new pg.Client({ connectionString: `${base}/travelpulse` });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DB}`);
  try {
    const url = `${base}/${DB}`;
    await migrate(url);
    assert.equal(await seed(url), true);
    const c = new pg.Client({ connectionString: url });
    c.on('error', () => {}); // 片付けの DROP … FORCE で切られても、本当の失敗の理由を隠さない
    await c.connect();
    try {
      const want = reviewSeed().rows.length;
      assert.ok(want >= 1000, `口コミの見本が少ない（${want}件）`);
      const r = (await c.query(
        `SELECT (SELECT COUNT(*) FROM reviews)::int AS reviews,
                (SELECT COUNT(*) FROM reservations)::int AS reservations,
                (SELECT COUNT(*) FROM reservations WHERE status <> 'checked_in')::int AS not_stayed,
                (SELECT COUNT(*) FROM reservations WHERE check_out > (SELECT MIN(stay_date) FROM inventory))::int AS overlaps_inventory,
                (SELECT COUNT(*) FROM reservations r LEFT JOIN reviews rv ON rv.reservation_id = r.id WHERE rv.id IS NULL)::int AS without_review,
                (SELECT COUNT(*) FROM reviews rv JOIN reservations r ON r.id = rv.reservation_id WHERE rv.hotel_id <> r.hotel_id OR rv.created_at < (r.check_out::timestamp AT TIME ZONE 'Asia/Tokyo'))::int AS bad_link,
                (SELECT COALESCE(SUM(booked), 0) FROM inventory)::int AS booked,
                (SELECT COUNT(*) FROM payments)::int AS payments, (SELECT COUNT(*) FROM daily_sales)::int AS daily_sales,
                (SELECT COUNT(*) FROM outbox)::int AS outbox,
                (SELECT COUNT(*) FROM hotels h WHERE NOT EXISTS (SELECT 1 FROM reviews rv WHERE rv.hotel_id = h.id))::int AS hotels_without_reviews`,
      )).rows[0];
      assert.deepEqual(r, { reviews: want, reservations: want, not_stayed: 0, overlaps_inventory: 0, without_review: 0, bad_link: 0,
        booked: 0, payments: 0, daily_sales: 0, outbox: 0, hotels_without_reviews: 0 });
      // 2回目は何も足さない（起動のたびに増えない）
      assert.equal(await seed(url), false);
      assert.equal((await c.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM reviews')).rows[0]!.n, want);
    } finally {
      await c.end();
    }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.end();
  }
});

// 起動時（strict: false）は、口コミの見本が入らなくても起動を止めない（見本の口コミだけ取り消してエラーを記録）。テスト・初期化の既定（strict）は止める
test('口コミの見本が入らないとき：起動時は続け、既定では止める', async () => {
  const admin = new pg.Client({ connectionString: `${base}/travelpulse` });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DB}`);
  try {
    const url = `${base}/${DB}`;
    await migrate(url);
    assert.equal(await seed(url), true);
    const c = new pg.Client({ connectionString: url });
    c.on('error', () => {});
    await c.connect();
    try {
      // 1施設の見本の口コミ・予約を消し、部屋のコードを変える → 見本の行が部屋に結び付かず、件数が合わなくなる
      const h = (await c.query<{ id: number }>("SELECT id FROM hotels WHERE code = 'TP-KOBE'")).rows[0]!.id;
      await c.query('DELETE FROM reviews WHERE hotel_id = $1', [h]);
      await c.query('DELETE FROM reservations WHERE hotel_id = $1', [h]);
      await c.query("UPDATE room_types SET code = code || 'X' WHERE hotel_id = $1", [h]);
      const before = (await c.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM reviews')).rows[0]!.n;
      await assert.rejects(seed(url), /口コミの見本/);
      const logged: string[] = [];
      const orig = console.error;
      console.error = (...a: unknown[]) => { logged.push(a.join(' ')); };
      try {
        await seed(url, { strict: false });
      } finally {
        console.error = orig;
      }
      assert.ok(logged.some((l) => l.includes('口コミの見本を入れられなかった')), logged.join('\n'));
      // 見本の口コミは取り消される（途中まで入った分も残らない）
      assert.equal((await c.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM reviews')).rows[0]!.n, before);
    } finally {
      await c.end();
    }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.end();
  }
});
