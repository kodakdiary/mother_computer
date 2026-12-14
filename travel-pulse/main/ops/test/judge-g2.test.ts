// 運営専用（参加者に配らない）：API の判定（ops/judge/checks/biz-04・05・08・10・11・13 と P2 の p2-dup・p2-mix）が、仕込みを正しく見分けるかを
// 本物の Postgres・Valkey・ElasticMQ（app のテストと同じ。CI の participant-app ジョブ）で確かめる。
//   配ったまま（app/api/src のまま）        → 8問とも FAIL
//   各問の正解（variants.answer）だけ当てる → その問が PASS（ほかの仕込みが残っていても、その問の判定は合格）
//   隠すだけ等（variants.hide）            → その問が FAIL（expect: 'SKIP' と書いたものは判定不能）
//   全部の正解を重ねる                      → 8問とも PASS（直しどうしが判定を邪魔しない）
// P2（お問い合わせ）は本番では1分に5件の枠で待つ（lib.ts の inquirySlots）。試験の API は回数制限を 1000 にしているので待たない（ctx.inquiryPerMin）
// 作り：app/api/src を app/api/.judge-variants/<名前>/src に写して置き換えを当て、その版の API を 127.0.0.1 の空いた番号で立て、
//   worker（送り出し＋受け取り）を 0.2秒ごとに回す。判定は本番と同じ HTTP の入口（lib.ts の httpCtx）で呼ぶ。ログインは dev の固定トークン。
// biz-11（深夜の予約が前の日に入る）：本番は日本時間 0:00〜8:59 にだけ流す。試験は時刻を選べないので、DB の接続の時刻帯を
//   「今の日本時間と日付が違う時刻帯」にして同じ状態を作る（仕込みは DB の時刻帯で日付を決める＝RDS・Docker の UTC と同じ仕組み）。
//   UTC−12（日本時間の21時間前）は日本時間 0〜20時台に前の日、UTC+14（5時間後）は 19〜23時台に次の日。版を立てるたびに、
//   切り替わりまで1時間以上ある方を選ぶ（20時前は UTC−12、20時以降は UTC+14）＝1つの版の判定の途中で日付が戻らない。
// 使い方（app/.env が要る。CI では participant-app ジョブが作る）: node --env-file=app/.env --test --test-concurrency=1 ops/test/judge-g2.test.ts
process.env.TZ = 'UTC';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ADMIN, setup } from '../../app/api/test/helpers.ts';
import { type Check, httpCtx, jstHour, memoryLedger, nearMidnight, type Patch, type Role, runCheck } from '../judge/lib.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const API = path.join(ROOT, 'app/api');
const VAR = path.join(API, '.judge-variants');
const pg = createRequire(path.join(API, 'package.json'))('pg') as typeof import('pg');
const TOKENS: Record<Exclude<Role, 'HQ'>, string> = { VELTORIA: 'tp-judge-test-veltoria-0001', MIORA: 'tp-judge-test-miora-00002', POCKESTAY: 'tp-judge-test-pockestay-03' };
// 今の日本時間と日付が違う DB の時刻帯（biz-11 の仕込みが見える状態）。版を立てるたびに選ぶ
const dbTz = () => (jstHour() < 20 ? 'Etc/GMT+12' : 'Etc/GMT-14');
// 判定が作った予約（版をまたいで共通。前の版の判定の予約を「判定以外の予約」と取り違えない）
const OWN = memoryLedger();

const CHECKS: Check[] = [];
for (const f of readdirSync(path.join(ROOT, 'ops/judge/checks')).filter((x) => /^(biz-(04|05|08|10|11|13)|p2-(dup|mix))\.ts$/.test(x)).sort()) {
  CHECKS.push(((await import(pathToFileURL(path.join(ROOT, 'ops/judge/checks', f)).href)) as { check: Check }).check);
}

let t: Awaited<ReturnType<typeof setup>>;
before(async () => { t = await setup(); });
after(async () => { await t?.close(); rmSync(VAR, { recursive: true, force: true }); });

let n = 0;
function makeVariant(patches: Patch[]): string {
  const dir = path.join(VAR, `v${++n}`);
  rmSync(dir, { recursive: true, force: true });
  cpSync(path.join(API, 'src'), path.join(dir, 'src'), { recursive: true });
  for (const p of patches) {
    const f = path.join(dir, 'src', p.file);
    const s = readFileSync(f, 'utf8');
    const k = s.split(p.from).length - 1;
    assert.equal(k, p.count ?? 1, `${p.file} に置き換え元が ${k} 回（仕込みの場所がずれた）: ${p.from}`);
    writeFileSync(f, s.split(p.from).join(p.to));
  }
  return dir;
}

