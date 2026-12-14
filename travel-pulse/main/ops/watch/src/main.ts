// 運営の見張り（watch）の入口。EventBridge Scheduler が5分ごとに ECS のタスクとして起動する（infra/modules/app-env/watch.tf）。運営専用。docs/watch.md
// 1回測って記録して終わる。どこで失敗しても終了コードは 0（失敗は記録と通知に残す）。4分を過ぎたら打ち切る（次の回と重ねない）
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './config.ts';
import * as aws from './aws.ts';
import { checkSalePages } from './browser.ts';
import { freezeLogins } from './freeze-aws.ts';
import { runOnce, type Templates } from './run.ts';
import {
  execute, inquiryCodesPresent, inquiryExists, insertInquiry, insertMessage, insertReview, messageExists, reviewExists, type ReviewText, type ScenarioText,
} from './write.ts';
import { clearAfterReset, parseScript, seedB0, type DeliveryIO } from './deliver.ts';
import { DeliveryStore } from './store.ts';
import { checkContestTime, CONTEST_TIME } from './schedule.ts';
import { desktopUserAgent } from './browser.ts';
import { p3Once, piiQueries, seedDictionary } from './p3.ts';
import { p3Io } from './aws-p3.ts';
import { wasteOnce } from './waste.ts';
import { wasteIo } from './aws-waste.ts';
import type pg from 'pg';

const log = (msg: string) => console.log(JSON.stringify({ at: new Date().toISOString(), msg }));
const HARD_LIMIT_MS = 4 * 60_000;
const STARTED = Date.now();

// 届け物の DB・API の書き方（src/deliver.ts の DeliveryIO。記録の置き方 save は run.ts が足す）
function deliveryIo(cfg: ReturnType<typeof loadConfig>, texts: Record<string, ReviewText[]>, db: () => Promise<pg.Client>): Omit<DeliveryIO, 'save'> {
  let address: Promise<string> | null = null;
  const text = (s: string, i: number) => { const t = texts[s]?.[i]; if (!t) throw new Error(`文面が無い: ${s}#${i}`); return t; };
  return {
    insertMessage: async (m, opt) => insertMessage(await db(), { id: '', when: '', hotel: m.hotel, from: m.sender, subject: m.subject, text: m.body }, opt),
    insertInquiry: async (q, opt) => insertInquiry(await db(), q, opt),
    postInquiry: async (q) => aws.postInquiry({ host: cfg.albDns, address: await (address ??= aws.albAddress(cfg)), edgeHeader: cfg.edgeHeader, userAgent: desktopUserAgent('131') }, q),
    inquiryExists: async (body, since, until) => inquiryExists(await db(), body, since, until),
    inquiryCodesPresent: async (codes) => inquiryCodesPresent(await db(), codes),
    messageExists: async (m) => messageExists(await db(), m),
    insertDayReview: async (s, i, range) => ((await insertReview(await db(), s, text(s, i), cfg.saleHotel, range)) === null ? 'none' : 'sent'),
    dayReviewExists: async (s, i, since) => reviewExists(await db(), text(s, i), since),
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms))),
    log,
  };
}

// 開始の便（B0）を DB に入れて記録に seeded を置く（ops/reset.sh --seed-b0 が WATCH_MODE=seed-b0 で1回動かす）。終了コード 0＝できた・1＝失敗
async function seedMain() {
  const cfg = loadConfig();
  checkContestTime();
  const dir = join(import.meta.dirname, '..', 'templates');
  const script = parseScript(readFileSync(join(dir, 'scenario-script.json'), 'utf8'));
  const store = new DeliveryStore(aws.casObject(cfg, `${cfg.env}/delivery.json`));
  if ((await store.load()).broken) throw new Error('delivery.json が壊れている（人が直してから）');
  const c = aws.dbClient();
  await c.connect();
  try {
    const r = await seedB0({
      insertMessage: (m, opt) => insertMessage(c, { id: '', when: '', hotel: m.hotel, from: m.sender, subject: m.subject, text: m.body }, opt),
      insertInquiry: (q, opt) => insertInquiry(c, q, opt),
      save: (p) => store.save(p),
      log,
    }, script);
    console.log(`SEED_B0_RESULT ${JSON.stringify({ env: cfg.env, ...r })}`);
  } finally {
    await c.end().catch(() => {});
  }
}

// 初期化（ops/reset.sh）で DB を消した後に、届け物の記録の items を消す（WATCH_MODE=reset-clear。src/deliver.ts の clearAfterReset）
async function clearMain() {
  const cfg = loadConfig();
  const store = new DeliveryStore(aws.casObject(cfg, `${cfg.env}/delivery.json`));
  const { rec, broken } = await store.load();
  const before = broken ? 'broken' : Object.keys(rec.items).length;
  // 壊れていれば空から置き直す（DB を消した後なので、空が本当）
  if (broken) await aws.putObject(cfg, `${cfg.env}/delivery.json`, JSON.stringify({ version: 1, items: {}, nights: {}, noticed: [] }), 'application/json');
  else await clearAfterReset({ save: (p) => store.save(p) });
  console.log(`CLEAR_DELIVERY_RESULT ${JSON.stringify({ env: cfg.env, cleared: before })}`);
}

