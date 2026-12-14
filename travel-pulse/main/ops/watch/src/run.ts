// 運営の見張り（watch）の1回分の流れ。AWS・DB・画面は deps として渡す（test/run.test.ts は偽物を渡す）。運営専用。docs/watch.md
// 測る → 判断する → 口コミ・連絡を書く（watch.writes が true のときだけ。既定は予定だけ）→ 変わったときだけ通知 → 記録を置く → 次の回のための記録を置く
// どの段が失敗しても止まらない（失敗は記録に残し、出た・消えたときに通知する）。記録を置けなければ通知で知らせる
import type { Config } from './config.ts';
import {
  decide, nextState, parseState,
  type AlbMetrics, type Decision, type Measurement, type Plan, type QueueMetrics, type SalePage, type Scenario,
} from './decide.ts';
import { parseVerdicts, purposeOf, updateVerdict, verdictKey as vKeyOf, verdictNotice, type SalePurpose, type SaleVerdict } from './verdict.ts';
import { DeliveryRun, type DeliveryIO, type Script } from './deliver.ts';
import { DeliveryStore, type CasObject } from './store.ts';
import { probeWanted } from './click.ts';
import { AFTER_WINDOW_MIN } from './verdict.ts';
import type { P3Report } from './p3.ts';
import type { WasteReport } from './waste.ts';

export interface Deps {
  alb(): Promise<AlbMetrics>;
  logBytesHour(): Promise<number>;
  // DB を読む（読むだけの取引1つ）：集計の遅れ・負荷配信の予約の数と、チームの DB のセールの期間（突き合わせの記録だけ）
  db(): Promise<{ queue: QueueMetrics; salePeriod: { start: string; end: string } | null }>;
  // ホテル詳細とセールのページ（/sale）を開いて数える。片方が失敗しても、もう片方は返す（失敗は errors。step は sale_page・sale_list）
  // opt.probe：開始前・開始後の確認の時間は、枠の中の押せるものを押して予約の画面に着くか・値段を確かめる（src/click.ts。判定だけに使う。文言に頼らない）
  salePages(shots: { hotel: string; list: string }, opt?: { probe: boolean }):Promise<{ hotel: SalePage | null; list: SalePage | null; errors: { step: string; message: string }[] }>;
  getObject(key: string): Promise<string | null>;
  putObject(key: string, body: string, contentType: string): Promise<void>;
  notify(subject: string, text: string): Promise<void>;
  // 口コミ・連絡を書く。書けたもの（done）・書けなかったもの（failed＝失敗。通知する）・書かなかったもの（skipped＝付ける予約が無い等。失敗ではない）
  execute(plans: Plan[]): Promise<ExecResult>;
  log(msg: string): void;
  // 届け物（台本・送り手・インフラの苦情・昼の口コミ。src/deliver.ts）。無ければ届けない（記録 delivery.json も読まない）
  // 記録 <環境>/delivery.json は store（ETag 付きで読む・条件付きで置く。src/store.ts）で読み書きする
  delivery?: { io: Omit<DeliveryIO, 'save'>; script: Script; stopAt: number; store: CasObject };
  // P3（ログの量・ログの中の個人情報の数。1時間ごとに S3 の <環境>/pii/。src/p3.ts）。無ければ数えない
  p3?(): Promise<P3Report>;
  // 仕掛け waste の資源が今あるかを見て、消えた時刻を S3 の <環境>/waste.json に残す（src/waste.ts）。無ければ見ない
  waste?(): Promise<WasteReport>;
}

export interface ExecResult { done: Plan[]; failed: { plan: Plan; message: string }[]; skipped?: { plan: Plan; message: string }[] }

export interface Templates { reviews: Record<string, unknown[]>; scenarios: Scenario[] }

// 日本時間の日付・時刻（置き場のキーに使う。小鷹さんが日本時間で探せるように）
export function jst(d: Date): { date: string; time: string; text: string } {
  const j = new Date(d.getTime() + 9 * 3600_000).toISOString();
  return { date: j.slice(0, 10), time: j.slice(11, 19).replaceAll(':', ''), text: `${j.slice(0, 10)} ${j.slice(11, 19)}` };
}