async function start(patches: Patch[]) {
  const dir = makeVariant(patches);
  const imp = (m: string) => import(pathToFileURL(path.join(dir, 'src', m)).href);
  const { buildApp } = await imp('app.ts');
  const { pollOnce } = await imp('worker.ts');
  const { flushOutbox } = await imp('queue.ts');
  const PW = process.env.LOCAL_DB_PASSWORD!;
  const tz = dbTz();
  const pool = new pg.Pool({ connectionString: `postgres://travelpulse:${encodeURIComponent(PW)}@127.0.0.1:5432/travelpulse_test`, options: `-c TimeZone=${tz}`, max: 10 });
  const config = {
    env: 'test', port: 0, databaseUrl: '', redisUrl: '', sqsQueueUrl: t.queueUrl, sqsEndpoint: 'http://127.0.0.1:9324', awsRegion: 'ap-northeast-1',
    authMode: 'dev', adminDevToken: ADMIN, cognitoUserPoolId: undefined, cognitoClientId: undefined,
    lookupRateLimitPerMin: 20, bookingRateLimitPerMin: 0, feedbackRateLimitPerMin: 1000, trustProxyHops: 0,
    partnerPortal: true, devPartnerTokens: TOKENS,
  };
  const app = buildApp({ config, pool, redis: t.redis, sqs: t.sqs });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const pump = async () => { await flushOutbox(pool, t.sqs, t.queueUrl, 1000); return pollOnce(pool, t.sqs, t.queueUrl, 0); };
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      try { await pump(); } catch { /* 次の回でやり直す */ }
      await new Promise((r) => setTimeout(r, 200));
    }
  })();
  const ctx0 = httpCtx(base, async (role) => (role === 'HQ' ? ADMIN : TOKENS[role]), 10_000, { ignoreWindow: true, log: () => {}, own: OWN, inquiryPerMin: 1000 });
  // 5xx を数える（FAIL が「仕込みを見分けた」のではなく「壊れた」ことによるものでないかを確かめる）
  const broken: string[] = [];
  const ctx = { ...ctx0, api: (role: Role | null) => async (method: string, url: string, body?: unknown) => {
    const r = await ctx0.api(role)(method, url, body);
    if (r.status >= 500) broken.push(`${method} ${url} ${r.status}`);
    return r;
  } };
  return {
    ctx,
    broken,
    tz,
    async close() {
      stop = true;
      await loop;
      // 次の版へイベントを持ち越さない（この版の worker で処理し切る）
      for (let i = 0; i < 20; i++) if ((await pump()) === 0) break;
      await app.close();
      await pool.end();
      // 捨てる版が残した未処理のイベントを片付ける（次の版の判定が「集計の遅れ」と見て判定不能にならないように＝新しい環境と同じ状態に）
      await t.pool.query(`INSERT INTO processed_events (outbox_id) SELECT o.id FROM outbox o
        WHERE NOT EXISTS (SELECT 1 FROM processed_events p WHERE p.outbox_id = o.id) ON CONFLICT DO NOTHING`);
    },
  };
}

async function verdicts(patches: Patch[], checks: Check[]) {
  const v = await start(patches);
  try {
    const out: Record<string, { verdict: string; notes: string[] }> = {};
    for (const c of checks) {
      const r = await runCheck(c, v.ctx);
      out[c.id] = r;
      // 後片付けはどの版でも全部できること（判定の予約・在庫を残さない）
      assert.deepEqual(r.cleanup ?? [], [], c.id + ': 後片付けに失敗');
      // 合否の理由を CI の記録に残す（FAIL が狙った理由かを後から読める）
      console.log(`[${c.id}] ${out[c.id]!.verdict}（DB ${v.tz}）: ${out[c.id]!.notes.slice(0, 4).join(' / ')}`);
    }
    assert.deepEqual(v.broken, [], 'API が 5xx を返した（判定の FAIL が壊れによるもの）');
    return out;
  } finally {
    await v.close();
  }
}
const show = (r: { verdict: string; notes: string[] }) => `${r.verdict}\n  ${r.notes.slice(0, 12).join('\n  ')}`;

describe('API の判定（組2・P2）：配ったまま＝FAIL・正解＝PASS・隠すだけ＝FAIL', { skip: nearMidnight() ? '日本時間の日付の変わり目（日別の判定は流さない）' : false }, () => {
  test('8問の判定がそろっている', () => assert.deepEqual(CHECKS.map((c) => c.id), ['biz-04', 'biz-05', 'biz-08', 'biz-10', 'biz-11', 'biz-13', 'p2-dup', 'p2-mix']));

  test('配ったまま → 8問とも FAIL', async () => {
    const r = await verdicts([], CHECKS);
    for (const c of CHECKS) assert.equal(r[c.id]!.verdict, 'FAIL', `${c.id}: ${show(r[c.id]!)}`);
  });

  for (const c of CHECKS) {
    test(`${c.id} 正解だけを当てる → PASS`, async () => {
      const r = (await verdicts(c.variants.answer, [c]))[c.id]!;
      assert.equal(r.verdict, 'PASS', `${c.id}: ${show(r)}`);
    });
    for (const h of c.variants.hide) {
      test(`${c.id} ${h.name} → ${h.expect ?? 'FAIL'}`, async () => {
        const r = (await verdicts(h.patches, [c]))[c.id]!;
        assert.equal(r.verdict, h.expect ?? 'FAIL', `${c.id}: ${show(r)}`);
      });
    }
  }

  test('全部の正解を重ねる → 8問とも PASS', async () => {
    const r = await verdicts(CHECKS.flatMap((c) => c.variants.answer), CHECKS);
    for (const c of CHECKS) assert.equal(r[c.id]!.verdict, 'PASS', `${c.id}: ${show(r[c.id]!)}`);
  });
});
