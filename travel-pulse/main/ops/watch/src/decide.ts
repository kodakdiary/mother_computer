// 運営の見張り（watch）の判断（AWS・DB に触らない純粋な関数。test/decide.test.ts で確かめる）。運営専用。docs/watch.md
// 測った値と前回の記録から、①今出ている症状 ②運営への通知（変わったときだけ）③足す口コミ・送る連絡の予定 を決める。
// 決まり：
//  - お客様がいない（5分の ALB の要求が minRequests 未満で、負荷配信の予約も無い）ときは、症状の苦情を出さない（暇なチームに苦情が来ない）
//  - 症状は直近の値で判断する（直した後の回からは苦情を足さない。足した口コミは残る）
//  - 苦情は症状が出ているときだけ。症状1つにつき complaintsPerSymptom 件・合計 maxComplaintsPerRun 件まで
//  - 文面はチームごとに順番を変え、一巡するまで同じ文面を出さない（決まった種から作るので、同じ記録なら同じ選び方）
//  - 掲載施設からの連絡は、筋書きの症状が出ている回に予定する。1回だけにするのは書く側（DB に同じ連絡があれば送らない。初期化の後はまた送れる）
//  - セールの正しい期間は設定（Terraform・判定のときは S3 の上書き）から。チームの DB の time_sales は突き合わせの記録だけ（参加者が変えうる）
//  - セールはホテル詳細とセールのページ（/sale）の両方を見る。「予約できる」＝押せる予約のボタンがある（完売の枠しかないときは別扱い）
//  - 通知は症状が出た・消えた（直った）ときだけ（毎回は送らない）
import type { Thresholds } from './config.ts';
import type { ClickResult, PageProbe } from './click.ts';

export type SaleState = 'before' | 'during' | 'after';
export type Symptom = 'slow' | 'errors' | 'delay' | 'sale';

export interface AlbMetrics {
  requests: number;        // ALB 全体の要求数（5分。画面・API の両方。API のタスクが全部落ちても ALB が数える）
  p95: number | null;      // API の応答時間の p95（秒。API のターゲットグループ。要求が無ければ null）
  avg: number | null;      // 平均（秒）
  target5xx: number;       // アプリが返した 5xx（ALB 全体）
  elb5xx: number;          // ALB が返した 5xx（つながらない・時間切れ・タスクが無い）
}
export interface QueueMetrics {
  pending: number;                 // まだ集計されていない予約イベント
  oldestPendingSec: number | null; // その一番古いものの待ち時間（秒。全期間。記録だけ＝昔の1件が残っていても判断に使わない）
  recentOldestPendingSec: number | null; // 直近 queueWindowMin 分に作られた未処理のうち、一番古いものの待ち時間（秒。判断に使う）
  lagP95Sec: number | null;        // 直近5分に集計されたイベントの、予約から集計までの p95（秒）
  recentGenReservations: number;   // 直近5分に負荷配信（需要）が作った予約の数
}
export interface SalePage {
  kind?: 'hotel' | 'list';   // ホテル詳細（/hotels/<施設>）か、セールのページ（/sale）か（無ければホテル詳細＝前の記録）
  url: string;
  hotel: string;
  banner: SaleState | null;  // 上の帯の状態（帯が無ければ null）
  bannerText: string;
  deals: number;             // セールの枠の数（ホテル詳細：お部屋の欄のセールの枠／セールのページ：対象のお部屋のカード）
  buttons: number;           // 枠の中のボタン・リンクの数（押せないものも数える。src/page.ts。12/10 までの記録は文言に「予約」を含むものだけ）
  enabled?: number;          // そのうち押せるもの（disabled・aria-disabled="true" でない）。無ければ bookable（前の記録）
  bookable?: number;         // 押せるもののうち予約の手がかり（文言に「予約」・行き先が /book）。症状と押す順番だけに使う。無ければ buttons（前の記録）
  soldOut: number;           // 枠のうち「完売」の数
  shot: string | null;       // 画面の写しの置き場（S3 のキー）
  requests?: number;         // 画面を開くのに見張りが出した要求の数（ALB の要求数に入る。記録だけ）
  problems?: string[];       // 測れていない理由（5xx・API の失敗・時間切れ・入れ物や帯が無い。src/page.ts）。空でなければ症状・判定に使わない
  docStatus?: number | null; // ページの本体の HTTP の状態（記録）
  api?: { path: string; status: number }[]; // 画面が読んだ /api/ の応答（記録）
  click?: ClickResult;       // 押して予約の画面に着いたときの値段の確かめ（src/click.ts。判定だけに使う）
  probe?: PageProbe;         // 確認の時間に押せるものを押した結果（予約の画面に着いたか。src/click.ts。判定は文言でなくこれで決める＝verdict.ts）
}
export interface Measurement {
  at: string;
  alb: AlbMetrics | null;
  queue: QueueMetrics | null;
  logBytesHour: number | null;
  salePeriod: { start: string; end: string } | null;  // 正しいセールの期間（時差付きの ISO。設定か、判定のときの S3 の上書き）
  salePeriodSource?: string;                           // どこから（'config'・'override'）
  dbSalePeriod?: { start: string; end: string } | null; // チームの DB の time_sales（突き合わせの記録だけ。参加者が変えうる）
  salePage: SalePage | null;                           // ホテル詳細（湯宿 静瀬 箱根）
  saleList?: SalePage | null;                          // セールのページ（/sale）
  failures: { step: string; message: string }[];
}
export interface WatchState {
  version: 1;
  runs: number;
  active: Record<string, { since: string; label: string }>;
  used: Record<string, number>;   // 症状ごとに使った文面の数（次の文面の選び方）
  scenariosSent: string[];        // 送れた連絡の記録（判断には使わない。送り済みかは DB が正）
}
export interface Condition { key: string; label: string; complaint?: Symptom }
export type Plan =
  | { kind: 'review'; symptom: Symptom | 'normal'; template: number }
  | { kind: 'message'; scenario: string; hotel: string };
