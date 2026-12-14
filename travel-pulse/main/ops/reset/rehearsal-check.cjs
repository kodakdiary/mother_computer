// 運営用の単発APIで読む。previewは公式初期化直前の拒否判定、inspectは診断だけ。
// 全組共通の冪等キーはops/contest/contest-lib.tsのidemKey・demandEmailに従う。
// 個人情報、予約番号、受付番号は出力しない。照合用の受付番号集合はハッシュだけを返す。
const { Client } = require('pg');
const { createHash } = require('crypto');
const sha = s => createHash('sha256').update(s).digest('hex');

function classifyReservation(row, team, samples) {
  if (row.idempotency_key === null && samples.delete(row.code)) return 'SAMPLE';
  const id = typeof row.email === 'string' && /^(k[0-9]{6,})@demand[.]example[.]com$/.exec(row.email);
  if (id) {
    const matches = run => row.idempotency_key === 'tp-'+sha(run+'/'+team+'/'+id[1].toUpperCase()).slice(0,40);
    if (matches('rehearsal-20261214-0000')) return 'CURRENT_REHEARSAL';
    if (matches('rehearsal-20261213-0600')) return 'PREVIOUS_REHEARSAL';
  }
  return 'UNKNOWN_OR_PRODUCTION';
}

async function countBookings(db, team) {
  const { columns, rows } = (await import('/app/src/seed.ts')).reviewSeed();
  const codes = new Set(rows.map(r=>r[columns.indexOf('code')]));
  if (!codes.size || codes.size!==rows.length || [...codes].some(c=>typeof c!=='string'||!c))
    throw Error('invalid seed');
  const counts={SAMPLE:0,CURRENT_REHEARSAL:0,PREVIOUS_REHEARSAL:0,UNKNOWN_OR_PRODUCTION:0};
  await db.query('DECLARE bookings NO SCROLL CURSOR FOR SELECT code,email,idempotency_key FROM reservations');
  for (;;) {
    const result=await db.query('FETCH 2000 FROM bookings');
    if (result.rowCount!==result.rows.length) throw Error('incomplete cursor');
    if (!result.rowCount) break;
    for (const row of result.rows) counts[classifyReservation(row,team,codes)]++;
  }
  return {...counts,missingSamples:codes.size};
}

async function metrics(db) {
  const row=(await db.query(`SELECT
    (SELECT count(*) FROM reservations) reservations,
    (SELECT count(*) FROM reviews) reviews,
    (SELECT count(*) FROM payments) payments,
    (SELECT count(*) FROM outbox) outbox,
    (SELECT count(*) FROM processed_events) processed_events,
    (SELECT count(*) FROM daily_sales) daily_sales,
    (SELECT count(*) FROM campaigns) campaigns,
    (SELECT sum(sold) FROM campaigns) campaign_sold,
    count(*) inventory_rows, sum(booked) booked, sum(total) inventory_total, sum(price) inventory_price
    FROM inventory`)).rows[0];
  const result={};
  for (const [k,v] of Object.entries(row)) {
    if (v==null || !Number.isSafeInteger(Number(v)) || Number(v)<0) throw Error('invalid metrics');
    result[k]=Number(v);
  }
  return result;
}

(async () => {
  const e = process.env;
  const team = e.RESET_TEAM;
  if (!/^team[1-6]$/.test(team) || !e.DB_HOST.startsWith('tp-'+team+'-db.') || !e.DB_SSL_ROOT_CERT)
    throw Error('wrong DB');
  const url = new URL('postgres://x');
  url.hostname = e.DB_HOST; url.port = e.DB_PORT || '5432'; url.pathname = '/'+e.DB_NAME;
  url.username = encodeURIComponent(e.DB_USER); url.password = encodeURIComponent(e.DB_PASSWORD);
  url.searchParams.set('sslmode','verify-full'); url.searchParams.set('sslrootcert',e.DB_SSL_ROOT_CERT);
  const db = new Client({connectionString:url.toString(),connectionTimeoutMillis:15000});
  await db.connect();
  try {
    await db.query('BEGIN READ ONLY, ISOLATION LEVEL REPEATABLE READ');
    await db.query("SET LOCAL statement_timeout = '90s'");
    const mode=e.RESET_MODE;
    if (mode==='preview' || mode==='inspect') {
      const counts=await countBookings(db,team);
      if (mode==='preview') {
        if (counts.PREVIOUS_REHEARSAL || counts.UNKNOWN_OR_PRODUCTION || counts.missingSamples) {
          console.log('RESET_ERROR '+JSON.stringify(counts));
          process.exitCode=1;
          return;
        }
        console.log('RESET_RESULT '+JSON.stringify({preview:team,rehearsal:counts.CURRENT_REHEARSAL,foreign:0}));
        return;
      }
      const totals=await metrics(db);
      const {rows}=await db.query('SELECT code FROM inquiries');
      const messages=(await db.query('SELECT count(*)::int AS n FROM hotel_messages')).rows[0].n;
      console.log('RESET_RESULT '+JSON.stringify({team,...counts,...totals,inquiries:rows.length,messages,
        codesSha256:sha(rows.map(r=>r.code).sort().join(','))}));
    } else if (mode==='delivery') {
      const {rows}=await db.query('SELECT code FROM inquiries');
      const messages=await db.query('SELECT count(*)::int AS n FROM hotel_messages');
      if (rows.length!==53 || messages.rows[0].n!==1) throw Error('invalid B0');
      console.log('RESET_RESULT '+JSON.stringify({inquiries:53,messages:1,
        codesSha256:sha(rows.map(r=>r.code).sort().join(','))}));
    } else throw Error('wrong mode');
  } finally { await db.end(); }
})().catch(()=>{console.log('RESET_ERROR rehearsal check');process.exitCode=1;});
