// 見張りの DB の読み方（src/aws.ts の dbReads）と書き方（src/write.ts）を本物の Postgres で確かめる。
// CI の participant-app ジョブ（使い捨ての Postgres・アプリの migration 済み）で WATCH_DB_TEST=1 を付けて流す。手元では飛ばす
import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { dbReads } from '../src/aws.ts';
import { execute, inquiryCodesPresent, inquiryExists, insertInquiry, insertMessage, insertReview, messageExists, reviewExists } from '../src/write.ts';
import { inquiryCode } from '../src/deliver.ts';

const skip = process.env.WATCH_DB_TEST !== '1';
const client = () => new pg.Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 5432), database: process.env.DB_NAME, user: process.env.DB_USER, password: process.env.DB_PASSWORD });

test('集計の遅れ：全期間の一番古いもの（記録だけ）と、直近15分に作られたものの一番古いもの（判断に使う）を分けて数える。1つの読むだけの取引で', { skip }, async () => {
  const c = client();
  const r = client();
  await c.connect();
  await r.connect();
  try {
    const { rows } = await c.query(`INSERT INTO outbox (type, payload, created_at) VALUES
      ('watch.test', '{}'::jsonb, now() - interval '3 hours'), ('watch.test', '{}'::jsonb, now() - interval '10 minutes') RETURNING id`);
    try {
      const { queue: q } = await dbReads(r, 15);
      assert.ok(q.pending >= 2);
      assert.ok(q.oldestPendingSec !== null && q.oldestPendingSec >= 3 * 3600, String(q.oldestPendingSec));
      assert.ok(q.recentOldestPendingSec !== null && q.recentOldestPendingSec >= 600 && q.recentOldestPendingSec < 15 * 60, String(q.recentOldestPendingSec));
      assert.equal(typeof q.recentGenReservations, 'number');
      // 取引は閉じてある（同じ接続で続けて使える＝書き込みも同じ接続）
      assert.equal((await r.query('SELECT 1 AS x')).rows[0].x, 1);
      assert.equal((await r.query('SHOW transaction_read_only')).rows[0].transaction_read_only, 'off');
    } finally {
      await c.query('DELETE FROM outbox WHERE id = ANY($1::bigint[])', [rows.map((x) => x.id)]);
    }
  } finally {
    await c.end();
    await r.end();
  }
});