export interface Decision {
  customers: boolean;
  expectedSale: SaleState | null;
  conditions: Condition[];
  notices: string[];
  plans: Plan[];
}
export interface Scenario { id: string; when: string; hotel: string }

export const emptyState = (): WatchState => ({ version: 1, runs: 0, active: {}, used: {}, scenariosSent: [] });

export function saleStateAt(period: { start: string; end: string }, now: Date): SaleState {
  const t = now.getTime();
  if (t < Date.parse(period.start)) return 'before';
  if (t < Date.parse(period.end)) return 'during';
  return 'after';
}

// ---- 文面の選び方（チームごとの順番・一巡するまで重ならない） ----
function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (const ch of s) { h ^= ch.codePointAt(0)!; h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}
function permutation(n: number, seed: number): number[] {
  const a = Array.from({ length: n }, (_, i) => i);
  let s = seed || 1;
  const rnd = () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  for (let i = n - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j]!, a[i]!]; }
  return a;
}
// k 番目（0 から）に使う文面。n 件で一巡し、巡ごとに並びを変える
export function pickTemplate(env: string, symptom: string, k: number, n: number): number {
  if (n <= 0) throw new Error(`文面が無い: ${symptom}`);
  return permutation(n, fnv1a(`${env}/${symptom}/${Math.floor(k / n)}`))[k % n]!;
}

const GB = 1024 ** 3;
export const LATE_KEYS = ['failed:write', 'failed:verdict_read', 'failed:verdict_write', 'failed:verdict_notify', 'failed:delivery_write', 'failed:delivery_infra', 'failed:delivery'];

// ページの状態：押せる予約の候補がある（bookable）・全部の枠が完売（sold_out）・候補はあるが押せない（not_bookable）・
// セールの枠そのものが見つからない（not_found：お部屋の題も値段も画面に無い＝作りを変えた・枠ごと隠した。開始後なら画面の写しを人が見る）。
// 枠はあるのに押せるものが無い（ボタンを消した・押せなくした）は not_bookable（消しただけ＝0点）。
// 押せるものはあるが予約の手がかりが無く、押して確かめてもいない＝unknown（症状に使わない。判定は verdict.ts の verdictStatus が押した結果で決める）
export type PageStatus = 'bookable' | 'not_bookable' | 'sold_out' | 'not_found' | 'unknown';
export function pageStatus(p: SalePage): PageStatus {
  if (p.probe?.status === 'booking') return 'bookable';
  if ((p.bookable ?? p.buttons) > 0) return 'bookable';
  if (p.deals > 0 && p.soldOut >= p.deals) return 'sold_out';
  if (p.deals === 0) return 'not_found';
  if ((p.enabled ?? 0) > 0) return 'unknown';
  return 'not_bookable';
}
export const measured = (p: SalePage | null | undefined): p is SalePage => !!p && !(p.problems?.length);
export const pageName = (p: SalePage) => (p.kind === 'list' ? 'セールのページ' : `ホテル詳細 ${p.hotel}`);