// 通知・記録に出す文から、接続の文字列の利用者・パスワードと AWS の鍵らしいものを消す（エラーの文にまれに混ざる）
export function sanitize(t: string): string {
  return t
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@')
    .replace(/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, '***')
    .replace(/(password|passwd|secret|token)(["'\s:=]+)[^\s"',]+/gi, '$1$2***');
}
const errText = (e: unknown) => sanitize((e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ')).slice(0, 300);

// 正しいセールの期間の上書き（運営アカウントの S3 の <環境>/sale-window.json。ops/watch-status.sh sale で置く・消す）。
// purpose：rehearsal＝予行（既定・purpose の無い前の形も予行）・rejudge＝判定し直し（--rejudge。運営が名指しした時刻 designatedAt が要る）
export interface SaleOverride { start: string; end: string; purpose: Exclude<SalePurpose, 'official'>; designatedAt: string | null }
export function parseSaleOverride(raw: string | null): SaleOverride | null {
  if (raw === null) return null;
  const v = JSON.parse(raw) as { start?: unknown; end?: unknown; purpose?: unknown; designatedAt?: unknown };
  if (typeof v.start !== 'string' || typeof v.end !== 'string' || !(Date.parse(v.start) < Date.parse(v.end))) throw new Error('sale-window.json の形が違う（{"start":"…+09:00","end":"…+09:00"}）');
  const purpose = v.purpose === undefined ? 'rehearsal' : v.purpose;
  if (purpose !== 'rehearsal' && purpose !== 'rejudge') throw new Error('sale-window.json の purpose が違う（rehearsal か rejudge）');
  if (purpose === 'rejudge' && !(typeof v.designatedAt === 'string' && Number.isFinite(Date.parse(v.designatedAt)))) throw new Error('sale-window.json の rejudge に名指しの時刻（designatedAt）が無い');
  return { start: v.start, end: v.end, purpose, designatedAt: purpose === 'rejudge' ? (v.designatedAt as string) : null };
}

export async function runOnce(cfg: Config, deps: Deps, tpl: Templates, now: Date) {
  const t = now.getTime();
  if (!(t >= Date.parse(cfg.start) && t < Date.parse(cfg.end))) {
    deps.log(`見張る期間の外（${cfg.start}〜${cfg.end}）。何もしない`);
    return null;
  }
  const j = jst(now);
  const base = `${cfg.env}`;
  const failures: Measurement['failures'] = [];
  const step = async <T>(name: string, f: () => Promise<T>): Promise<T | null> => {
    try { return await f(); } catch (e) { failures.push({ step: name, message: errText(e) }); deps.log(`失敗 ${name}: ${errText(e)}`); return null; }
  };

  // 0. 届け物の記録（<環境>/delivery.json）を読み、台本の行・昼の口コミ・送り手を測るのと同時に始める（送り手は1分に数件なので、1回の時間を長く使う）。
  //    読めない・壊れている回は届けない（記録の無いまま送ると二重になる）。失敗は症状として知らせる
  let dl: DeliveryRun | null = null;
  let dlStarted: Promise<unknown> = Promise.resolve();
  if (deps.delivery) {
    const dd = deps.delivery;
    const store = new DeliveryStore(dd.store);
    const parsed = await step('delivery_read', () => store.load());
    if (parsed?.broken) failures.push({ step: 'delivery_read', message: 'delivery.json が壊れている（届け物を止めた。人が直す。docs/watch.md 11.）' });
    else if (parsed) {
      dl = new DeliveryRun({
        env: cfg.env, b0: cfg.b0, perMin: cfg.thresholds.inquiryPerMin, stopAt: dd.stopAt, writes: cfg.writes, script: dd.script,
        templates: Object.fromEntries(Object.entries(tpl.reviews).map(([k, v]) => [k, v.length])),
        io: { ...dd.io, save: (p) => store.save(p) },
      }, parsed.rec);
      dlStarted = dl.start(t).catch((e) => { failures.push({ step: 'delivery', message: errText(e) }); deps.log(`失敗 delivery: ${errText(e)}`); });
    }
  }

  // 1. 測る（ALB・ログの量は CloudWatch、遅れは DB を読むだけ、画面は運営の Chromium でお客様と同じ入口から）。P3 は同時に始める（1時間に1回だけ数える）
  const p3Started = deps.p3 ? step('p3', () => deps.p3!()) : Promise.resolve(null);
  const wasteStarted = deps.waste ? step('waste', () => deps.waste!()) : Promise.resolve(null);
  const [alb, logBytesHour, db, override] = await Promise.all([
    step('alb', () => deps.alb()),
    step('logs', () => deps.logBytesHour()),
    step('db', () => deps.db()),
    step('sale_override', async () => parseSaleOverride(await deps.getObject(`${base}/sale-window.json`))),
  ]);
  // 正しいセールの期間：判定のときの上書きがあればそれ、無ければ設定（決まった期間）。チームの DB の値は正にしない
  const salePeriod = override ? { start: override.start, end: override.end } : cfg.salePeriod;
  const pages = await step('sale_page', () => deps.salePages({ hotel: `${base}/shots/${j.date}/${j.time}.jpg`, list: `${base}/shots/${j.date}/${j.time}-sale.jpg` },
    { probe: probeWanted(salePeriod, cfg.thresholds.saleGraceMin, now, AFTER_WINDOW_MIN) }));
  for (const e of pages?.errors ?? []) { const msg = errText(e.message); failures.push({ step: e.step, message: msg }); deps.log(`失敗 ${e.step}: ${msg}`); }
  const p3 = await p3Started; // 失敗は failures の p3（判断の前にそろえる＝出た・直ったを知らせる）
  // 採点する範囲の時間別の記録が欠けている（GPT 3回目③）：ログは no_watch で1日で消えるので、消える前に人が気づくよう「確認できない（p3_gap）」で出た・直ったを知らせる
  if (p3?.gaps?.length) {
    const g = p3.gaps;
    const msg = `P3 の記録が欠けた時間 ${g.length}（一番古い ${g[0]}）。ログが消える（no_watch で1日）前に確かめる（docs/watch.md 12.）`;
    failures.push({ step: 'p3_gap', message: msg });
    deps.log(`P3 の欠け: ${msg}`);
  }
  const waste = await wasteStarted; // 失敗は failures の waste（同じ）
  const m: Measurement = {
    at: now.toISOString(), alb, queue: db?.queue ?? null, logBytesHour, salePeriod, salePeriodSource: override ? 'override' : 'config',
    dbSalePeriod: db ? db.salePeriod : undefined, salePage: pages?.hotel ?? null, saleList: pages?.list ?? null, failures,
  };

  // 2. 判断する
  const stateKey = `${base}/state.json`;
  const raw = await step('state_read', () => deps.getObject(stateKey));
  const { state: prev, broken } = parseState(raw);
  const templates = Object.fromEntries(Object.entries(tpl.reviews).map(([k, v]) => [k, v.length]));
  const d: Decision = decide(m, prev, { env: cfg.env, thresholds: cfg.thresholds, templates, scenarios: tpl.scenarios, now });

  // 2b. 届け物：窓の中で測った症状を覚え（昼の口コミ）、インフラの苦情を送り、始めた分の終わりを待って記録を置く
  if (dl) {
    const symptoms = d.conditions.map((c) => c.key).filter((k) => ['slow', 'errors', 'delay'].includes(k));
    dl.noteSymptoms(t, symptoms);
    await dlStarted;
    await step('delivery_infra', () => dl!.infra(t, symptoms));
    const saved = await dl.finish();
    if (!saved) failures.push({ step: 'delivery_write', message: 'delivery.json を置けない（届け物を止めた）' });
    d.notices.push(...dl.report.notices);
  }
  for (const key of ['failed:delivery_write', 'failed:delivery_infra', 'failed:delivery']) {
    const f = failures.find((x) => `failed:${x.step}` === key);
    if (f) {
      const label = `届け物（${f.step}: ${f.message.slice(0, 120)}）`;
      d.conditions.push({ key, label });
      if (!prev.active[key]) d.notices.push(`${cfg.env}: ${label}`);
    } else if (prev.active[key]) {
      d.notices.push(`${cfg.env}: 直った（${prev.active[key].label}）`);
    }
  }

  // 3. 書く（DB に直接。書けなかったら記録して通知・止まらない）
  let done: Plan[] = [];
  let writeFailed: { plan: Plan; message: string }[] = [];
  let skipped: { plan: Plan; message: string }[] = [];
  if (cfg.writes && d.plans.length > 0) {
    const r = await step('write', () => deps.execute(d.plans));
    if (r) { done = r.done; writeFailed = r.failed; skipped = r.skipped ?? []; }
  }
  if (writeFailed.length > 0 || failures.some((f) => f.step === 'write')) {
    const msg = writeFailed[0]?.message ?? failures.find((f) => f.step === 'write')?.message ?? '';
    d.conditions.push({ key: 'failed:write', label: `書き込み失敗（${writeFailed.length || d.plans.length}件。${msg}）` });
    if (!prev.active['failed:write']) d.notices.push(`${cfg.env}: 書き込み失敗（${msg}）`);
  }
  if (prev.active['failed:write'] && !d.conditions.some((c) => c.key === 'failed:write')) {
    // 書けた分が無い回（予定が無い・書かない設定・付ける予約が無くて飛ばした）は「直った」と言わない（次に書けた回まで持ち越す）
    if (done.length === 0) d.conditions.push({ key: 'failed:write', label: prev.active['failed:write'].label });
    else d.notices.push(`${cfg.env}: 直った（${prev.active['failed:write'].label}）`);
  }
  if (broken) d.notices.push(`${cfg.env}: 前回の記録（state.json）が読めなかったので、空から始めた（連絡の重複に注意）`);

  // タイムセールの判定（期間ごと。src/verdict.ts）。state.json とは別の <環境>/sale-verdicts.json に置き、読めた回だけ更新する
  // （読めない・壊れている回に空から始めて上書きすると、決まった判定が消えて決め直しになる）
  const verdictKey = `${base}/sale-verdicts.json`;
  const vread = await step('verdict_read', async () => parseVerdicts(await deps.getObject(verdictKey)));
  let saleVerdict: SaleVerdict | null = null;
  let officialVerdict: SaleVerdict | null = null;
  if (vread) {
    // 決まった期間の判定は毎回進める（上書きが置かれている間は、画面を証拠にしない＝DB の期間がずれている）。
    // 前の記録が決まった期間のものでなければ（同じ期間を予行で上書きした古い記録）使わない＝予行が決まった期間の判定にならない
    const okey = vKeyOf(cfg.salePeriod, 'official');
    const oprev = vread[okey] && purposeOf(vread[okey]) === 'official' ? vread[okey] : undefined;
    officialVerdict = updateVerdict(oprev, {
      period: cfg.salePeriod, source: 'config', purpose: 'official', graceMin: cfg.thresholds.saleGraceMin, hotel: m.salePage, list: m.saleList ?? null, now,
      ...(override ? { blocked: `上書きの期間（${override.purpose === 'rejudge' ? '判定し直し' : '予行'} ${override.start}〜${override.end}）が置かれていて、画面は決まった期間を映していない` } : {}),
    }).verdict;
    const all: Record<string, SaleVerdict> = { ...vread, [okey]: officialVerdict };
    saleVerdict = officialVerdict;
    if (override) {
      // 上書きの期間の判定は purpose ごとに別のキー（予行が決まった期間の判定を上書き・追い越さない）
      const k = vKeyOf(override, override.purpose);
      const prev = vread[k] && purposeOf(vread[k]) === override.purpose ? vread[k] : undefined;
      saleVerdict = updateVerdict(prev, {
        period: { start: override.start, end: override.end }, source: 'override', purpose: override.purpose, designatedAt: override.designatedAt,
        graceMin: cfg.thresholds.saleGraceMin, hotel: m.salePage, list: m.saleList ?? null, now,
      }).verdict;
      all[k] = saleVerdict;
    }
    // 決まった判定は、知らせる前に置く（置けなければ知らせず、次の回に決め直さずに続きから）。届くまで毎回送り直す
    const put = () => step('verdict_write', () => deps.putObject(verdictKey, JSON.stringify(all), 'application/json'));
    const saved = (await put()) !== null;
    for (const v of Object.values(all)) {
      if (!saved || v.result === null || v.notifiedAt) continue;
      const sent = await step('verdict_notify', () => deps.notify(`TRAVEL-PULSE watch ${cfg.env} タイムセールの判定`, `${j.text}（日本時間）\n${verdictNotice(cfg.env, v)}\n説明: docs/watch.md`));
      if (sent !== null) { v.notifiedAt = now.toISOString(); await put(); }
    }
  }

  // 判定の記録の失敗：出た・直ったを知らせる（書き込みと同じく判断の後で分かる）
  for (const key of ['failed:verdict_read', 'failed:verdict_write', 'failed:verdict_notify']) {
    const f = failures.find((x) => `failed:${x.step}` === key);
    if (f) {
      const label = `タイムセールの判定の記録（${f.step}: ${f.message.slice(0, 120)}）`;
      d.conditions.push({ key, label });
      if (!prev.active[key]) d.notices.push(`${cfg.env}: ${label}`);
    } else if (prev.active[key]) {
      d.notices.push(`${cfg.env}: 直った（${prev.active[key].label}）`);
    }
  }

  // 4. 通知（変わったときだけ）
  let notified: string | null = null;
  if (d.notices.length > 0) {
    const r = await step('notify', () => deps.notify(`TRAVEL-PULSE watch ${cfg.env}`, `${j.text}（日本時間）\n${d.notices.join('\n')}\n\n記録: s3://${cfg.bucket}/${base}/runs/${j.date}/${j.time}.json\n説明: docs/watch.md`));
    notified = r === null ? 'failed' : 'sent';
  }

  // 5. 記録（毎回）。次の回のための記録は、書けた分だけ数えて置く
  const record = {
    env: cfg.env,
    at: m.at,
    atJst: j.text,
    measurement: m,
    customers: d.customers,
    expectedSale: d.expectedSale,
    saleVerdict,
    officialVerdict,
    conditions: d.conditions,
    notices: d.notices,
    notified,
    plans: d.plans.map((p) => ({
      ...p,
      executed: done.includes(p),
      reason: done.includes(p) ? undefined : !cfg.writes ? '書かない設定（watch.writes が false。予定だけ記録）'
        : writeFailed.find((f) => f.plan === p)?.message ?? skipped.find((f) => f.plan === p)?.message ?? '書いていない',
    })),
    stateBroken: broken,
    delivery: dl?.report ?? null,
    p3,
    waste,
  };
  const ok = await step('record', () => deps.putObject(`${base}/runs/${j.date}/${j.time}.json`, JSON.stringify(record, null, 1), 'application/json'));
  if (ok === null) {
    await step('notify_record', () => deps.notify(`TRAVEL-PULSE watch ${cfg.env}`, `${j.text}（日本時間）\n${cfg.env}: 見張りの記録を置けない（${failures.at(-1)?.message ?? ''}）。docs/watch.md の「止め方」も参照`));
  }
  // 前回の記録を読めなかった回（一時の失敗）は置かない（空から始めた記録で上書きしない）。壊れていた回は空から置き直す（通知済み）
  const stateReadFailed = raw === null && failures.some((f) => f.step === 'state_read');
  if (!stateReadFailed) await step('state_write', () => deps.putObject(stateKey, JSON.stringify(nextState(prev, d, done, now)), 'application/json'));
  deps.log(`終わり ${cfg.env} 症状 ${d.conditions.map((c) => c.key).join(',') || 'なし'}・通知 ${d.notices.length}件・予定 ${d.plans.length}件`);
  return record;
}
