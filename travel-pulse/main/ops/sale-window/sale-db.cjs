// タイムセールの期間をずらす道具（ops/sale-window.sh）が、AWS の中の使い捨てタスク（API と同じタスク定義・コマンドだけ差し替え）で動かす DB の処理。
// SALE_MODE=check   … 今の期間と対象（室数・売れた数）を「SALE_RESULT {…}」の1行で出す（見るだけ）
// SALE_MODE=set     … 期間を「DB の今（分に切り捨て）＋SALE_START_MIN 分」から SALE_LENGTH_MIN 分に変える。SALE_QUOTA_ADD>0 なら各部屋の室数を足す
// SALE_MODE=restore … 決めた期間（2026-12-16 21:00〜2026-12-18 00:00 日本時間。seed.ts の TIME_SALE と同じ）に戻し、set で足した室数を引く
// - 足した室数は DB の表 sale_window_quota_added（部屋ごと）に残す（別の PC から restore しても戻せる。初期化で表ごと消える＝室数も見本に戻る）。
//   引くのは売れた数を下回らない分だけ（判定の予約を取り消してから restore する）。引けなかった分は表に残り、items の added に出る
// - 時刻は日本時間のセッション（SET LOCAL TIME ZONE）で書く。列が timestamp（日本時間の壁時計）でも timestamptz（参加者が直した場合）でも、正しい日本時間の瞬間になる
// - 対象の部屋（campaigns の sale_id）の期間も同じ値にそろえる（宿泊日を過ぎた部屋もそろえる＝期間の制約を守るため）。売れた数は変えない
// - 試験だけ SALE_TEST_DATABASE_URL で手元の DB に向けられる（ops/test/time-sale.test.ts）
const pg = require('pg');
const SALE = 'WINTER-2026';
const DEF_START = '2026-12-16 21:00+09', DEF_END = '2026-12-18 00:00+09';
let url = process.env.SALE_TEST_DATABASE_URL;
if (!url) {
  const u = new URL('postgres://x');
  u.hostname = process.env.DB_HOST; u.port = process.env.DB_PORT || '5432'; u.pathname = '/' + process.env.DB_NAME;
  u.username = encodeURIComponent(process.env.DB_USER); u.password = encodeURIComponent(process.env.DB_PASSWORD);
  u.searchParams.set('sslmode', 'verify-full'); u.searchParams.set('sslrootcert', process.env.DB_SSL_ROOT_CERT);
  url = u.toString();
}
const int = (name, v, min, max) => {
  if (!/^-?[0-9]+$/.test(String(v ?? ''))) throw new Error(name + ' は整数');
  const n = Number(v); if (n < min || n > max) throw new Error(`${name} は ${min}〜${max}`);
  return n;
};
(async () => {
  const mode = process.env.SALE_MODE;
  if (!['check', 'set', 'restore'].includes(mode)) throw new Error('SALE_MODE は check・set・restore');
  // DB には直に TLS でつなぐ。課題の仕掛けの中継（127.0.0.1・TLS なし）に向いたままなら止まる（ops/lib/onetask.sh が上書きする）
  if (!process.env.SALE_TEST_DATABASE_URL && (!process.env.DB_SSL_ROOT_CERT || process.env.DB_HOST === '127.0.0.1')) throw new Error('DB の直の接続先が無い（中継 127.0.0.1 か証明書の設定なし）');
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query("SET LOCAL TIME ZONE 'Asia/Tokyo'");
    await c.query("SET LOCAL lock_timeout = '10s'");
    const has = (await c.query("SELECT to_regclass('time_sales') IS NOT NULL AS ok")).rows[0].ok;
    if (!has) throw new Error('time_sales の表が無い（この版にはタイムセールの期間が無い）');
    const sale = (await c.query('SELECT id FROM time_sales WHERE code = $1 FOR UPDATE', [SALE])).rows[0];
    if (!sale) throw new Error('タイムセール ' + SALE + ' が無い');
    if (mode === 'set') {
      const start = int('SALE_START_MIN', process.env.SALE_START_MIN, -1440, 1440);
      const len = int('SALE_LENGTH_MIN', process.env.SALE_LENGTH_MIN, 1, 1440);
      const add = int('SALE_QUOTA_ADD', process.env.SALE_QUOTA_ADD || '0', 0, 100);
      await c.query(`UPDATE time_sales SET starts_at = date_trunc('minute', now()) + make_interval(mins => $2::int),
                                           ends_at = date_trunc('minute', now()) + make_interval(mins => $2::int + $3::int) WHERE id = $1`, [sale.id, start, len]);
      await c.query(`UPDATE campaigns SET starts_at = date_trunc('minute', now()) + make_interval(mins => $2::int),
                                          ends_at = date_trunc('minute', now()) + make_interval(mins => $2::int + $3::int),
                                          quota = quota + $4::int WHERE sale_id = $1`, [sale.id, start, len, add]);
      if (add > 0) {
        await c.query('CREATE TABLE IF NOT EXISTS sale_window_quota_added (campaign_id int PRIMARY KEY REFERENCES campaigns(id) ON DELETE CASCADE, added int NOT NULL)');
        await c.query(`INSERT INTO sale_window_quota_added (campaign_id, added) SELECT id, $2::int FROM campaigns WHERE sale_id = $1
                       ON CONFLICT (campaign_id) DO UPDATE SET added = sale_window_quota_added.added + EXCLUDED.added`, [sale.id, add]);
      }
    } else if (mode === 'restore') {
      await c.query('UPDATE time_sales SET starts_at = $2::timestamptz, ends_at = $3::timestamptz WHERE id = $1', [sale.id, DEF_START, DEF_END]);
      await c.query(`UPDATE campaigns SET starts_at = $2::timestamptz, ends_at = LEAST($3::timestamptz, stay_date::timestamp AT TIME ZONE 'Asia/Tokyo')
                      WHERE sale_id = $1 AND stay_date::timestamp AT TIME ZONE 'Asia/Tokyo' > $2::timestamptz`, [sale.id, DEF_START, DEF_END]);
      if ((await c.query("SELECT to_regclass('sale_window_quota_added') IS NOT NULL AS ok")).rows[0].ok) {
        await c.query(`WITH d AS (SELECT q.campaign_id, LEAST(q.added, c.quota - GREATEST(c.sold, 1)) AS sub FROM sale_window_quota_added q JOIN campaigns c ON c.id = q.campaign_id),
                       u AS (UPDATE campaigns c SET quota = c.quota - d.sub FROM d WHERE c.id = d.campaign_id AND d.sub > 0)
                       UPDATE sale_window_quota_added q SET added = q.added - d.sub FROM d WHERE q.campaign_id = d.campaign_id AND d.sub > 0`);
        await c.query('DELETE FROM sale_window_quota_added WHERE added <= 0');
      }
    }
    const s = (await c.query(`SELECT to_char(starts_at, 'YYYY-MM-DD HH24:MI') AS starts, to_char(ends_at, 'YYYY-MM-DD HH24:MI') AS ends,
        to_char(now(), 'YYYY-MM-DD HH24:MI:SS') AS db_now,
        (SELECT data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'time_sales' AND column_name = 'starts_at') AS column_type
        FROM time_sales WHERE id = $1`, [sale.id])).rows[0];
    const rec = (await c.query("SELECT to_regclass('sale_window_quota_added') IS NOT NULL AS ok")).rows[0].ok;
    const items = (await c.query(`SELECT code, stay_date::text AS stay, quota, sold, to_char(starts_at, 'YYYY-MM-DD HH24:MI') AS starts,
        to_char(ends_at, 'YYYY-MM-DD HH24:MI') AS ends, ${rec ? 'COALESCE((SELECT added FROM sale_window_quota_added q WHERE q.campaign_id = campaigns.id), 0)' : '0'} AS added
        FROM campaigns WHERE sale_id = $1 ORDER BY stay_date, code`, [sale.id])).rows;
    await c.query(mode === 'check' ? 'ROLLBACK' : 'COMMIT');
    console.log('SALE_RESULT ' + JSON.stringify({ mode, sale: SALE, ...s, items }));
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { await c.end(); }
})().catch((e) => { console.log('SALE_ERROR ' + (e.code || '') + ' ' + String(e.message).slice(0, 300)); process.exit(1); });