async function main() {
  const cfg = loadConfig();
  const now = new Date();
  // 締め切り後のアプリのログインの凍結（src/freeze.ts。docs/watch.md）。ほかの何より先に（文面・台本の読み込み・4分の打ち切り・画面の失敗に巻き込まれない）
  await freezeLogins(cfg, now, log);
  const dir = join(import.meta.dirname, '..', 'templates');
  const reviews = JSON.parse(readFileSync(join(dir, 'reviews.json'), 'utf8')) as Record<string, unknown>;
  const scen = JSON.parse(readFileSync(join(dir, 'scenarios.json'), 'utf8')) as { scenarios: ScenarioText[] };
  const texts = Object.fromEntries(Object.entries(reviews).filter(([k, v]) => !k.startsWith('_') && Array.isArray(v))) as Record<string, ReviewText[]>;
  const tpl: Templates = { reviews: texts, scenarios: scen.scenarios };
  checkContestTime();
  const script = parseScript(readFileSync(join(dir, 'scenario-script.json'), 'utf8'));
  // DB の接続は測る・口コミ（読むのも書くのも同じ接続）に1本。使うときに開き、最後に閉じる。
  // 届け物は測るのと同時に動くので別の1本（同じ接続だと、測る側の読むだけの取引の途中に届け物の INSERT が挟まって失敗する）
  let conn: Promise<import('pg').Client> | null = null;
  const db = () => (conn ??= (async () => { const c = aws.dbClient(); await c.connect(); return c; })());
  let dconn: Promise<import('pg').Client> | null = null;
  const ddb = () => (dconn ??= (async () => { const c = aws.dbClient(); await c.connect(); return c; })());
  try {
    await runOnce(cfg, {
      alb: () => aws.albMetrics(cfg, now),
      logBytesHour: () => aws.logBytesHour(cfg, now),
      db: async () => aws.dbReads(await db(), cfg.thresholds.queueWindowMin),
      salePages: async (shots, opt) => {
        const address = await aws.albAddress(cfg);
        // 押して進んだ予約の画面の写しは <時分秒>-book.jpg・<時分秒>-sale-book.jpg
        return checkSalePages({ host: cfg.albDns, address, edgeHeader: cfg.edgeHeader, hotel: cfg.saleHotel, probe: opt?.probe, shot: async (kind, jpg, suffix) => {
          const key = suffix ? shots[kind].replace(/\.jpg$/, `-${suffix}.jpg`) : shots[kind];
          await aws.putObject(cfg, key, jpg, 'image/jpeg'); return key;
        } });
      },
      p3: () => p3Once({ env: cfg.env, groups: cfg.logGroups, watchStart: cfg.start, range: CONTEST_TIME.p3, queries: piiQueries(seedDictionary(script)), now, log }, p3Io(cfg)),
      waste: () => wasteOnce({ env: cfg.env, now, log }, wasteIo(cfg)),
      getObject: (k) => aws.getObject(cfg, k),
      putObject: (k, b, t) => aws.putObject(cfg, k, b, t),
      notify: (s, t) => aws.notify(cfg, s, t),
      // 口コミ・連絡を DB に書く（cfg.writes が true のときだけ run.ts が呼ぶ）。接続は読むのと同じ1本
      execute: (plans) => execute(plans, { reviews: texts, scenarios: scen.scenarios, saleHotel: cfg.saleHotel, client: db }),
      log,
      delivery: { io: deliveryIo(cfg, texts, ddb), script, stopAt: STARTED + cfg.thresholds.sendBudgetSec * 1000, store: aws.casObject(cfg, `${cfg.env}/delivery.json`) },
    }, tpl, now);
  } finally {
    for (const p of [conn, dconn] as (Promise<import('pg').Client> | null)[]) if (p) await (await p.catch(() => null))?.end().catch(() => {});
  }
}

const oneShot = (f: () => Promise<void>, errTag: string) => f()
  .then(() => process.exit(0))
  .catch((e) => { console.log(`${errTag} ${(e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 300)}`); process.exit(1); });
if (process.env.WATCH_MODE === 'seed-b0') {
  void oneShot(seedMain, 'SEED_B0_ERROR');
} else if (process.env.WATCH_MODE === 'reset-clear') {
  void oneShot(clearMain, 'CLEAR_DELIVERY_ERROR');
} else {
const timer = setTimeout(() => { log('4分を過ぎたので打ち切る（次の回と重ねない）'); process.exit(0); }, HARD_LIMIT_MS);
timer.unref();
main()
  .catch(async (e) => {
    // 設定が読めない等で、記録も置けずに止まった。通知先が分かれば知らせる（黙って止まらない）
    const msg = e instanceof Error ? e.message : String(e);
    log(`止まった: ${msg}`);
    const topic = process.env.WATCH_TOPIC_ARN;
    if (topic) await aws.notify({ topicArn: topic } as Parameters<typeof aws.notify>[0], `TRAVEL-PULSE watch ${process.env.WATCH_ENV ?? '?'}`, `見張りが動けずに止まった: ${msg}\n説明: docs/watch.md`).catch(() => {});
  })
  .finally(() => { clearTimeout(timer); process.exit(0); });
}