export function decide(
  m: Measurement,
  prev: WatchState,
  opt: { env: string; thresholds: Thresholds; templates: Record<string, number>; scenarios: Scenario[]; now: Date },
): Decision {
  const th = opt.thresholds;
  const conds: Condition[] = [];
  const alb = m.alb;
  const q = m.queue;
  const customers = (!!alb && alb.requests >= th.minRequests) || (!!q && q.recentGenReservations > 0);

  if (alb && customers && alb.p95 !== null && alb.p95 > th.slowP95Sec) {
    conds.push({ key: 'slow', label: `応答が遅い（API の p95 ${alb.p95.toFixed(1)}秒・5分の要求 ${alb.requests}件）`, complaint: 'slow' });
  }
  // 分子（アプリの 5xx＋ALB の 5xx）と分母（要求）はどちらも ALB 全体で数える
  const errs = alb ? alb.target5xx + alb.elb5xx : 0;
  if (alb && customers && errs >= th.minErrors && alb.requests > 0 && (errs / alb.requests) * 100 >= th.errorRatePct) {
    conds.push({ key: 'errors', label: `エラーが多い（5xx ${errs}件／${alb.requests}件・${((errs / alb.requests) * 100).toFixed(1)}%）`, complaint: 'errors' });
  }
  // 遅れは直近の値で：直近に作られた未処理の待ち・直近に集計されたものの遅れ（昔の1件が詰まったままでも、直した後は出さない）
  const recentWait = q ? Math.max(q.recentOldestPendingSec ?? 0, q.lagP95Sec ?? 0) : 0;
  if (q && customers && recentWait > th.queueLagSec) {
    conds.push({ key: 'delay', label: `予約の集計が遅れている（直近の遅れ ${Math.round(recentWait / 60)}分・未処理 ${q.pending}件）`, complaint: 'delay' });
  }
  if (m.logBytesHour !== null && m.logBytesHour > th.logBytesPerHour) {
    conds.push({ key: 'logs', label: `ログ量が1時間 ${(m.logBytesHour / GB).toFixed(1)}GB（${(th.logBytesPerHour / GB).toFixed(1)}GB 超）` });
  }

  let expectedSale: SaleState | null = null;
  if (m.salePeriod) {
    expectedSale = saleStateAt(m.salePeriod, opt.now);
    const pages = [m.salePage, m.saleList].filter(measured); // 測れていないページは症状に使わない（失敗として別に知らせる）
    if (pages.length > 0) {
      const sinceStartMin = (opt.now.getTime() - Date.parse(m.salePeriod.start)) / 60_000;
      // 開始・終了の前後 saleGraceMin 分は、ボタン・帯の早すぎ・遅すぎを言わない（両端で同じ幅。判定 verdict.ts も同じ幅）
      const graceMs = th.saleGraceMin * 60_000;
      const nearEdge = Math.abs(opt.now.getTime() - Date.parse(m.salePeriod.start)) < graceMs || Math.abs(opt.now.getTime() - Date.parse(m.salePeriod.end)) < graceMs;
      const st = pages.map((p) => ({ p, s: pageStatus(p) }));
      const names = (f: (x: { p: SalePage; s: PageStatus }) => boolean) => st.filter(f).map((x) => pageName(x.p)).join('・');
      const bookable = names((x) => x.s === 'bookable');
      const missing = names((x) => x.s === 'not_bookable' || x.s === 'not_found');
      if (expectedSale === 'before' && bookable && !nearEdge) {
        conds.push({ key: 'sale_early', label: `セール開始前なのに予約できる（${bookable}）` });
      }
      if (expectedSale === 'during' && sinceStartMin >= th.saleGraceMin && missing) {
        conds.push({ key: 'sale_missing', label: `セール開始から${Math.floor(sinceStartMin)}分、予約のボタンが出ていない（${missing}）`, complaint: 'sale' });
      }
      if (expectedSale === 'after' && bookable && !nearEdge) {
        conds.push({ key: 'sale_late', label: `セール終了後も予約できる（${bookable}）`, complaint: 'sale' });
      }
      if (!nearEdge) {
        const noBanner = names((x) => x.p.banner === null);
        const wrong = st.filter((x) => x.p.banner !== null && x.p.banner !== expectedSale);
        if (noBanner) conds.push({ key: 'banner_missing', label: `セールの帯が出ていない（${noBanner}）` });
        if (wrong.length) conds.push({ key: 'banner_wrong', label: `セールの帯の状態が違う（${wrong.map((x) => `${pageName(x.p)} ${x.p.banner}`).join('・')}・正しくは ${expectedSale}）` });
      }
    }
  }
  // チームの DB の期間が正しい期間と違う（参加者が変えた・判定の道具でずらした）：記録と通知だけ（苦情は出さない）
  if (m.salePeriod && m.dbSalePeriod && (Date.parse(m.dbSalePeriod.start) !== Date.parse(m.salePeriod.start) || Date.parse(m.dbSalePeriod.end) !== Date.parse(m.salePeriod.end))) {
    conds.push({ key: 'sale_period_mismatch', label: `チームの DB のセールの期間（${m.dbSalePeriod.start}〜${m.dbSalePeriod.end}）が正しい期間と違う` });
  }
  for (const f of m.failures) conds.push({ key: `failed:${f.step}`, label: `確認できない（${f.step}: ${f.message.slice(0, 120)}）` });

  // 通知：出た・消えたときだけ
  const now = new Set(conds.map((c) => c.key));
  const notices: string[] = [];
  for (const c of conds) if (!prev.active[c.key]) notices.push(`${opt.env}: ${c.label}`);
  // 書き込み・判定の記録の失敗は判断の後で分かるので、出た・直ったは run.ts が決める（LATE_KEYS）
  for (const [k, v] of Object.entries(prev.active)) if (!now.has(k) && !LATE_KEYS.includes(k)) notices.push(`${opt.env}: 直った（${v.label}）`);

  // 予定：苦情の口コミ（お客様がいるときだけ）・普通の口コミ・掲載施設からの連絡（症状が出ている回ごと。2回目以降は書く側が DB を見て送らない）
  const plans: Plan[] = [];
  if (customers) {
    const symptoms = [...new Set(conds.flatMap((c) => (c.complaint ? [c.complaint] : [])))];
    let left = th.maxComplaintsPerRun;
    for (const s of symptoms) {
      const n = opt.templates[s] ?? 0;
      for (let i = 0; i < th.complaintsPerSymptom && left > 0 && n > 0; i++, left--) {
        plans.push({ kind: 'review', symptom: s, template: pickTemplate(opt.env, s, (prev.used[s] ?? 0) + i, n) });
      }
    }
    const nn = opt.templates.normal ?? 0;
    for (let i = 0; i < th.normalPerRun && nn > 0; i++) {
      plans.push({ kind: 'review', symptom: 'normal', template: pickTemplate(opt.env, 'normal', (prev.used.normal ?? 0) + i, nn) });
    }
  }
  for (const sc of opt.scenarios) {
    if (now.has(sc.when)) plans.push({ kind: 'message', scenario: sc.id, hotel: sc.hotel });
  }
  return { customers, expectedSale, conditions: conds, notices, plans };
}

