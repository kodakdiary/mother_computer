// 初期化の道具（ops/reset.sh）が、AWS の中の使い捨てタスク（API と同じタスク定義・コマンドだけ差し替え）で動かす DB の処理。
// RESET_MODE=check … 今の状態と「この版の見本データの期待値」を数えて「RESET_RESULT {…}」の1行を出す（見るだけ）
// RESET_MODE=reset … 表を全部消して、この版の見本データ（/app/src/seed.ts）を入れ直してから数える
// - 消す表は DB の中の全部の表（schema_migrations を除く）。表を足しても漏れない
// - 新しい版（seedWithClient がある）：消すと入れ直すを1つのトランザクションで確定（途中で失敗したら元のまま）
// - 前の版（a182317。seedWithClient が無い）：消すのを確定してから入れる（失敗すると空になりうる → reset.sh は台数を0のまま止める）
// - 期待値はこの版の seed から取る（新しい版＝HOTELS の数・OPERATORS の数・施設ごとの持ち主、前の版＝事業者0）。前の版に戻した DB でも正しく判定する
// - 口コミの見本（12/9〜。reviewSeed がある版）は、口コミ1件ごとに宿泊済みの過去の予約が1件付く＝初期化の直後でも予約・口コミは0でない。
//   期待値 exp_reviews・exp_reservations（見本の件数。無い版は0）と比べる。在庫・決済・売上・キューは見本でも0のまま
const pg = require('pg');
const crypto = require('crypto');
const u = new URL('postgres://x');
u.hostname = process.env.DB_HOST; u.port = process.env.DB_PORT || '5432'; u.pathname = '/' + process.env.DB_NAME;
u.username = encodeURIComponent(process.env.DB_USER); u.password = encodeURIComponent(process.env.DB_PASSWORD);
u.searchParams.set('sslmode', 'verify-full'); u.searchParams.set('sslrootcert', process.env.DB_SSL_ROOT_CERT);
const CORE = ['hotels', 'room_types', 'inventory', 'campaigns', 'reservations', 'payments', 'outbox', 'daily_sales', 'processed_events', 'reviews', 'inquiries'];
const COUNTS = `select
  (select count(*) from hotels) hotels, (select count(*) from room_types) room_types,
  (select count(*) from inventory) inventory_rows, (select coalesce(sum(booked),0) from inventory) booked,
  (select coalesce(sum(total),0) from inventory) inventory_total, (select coalesce(sum(price),0) from inventory) inventory_price,
  (select count(*) from campaigns) campaigns, (select coalesce(sum(sold),0) from campaigns) campaign_sold,
  (select count(*) from reservations) reservations, (select count(*) from payments) payments,
  (select count(*) from outbox) outbox, (select count(*) from daily_sales) daily_sales,
  (select count(*) from processed_events) processed_events, (select count(*) from reviews) reviews,
  (select count(*) from inquiries) inquiries,
  (select string_agg(code || '=' || name, ';' order by code) from hotels) hotel_names`;
(async () => {
  const mode = process.env.RESET_MODE;
  // 自動経路の固定入力は inventory-release.mjs がコードと共に渡す。手動の既存経路には設定しない。
  const stock = typeof approvedStock === 'function' ? approvedStock : null;
  if (mode !== 'check' && mode !== 'reset' && !(stock && mode === 'prepare')) throw new Error('RESET_MODE は check か reset');
  // DB には直に TLS（verify-full）でつなぐ。課題の仕掛けの中継（127.0.0.1・TLS なし）に向いたままなら、つなぐ前に理由を出して止まる（ops/lib/onetask.sh が上書きする）
  if (!process.env.DB_SSL_ROOT_CERT || process.env.DB_HOST === '127.0.0.1') throw new Error('DB の直の接続先が無い（中継 127.0.0.1 か証明書の設定なし）');
  const sd = await import('/app/src/seed.ts');
  const c = new pg.Client({ connectionString: u.toString() });
  await c.connect();
  try {
    const tables = (await c.query("SELECT tablename FROM pg_tables WHERE schemaname = current_schema() AND tablename <> 'schema_migrations'")).rows.map((x) => x.tablename);
    const missing = CORE.filter((t) => !tables.includes(t));
    if (missing.length) throw new Error('あるはずの表が無い: ' + missing.join(','));
    let atomic = null;
    if (mode === 'reset' || mode === 'prepare') {
      await c.query('BEGIN');
      await c.query("SET LOCAL lock_timeout = '10s'");      // 表をつかんでいる者がいたら待ち続けずに失敗する
      await c.query("SET LOCAL statement_timeout = '120s'");
      await c.query('SELECT pg_advisory_xact_lock(727201)'); // 起動中の API の見本データの投入と重ならない（seed.ts と同じ鍵）
      if (stock) await stock(c, 'guard');
      if (mode === 'reset') {
        if (stock && typeof sd.seedWithClient !== 'function') throw new Error('競技用在庫には一括初期化が必要です');
        await c.query(`TRUNCATE ${tables.join(', ')} RESTART IDENTITY CASCADE`);
      }
      if (typeof sd.seedWithClient === 'function') {
        if (mode === 'reset') await sd.seedWithClient(c);
        if (stock) await stock(c, 'apply');
        await c.query('COMMIT');
        atomic = true;
      } else {
        if (stock) throw new Error('競技用在庫には一括初期化が必要です');
        await c.query('COMMIT');
        console.log('RESET_STEP truncated（前の版：入れ直しは別に確定）');
        await sd.seed(u.toString());
        atomic = false;
      }
      console.log('RESET_STEP seeded');
    }
    const r = (await c.query(COUNTS)).rows[0];
    const out = {};
    if (stock) Object.assign(out, await stock(c, 'verify'));
    for (const [k, v] of Object.entries(r)) out[k] = k === 'hotel_names' ? crypto.createHash('sha256').update(String(v)).digest('hex').slice(0, 16) : Number(v);
    if (tables.includes('operators')) {
      const o = (await c.query('SELECT (SELECT count(*) FROM operators) AS operators, (SELECT count(*) FROM hotels WHERE operator_id IS NULL) AS hotels_without_operator')).rows[0];
      out.operators = Number(o.operators); out.hotels_without_operator = Number(o.hotels_without_operator);
    }
    // この版の見本データの期待値
    out.exp_operators = Array.isArray(sd.OPERATORS) ? sd.OPERATORS.length : 0;
    out.exp_hotels = Array.isArray(sd.HOTELS) ? sd.HOTELS.length : null;
    out.exp_reviews = out.exp_reservations = typeof sd.reviewSeed === 'function' ? sd.reviewSeed().rows.length : 0;
    if (Array.isArray(sd.HOTELS) && sd.HOTELS.length && sd.HOTELS[0].operator && tables.includes('operators')) {
      const want = sd.HOTELS.map((h) => [h.code, h.operator]);
      const got = new Map((await c.query('SELECT h.code, o.code AS op FROM hotels h LEFT JOIN operators o ON o.id = h.operator_id')).rows.map((x) => [x.code, x.op]));
      out.operator_mismatch = want.filter(([code, op]) => got.get(code) !== op).length;
    }
    if (atomic !== null) out.atomic = atomic;
    console.log('RESET_RESULT ' + JSON.stringify(out));
  } finally { await c.end(); }
})().catch((e) => { console.log('RESET_ERROR ' + (e.code || '') + ' ' + String(e.message).slice(0, 300)); process.exit(1); });