test('チームの DB のセールの期間（突き合わせの記録）：time_sales の日本時間の壁時計を +09:00 付きで読む（DB の時刻帯・列の型に左右されない）', { skip }, async () => {
  const c = client();
  await c.connect();
  try {
    const want = (await c.query(`SELECT starts_at, ends_at FROM time_sales ORDER BY starts_at DESC, id DESC LIMIT 1`)).rows[0];
    const p = (await dbReads(c, 15)).salePeriod;
    if (!want) { assert.equal(p, null); return; }
    assert.ok(p);
    assert.match(p.start, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+09:00$/);
    // 列は timestamp（日本時間の壁時計）。node-pg は時刻帯なしの値をこのプロセスの時刻帯で読むので、壁時計の文字にして比べる
    const wall = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}+09:00`;
    assert.equal(p.start, wall(want.starts_at));
    assert.equal(p.end, wall(want.ends_at));
    // 参加者が列を timestamptz に直した版（sale-clock の直し方の1つ）でも、同じ瞬間を読む
    await c.query(`ALTER TABLE time_sales ALTER COLUMN starts_at TYPE timestamptz USING starts_at AT TIME ZONE 'Asia/Tokyo',
                                          ALTER COLUMN ends_at TYPE timestamptz USING ends_at AT TIME ZONE 'Asia/Tokyo'`);
    try {
      const tz = (await c.query(`SELECT starts_at, ends_at FROM time_sales ORDER BY starts_at DESC, id DESC LIMIT 1`)).rows[0];
      const p2 = (await dbReads(c, 15)).salePeriod;
      assert.ok(p2);
      assert.equal(Date.parse(p2.start), tz.starts_at.getTime());
      assert.equal(Date.parse(p2.end), tz.ends_at.getTime());
      assert.equal(p2.start, p.start);
    } finally {
      await c.query(`ALTER TABLE time_sales ALTER COLUMN starts_at TYPE timestamp USING starts_at AT TIME ZONE 'Asia/Tokyo',
                                            ALTER COLUMN ends_at TYPE timestamp USING ends_at AT TIME ZONE 'Asia/Tokyo'`);
    }
  } finally {
    await c.end();
  }
});

test('書き込み：需要の予約に口コミを1件・施設の連絡を1件（本物の表の制約で）。予約は変えない', { skip }, async () => {
  const c = client();
  await c.connect();
  const code = `WT${Date.now().toString(36).toUpperCase()}`.slice(0, 10);
  const subject = `ボタンについて ${code}`;
  try {
    const { rows } = await c.query(
      `INSERT INTO reservations (code, hotel_id, room_type_id, check_in, check_out, nights, guests, guest_name, email, phone, total_amount, status)
       SELECT $1, rt.hotel_id, rt.id, current_date + 30, current_date + 31, 1, 1, '需要 WT', 'wt-watch-test@demand.example.com', '090-0000-0000', 1000, 'confirmed'
         FROM room_types rt JOIN hotels h ON h.id = rt.hotel_id WHERE h.code = 'TP-HAKONE' ORDER BY rt.id LIMIT 1
       RETURNING id`, [code]);
    const resv = rows[0];
    assert.ok(resv, 'TP-HAKONE の部屋タイプが無い');
    const scen = { id: 'sale-early-hakone', when: 'sale_early', hotel: 'TP-HAKONE', from: '湯宿 静瀬 箱根', subject, text: 'セール開始前なのにボタンが出ています' };
    const r = await execute(
      [{ kind: 'review', symptom: 'sale', template: 0 }, { kind: 'message', scenario: scen.id, hotel: scen.hotel }],
      { reviews: { sale: [{ title: 'セールの表示が分かりにくい', good: '部屋は良かった', bad: 'まだ始まっていないのにボタンが出ていた' }] }, scenarios: [scen], saleHotel: 'TP-HAKONE', client: async () => c },
    );
    assert.deepEqual(r.failed, []);
    assert.equal(r.done.length, 2);
    const rv = (await c.query('SELECT score, cleanliness, location, staff, facilities, comfort, value FROM reviews WHERE reservation_id = $1', [resv.id])).rows;
    assert.equal(rv.length, 1, '一番新しい需要の予約（セールのホテル）に付いていない');
    assert.equal(rv[0].score, 1, '苦情は ★1＝総合 1 点（見本の仕掛けの症状と同じ）');
    for (const k of ['cleanliness', 'location', 'staff', 'facilities', 'comfort', 'value']) assert.ok(rv[0][k] >= 6 && rv[0][k] <= 9, `項目別 ${k} はふつうの値`);
    assert.equal((await c.query('SELECT status FROM reservations WHERE id = $1', [resv.id])).rows[0].status, 'confirmed', '予約の状態を変えた');
    const msg = (await c.query(`SELECT m.sender, m.status FROM hotel_messages m JOIN hotels h ON h.id = m.hotel_id WHERE h.code = 'TP-HAKONE' AND m.subject = $1`, [subject])).rows;
    assert.deepEqual(msg, [{ sender: '湯宿 静瀬 箱根', status: 'open' }]);
    // 同じ連絡をもう一度（症状が続く次の回）：DB にあるので書かない（skipped）。接続は閉じない（見張りの1本）
    const again = await execute([{ kind: 'message', scenario: scen.id, hotel: scen.hotel }], { reviews: {}, scenarios: [scen], saleHotel: 'TP-HAKONE', client: async () => c });
    assert.equal(again.done.length, 0);
    assert.match(again.skipped![0]!.message, /送り済み/);
    assert.equal((await c.query('SELECT COUNT(*)::int AS n FROM hotel_messages WHERE subject = $1', [subject])).rows[0].n, 1, '同じ連絡を2回書いた');
    // 口コミのある予約は選ばない（同じ予約に2件目を付けない）
    await execute([{ kind: 'review', symptom: 'sale', template: 0 }], { reviews: { sale: [{ title: '2件目', good: 'x', bad: 'y' }] }, scenarios: [], saleHotel: 'TP-HAKONE', client: async () => c });
    assert.equal((await c.query('SELECT COUNT(*)::int AS n FROM reviews WHERE reservation_id = $1', [resv.id])).rows[0].n, 1);
  } finally {
    await c.query('DELETE FROM hotel_messages WHERE subject = $1', [subject]).catch(() => {});
    await c.query('DELETE FROM reviews WHERE reservation_id IN (SELECT id FROM reservations WHERE code = $1)', [code]).catch(() => {});
    await c.query('DELETE FROM reservations WHERE code = $1', [code]).catch(() => {});
    await c.end();
  }
});

test('届け物の書き方（本物の表で）：決まった受付番号のお問い合わせは二重にならない・時刻を指定して入れられる・施設の連絡は窓ごとに1回・昼の口コミは前の夜の予約に付ける', { skip }, async () => {
  const c = client();
  await c.connect();
  const tag = Date.now().toString(36).toUpperCase();
  const code = inquiryCode(`WT-${tag}`);
  const subject = `窓ごとの連絡 ${tag}`;
  const resCode = `WD${tag}`.slice(0, 10);
  try {
    const at = Date.parse('2026-12-14T02:45:00+09:00');
    const q = { code, category: 'facility', name: '村瀬 紗季', email: 'Saki.Murase@example.com', hotel: null, body: `本文 ${tag}` };
    assert.equal(await insertInquiry(c, q, { createdAt: at }), 'sent');
    assert.equal(await insertInquiry(c, q, { createdAt: at }), 'exists', '同じ受付番号を2回入れた');
    const row = (await c.query('SELECT hotel_id, email, status, created_at FROM inquiries WHERE code = $1', [code])).rows[0];
    assert.equal(row.hotel_id, null, '施設なしで入る（biz-03 の前置き）');
    assert.equal(row.email, 'saki.murase@example.com');
    assert.equal(row.status, 'open');
    assert.equal(new Date(row.created_at).getTime(), at, '初期化で入れる時刻（12/14 の窓）');
    assert.equal(await inquiryExists(c, q.body, at - 1000, at + 1000), true);
    assert.equal(await inquiryExists(c, q.body, at + 1000, at + 9000), false, '時刻より前の行は「送っている途中の1件」と見なさない');
    assert.equal(await inquiryExists(c, q.body, at - 9000, at - 1000), false, '時刻より後の行（同じ本文の次の1件）も見なさない');
    await assert.rejects(insertInquiry(c, { ...q, code: inquiryCode(`WT2-${tag}`), hotel: 'TP-NOWHERE' }), /施設 TP-NOWHERE が DB に無い/);
    // 開始の便（B0）の確かめ：受付番号のうち DB にあるもの
    assert.deepEqual(await inquiryCodesPresent(c, [code, inquiryCode(`WT3-${tag}`)]), [code]);
    assert.deepEqual(await inquiryCodesPresent(c, []), []);
    // 施設の連絡：同じ施設・送り主・件名でも、窓（since）より前のものしか無ければ入れる（インフラの苦情は1晩1回）
    const m = { id: '', when: '', hotel: 'TP-NAGOYA', from: 'ハルナギイン名古屋駅前 フロント 荒木', subject, text: '遅い' };
    const w1 = Date.now() - 3600_000;
    assert.equal(await insertMessage(c, m, { createdAt: w1 - 60_000 }), 'sent');
    assert.equal(await insertMessage(c, m, { since: w1 - 120_000 }), 'exists', '同じ窓の中に2回');
    assert.equal(await insertMessage(c, m, { since: w1 }), 'sent', '次の窓では送る');
    assert.equal(await insertMessage(c, m, { since: w1 }), 'exists');
    assert.equal(await messageExists(c, { hotel: 'TP-NAGOYA', sender: m.from, subject }), true);
    assert.equal(await messageExists(c, { hotel: 'TP-KOBE', sender: m.from, subject }), false, '別の施設');
    // 昼の口コミ：前の夜の窓（range）に作られた需要の予約に付ける（直近60分でなくても）。
    // 窓は誰も使わない決まった昔の時刻（2001-01-01）にする：手元の DB で負荷配信を流した後でも、ほかの需要の予約を拾わない
    const range = { start: Date.parse('2001-01-01T00:00:00Z'), end: Date.parse('2001-01-01T02:00:00Z') };
    await c.query(`DELETE FROM reviews WHERE reservation_id IN (SELECT id FROM reservations WHERE email = 'wd-watch-test@demand.example.com')`);
    await c.query(`DELETE FROM reservations WHERE email = 'wd-watch-test@demand.example.com'`); // 前に途中で止まった回の残り
    const { rows } = await c.query(
      `INSERT INTO reservations (code, hotel_id, room_type_id, check_in, check_out, nights, guests, guest_name, email, phone, total_amount, status, created_at)
       SELECT $1, rt.hotel_id, rt.id, current_date + 30, current_date + 31, 1, 1, '需要 WD', 'wd-watch-test@demand.example.com', '090-0000-0000', 1000, 'confirmed', '2001-01-01T01:00:00Z'
         FROM room_types rt JOIN hotels h ON h.id = rt.hotel_id WHERE h.code = 'TP-KOBE' ORDER BY rt.id LIMIT 1 RETURNING id`, [resCode]);
    const other = (await c.query(`SELECT COUNT(*)::int AS n FROM reservations WHERE created_at >= $1 AND created_at < $2 AND email LIKE '%@demand.example.com'`,
      [new Date(range.start).toISOString(), new Date(range.end).toISOString()])).rows[0].n;
    assert.equal(other, 1, '2001-01-01 の窓にこの試験の予約のほかがある（試験の前提が崩れている）');
    const t = { title: `昼の口コミ ${tag}`, good: '静かでした', bad: null, score: 8 };
    assert.ok(await insertReview(c, 'normal', t, 'TP-HAKONE', range));
    assert.equal((await c.query('SELECT score FROM reviews WHERE reservation_id = $1', [rows[0].id])).rows[0].score, 8);
    assert.equal(await reviewExists(c, t, Date.now() - 60_000), true);
    assert.equal(await insertReview(c, 'normal', t, 'TP-HAKONE', range), null, '口コミのある予約に2件目を付けない');
  } finally {
    await c.query('DELETE FROM inquiries WHERE code = $1', [code]).catch(() => {});
    await c.query('DELETE FROM hotel_messages WHERE subject = $1', [subject]).catch(() => {});
    await c.query('DELETE FROM reviews WHERE reservation_id IN (SELECT id FROM reservations WHERE code = $1)', [resCode]).catch(() => {});
    await c.query('DELETE FROM reservations WHERE code = $1', [resCode]).catch(() => {});
    await c.end();
  }
});