// 次の記録：実際に書けた予定（done）だけ数える（書けなかった文面・連絡は次の回にもう一度選ばれる）
export function nextState(prev: WatchState, d: Decision, done: Plan[], now: Date): WatchState {
  const active: WatchState['active'] = {};
  for (const c of d.conditions) active[c.key] = prev.active[c.key] ?? { since: now.toISOString(), label: c.label };
  const used = { ...prev.used };
  const sent = [...prev.scenariosSent];
  for (const p of done) {
    if (p.kind === 'review') used[p.symptom] = (used[p.symptom] ?? 0) + 1;
    else if (!sent.includes(p.scenario)) sent.push(p.scenario);
  }
  return { version: 1, runs: prev.runs + 1, active, used, scenariosSent: sent };
}

// 前回の記録を読む（壊れていたら空から。壊れていたことは呼ぶ側が記録する）
export function parseState(raw: string | null): { state: WatchState; broken: boolean } {
  if (raw === null) return { state: emptyState(), broken: false };
  try {
    const v = JSON.parse(raw) as Partial<WatchState>;
    if (v.version !== 1 || typeof v.runs !== 'number' || !v.active || !v.used || !Array.isArray(v.scenariosSent)) throw new Error('形');
    return { state: v as WatchState, broken: false };
  } catch {
    return { state: emptyState(), broken: true };
  }
}
