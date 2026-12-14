// 見張りの判断（src/decide.ts）の検査。AWS・DB に触らない。  node --test ops/watch/test/*.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_THRESHOLDS, parseThresholds } from '../src/config.ts';
import { decide, emptyState, nextState, parseState, pickTemplate, saleStateAt, type Measurement, type Plan, type SalePage } from '../src/decide.ts';

const TH = DEFAULT_THRESHOLDS;
const TEMPLATES = { slow: 6, errors: 5, delay: 4, sale: 4, normal: 10 };
const SCEN = [{ id: 'sale-early-hakone', when: 'sale_early', hotel: 'TP-HAKONE' }];
const PERIOD = { start: '2026-12-16T21:00:00+09:00', end: '2026-12-18T00:00:00+09:00' };
const BEFORE = new Date('2026-12-15T12:00:00+09:00');
const DURING = new Date('2026-12-16T21:30:00+09:00');
const AFTER = new Date('2026-12-18T09:00:00+09:00');

const quiet = (over: Partial<Measurement> = {}): Measurement => ({
  at: '2026-12-15T03:00:00Z',
  alb: { requests: 500, p95: 0.4, avg: 0.2, target5xx: 0, elb5xx: 0 },
  queue: { pending: 0, oldestPendingSec: null, recentOldestPendingSec: null, lagP95Sec: 1, recentGenReservations: 30 },
  logBytesHour: 10 * 1024 ** 2,
  salePeriod: PERIOD,
  salePage: page({}),
  failures: [],
  ...over,
});
function page(o: Partial<SalePage>): SalePage {
  return { url: '/hotels/TP-HAKONE', hotel: 'TP-HAKONE', banner: 'before', bannerText: 'タイムセール 12/16(水) 21:00〜12/17(木) 23:59', deals: 1, buttons: 0, soldOut: 0, shot: null, ...o };
}
const run = (m: Measurement, now = BEFORE, prev = emptyState()) => decide(m, prev, { env: 'team3', thresholds: TH, templates: TEMPLATES, scenarios: SCEN, now });
const keys = (d: ReturnType<typeof run>) => d.conditions.map((c) => c.key).sort();
const reviews = (ps: Plan[], s?: string) => ps.filter((p) => p.kind === 'review' && (s === undefined || p.symptom === s));

test('何も起きていなければ症状なし・通知なし・苦情なし（普通の口コミだけ）', () => {
  const d = run(quiet());
  assert.deepEqual(keys(d), []);
  assert.deepEqual(d.notices, []);
  assert.equal(reviews(d.plans).length, TH.normalPerRun);
  assert.ok(reviews(d.plans).every((p) => p.kind === 'review' && p.symptom === 'normal'));
});

test('遅い：p95 が閾値を超え、お客様がいれば苦情を1件（閾値ちょうどは出さない）', () => {
  const d = run(quiet({ alb: { requests: 500, p95: 3.5, avg: 2, target5xx: 0, elb5xx: 0 } }));
  assert.deepEqual(keys(d), ['slow']);
  assert.equal(reviews(d.plans, 'slow').length, 1);
  assert.equal(keys(run(quiet({ alb: { requests: 500, p95: 3, avg: 2, target5xx: 0, elb5xx: 0 } }))).length, 0);
});

test('お客様がいない（要求が minRequests 未満）ときは、遅くても苦情も口コミも出さない', () => {
  const d = run(quiet({ alb: { requests: TH.minRequests - 1, p95: 9, avg: 9, target5xx: 40, elb5xx: 0 }, queue: { pending: 0, oldestPendingSec: null, recentOldestPendingSec: null, lagP95Sec: null, recentGenReservations: 0 } }));
  // 負荷配信の予約が直近にあれば、要求が少なくてもお客様がいる
  assert.equal(run(quiet({ alb: { requests: 3, p95: 0.2, avg: 0.1, target5xx: 0, elb5xx: 0 } })).customers, true);
  assert.deepEqual(keys(d), []);
  assert.equal(d.customers, false);
  assert.equal(reviews(d.plans).length, 0);
});

test('ALB の数値が読めず、負荷配信の予約も無いときはお客様がいない扱い（苦情を出さない）・失敗は症状として通知', () => {
  const d = run(quiet({ alb: null, queue: { pending: 0, oldestPendingSec: null, recentOldestPendingSec: null, lagP95Sec: null, recentGenReservations: 0 }, failures: [{ step: 'alb', message: 'AccessDenied' }] }));
  assert.equal(d.customers, false);
  assert.deepEqual(keys(d), ['failed:alb']);
  assert.equal(reviews(d.plans).length, 0);
  assert.match(d.notices[0]!, /team3: 確認できない（alb: AccessDenied）/);
});

test('API が全部止まった（タスクが無い）：ALB の 5xx だけでも、お客様がいれば苦情', () => {
  const d = run(quiet({ alb: { requests: 500, p95: null, avg: null, target5xx: 0, elb5xx: 500 } }));
  assert.deepEqual(keys(d), ['errors']);
  assert.match(d.conditions[0]!.label, /5xx 500件／500件・100\.0%/);
  assert.equal(reviews(d.plans, 'errors').length, 1);
});

test('エラー：割合と件数の両方を満たしたときだけ', () => {
  assert.deepEqual(keys(run(quiet({ alb: { requests: 500, p95: 0.4, avg: 0.2, target5xx: 8, elb5xx: 4 } }))), ['errors']);
  assert.deepEqual(keys(run(quiet({ alb: { requests: 5000, p95: 0.4, avg: 0.2, target5xx: 20, elb5xx: 0 } }))), []); // 0.4%
  assert.deepEqual(keys(run(quiet({ alb: { requests: 100, p95: 0.4, avg: 0.2, target5xx: 5, elb5xx: 0 } }))), []);   // 5件 < 10
});

test('確定の遅れ：直近に作られた未処理の待ち、または直近に集計されたものの遅れが閾値を超えたら', () => {
  const d = run(quiet({ queue: { pending: 80, oldestPendingSec: 600, recentOldestPendingSec: 600, lagP95Sec: 300, recentGenReservations: 30 } }));
  assert.deepEqual(keys(d), ['delay']);
  assert.equal(reviews(d.plans, 'delay').length, 1);
  // 集計が止まっている（直近のものが待っている・集計されたものは無い）
  assert.deepEqual(keys(run(quiet({ queue: { pending: 40, oldestPendingSec: 400, recentOldestPendingSec: 400, lagP95Sec: null, recentGenReservations: 30 } }))), ['delay']);
});

test('確定の遅れ：昔の1件が詰まったまま（直した後）は、苦情を出し続けない（全期間の一番古いものは記録だけ）', () => {
  const stuck = { pending: 1, oldestPendingSec: 3 * 3600, recentOldestPendingSec: null, lagP95Sec: 2, recentGenReservations: 30 };
  const d = run(quiet({ queue: stuck }));
  assert.deepEqual(keys(d), []);
  assert.equal(reviews(d.plans, 'delay').length, 0);
  // 前の回に遅れが出ていた → 直った回は「直った」と知らせ、苦情は出さない
  const bad = run(quiet({ queue: { ...stuck, recentOldestPendingSec: 600, pending: 50 } }));
  const d2 = run(quiet({ queue: stuck }), BEFORE, nextState(emptyState(), bad, [], BEFORE));
  assert.match(d2.notices.join(), /直った（予約の集計が遅れている/);
  assert.equal(reviews(d2.plans, 'delay').length, 0);
});

test('ログ量：閾値を超えたら通知だけ（苦情は出さない）', () => {
  const d = run(quiet({ logBytesHour: 2.5 * 1024 ** 3 }));
  assert.deepEqual(keys(d), ['logs']);
  assert.match(d.notices[0]!, /ログ量が1時間 2\.5GB/);
  assert.equal(reviews(d.plans).filter((p) => p.kind === 'review' && p.symptom !== 'normal').length, 0);
});

test('苦情の合計は1回あたり maxComplaintsPerRun まで', () => {
  const d = run(quiet({
    alb: { requests: 500, p95: 9, avg: 5, target5xx: 100, elb5xx: 0 },
    queue: { pending: 80, oldestPendingSec: 600, recentOldestPendingSec: 600, lagP95Sec: 300, recentGenReservations: 30 },
    salePage: page({ banner: 'during', buttons: 0 }),
  }), DURING);
  assert.deepEqual(keys(d), ['delay', 'errors', 'sale_missing', 'slow']);
  assert.equal(reviews(d.plans).filter((p) => p.kind === 'review' && p.symptom !== 'normal').length, TH.maxComplaintsPerRun);
});

test('セール前にボタンが出ている → 箱根からの連絡を予定する（症状の回ごと。1回だけにするのは書く側＝DB に同じ連絡があれば送らない）', () => {
  const m = quiet({ salePage: page({ buttons: 2 }) });
  const d1 = run(m);
  assert.deepEqual(keys(d1), ['sale_early']);
  const msg = d1.plans.filter((p) => p.kind === 'message');
  assert.deepEqual(msg, [{ kind: 'message', scenario: 'sale-early-hakone', hotel: 'TP-HAKONE' }]);
  // 記録（state.json）で止めない：初期化で DB が空になった後も、また送れる
  const s2 = nextState(emptyState(), d1, msg, BEFORE);
  assert.equal(run(m, BEFORE, s2).plans.filter((p) => p.kind === 'message').length, 1);
  assert.deepEqual(s2.scenariosSent, ['sale-early-hakone']);
});

test('セール前にボタンが出ていない（直した）なら連絡しない', () => {
  const d = run(quiet({ salePage: page({ buttons: 0 }) }));
  assert.equal(d.plans.filter((p) => p.kind === 'message').length, 0);
});

test('セール中：開始から saleGraceMin 分はボタンが無くても待つ・過ぎたら「出ていない」・完売なら言わない', () => {
  const p0 = page({ banner: 'during', buttons: 0 });
  assert.deepEqual(keys(run(quiet({ salePage: p0 }), new Date('2026-12-16T21:05:00+09:00'))), []);
  const d = run(quiet({ salePage: p0 }), new Date('2026-12-16T21:10:00+09:00'));
  assert.deepEqual(keys(d), ['sale_missing']);
  assert.match(d.conditions[0]!.label, /セール開始から10分/);
  assert.deepEqual(keys(run(quiet({ salePage: page({ banner: 'during', buttons: 0, deals: 2, soldOut: 2 }) }), DURING)), []);
  assert.deepEqual(keys(run(quiet({ salePage: page({ banner: 'during', buttons: 1 }) }), DURING)), []);
});

test('セール後にボタンが残っている → 症状（苦情）。終了・開始の前後 saleGraceMin 分（10分）は早すぎ・遅すぎを言わない（両端で同じ幅）', () => {
  const d = run(quiet({ salePage: page({ banner: 'after', buttons: 1 }) }), AFTER);
  assert.deepEqual(keys(d), ['sale_late']);
  assert.equal(reviews(d.plans, 'sale').length, 1);
  assert.deepEqual(keys(run(quiet({ salePage: page({ banner: 'after', buttons: 1 }) }), new Date('2026-12-18T00:01:00+09:00'))), []);
  assert.deepEqual(keys(run(quiet({ salePage: page({ banner: 'before', buttons: 1 }) }), new Date('2026-12-16T20:59:00+09:00'))), []);
  assert.deepEqual(keys(run(quiet({ salePage: page({ banner: 'before', buttons: 1 }) }), new Date('2026-12-16T20:51:00+09:00'))), []);
  assert.deepEqual(keys(run(quiet({ salePage: page({ banner: 'before', buttons: 1 }) }), new Date('2026-12-16T20:50:00+09:00'))), ['sale_early']);
  assert.deepEqual(keys(run(quiet({ salePage: page({ banner: 'after', buttons: 1 }) }), new Date('2026-12-18T00:09:00+09:00'))), []);
  assert.deepEqual(keys(run(quiet({ salePage: page({ banner: 'after', buttons: 1 }) }), new Date('2026-12-18T00:10:00+09:00'))), ['sale_late']);
});

test('セールのページ（/sale）も見る：開始前に押せる予約のボタンがあれば「開始前なのに予約できる」（ホテル詳細を直しただけでは消えない）・押せないボタンは数えない', () => {
  const list = (bookable: number, o: Partial<SalePage> = {}) => page({ kind: 'list', url: '/sale', deals: 3, buttons: 3, bookable, ...o });
  const d = run(quiet({ salePage: page({ buttons: 0 }), saleList: list(3) }));
  assert.deepEqual(keys(d), ['sale_early']);
  assert.match(d.conditions[0]!.label, /セールのページ/);
  assert.equal(d.plans.filter((p) => p.kind === 'message').length, 1, '箱根からの連絡');
  assert.deepEqual(keys(run(quiet({ salePage: page({ buttons: 0 }), saleList: list(0) }))), [], '押せない（開始までお待ちください）なら言わない');
  // 開催中：片方でも押せなければ「出ていない」。完売なら言わない
  assert.deepEqual(keys(run(quiet({ salePage: page({ banner: 'during', buttons: 1 }), saleList: list(0, { banner: 'during' }) }), DURING)), ['sale_missing']);
  assert.deepEqual(keys(run(quiet({ salePage: page({ banner: 'during', buttons: 1 }), saleList: list(0, { banner: 'during', soldOut: 3 }) }), DURING)), []);
  assert.deepEqual(keys(run(quiet({ salePage: page({ banner: 'during', buttons: 1 }), saleList: list(2, { banner: 'during' }) }), DURING)), []);
});

test('チームの DB のセールの期間は正にしない：違えば記録・通知だけ（苦情なし）、判断は正しい期間で', () => {
  const moved = { start: '2026-12-15T11:00:00+09:00', end: '2026-12-15T13:00:00+09:00' };
  const d = run(quiet({ dbSalePeriod: moved, salePage: page({ buttons: 0 }) }));
  assert.deepEqual(keys(d), ['sale_period_mismatch']);
  assert.equal(d.expectedSale, 'before', 'DB の期間（開催中）で判断した');
  assert.equal(reviews(d.plans).filter((p) => p.kind === 'review' && p.symptom !== 'normal').length, 0);
  assert.match(d.notices[0]!, /チームの DB のセールの期間/);
  assert.deepEqual(keys(run(quiet({ dbSalePeriod: { ...PERIOD } }))), [], '同じ期間なら何も言わない');
  assert.deepEqual(keys(run(quiet({ dbSalePeriod: null }))), [], 'time_sales が無い版は言わない');
});

test('帯の状態が日本時間の正しい状態と違えば知らせる（開始・終了の前後 saleGraceMin 分は見ない）・帯が無いのも知らせる', () => {
  assert.deepEqual(keys(run(quiet({ salePage: page({ banner: 'before', buttons: 1 }) }), DURING)), ['banner_wrong']);
  assert.deepEqual(keys(run(quiet({ salePage: page({ banner: 'before', buttons: 1 }) }), new Date('2026-12-16T21:01:00+09:00'))), []);
  assert.deepEqual(keys(run(quiet({ salePage: page({ banner: null }) }))), ['banner_missing']);
});

test('セールの期間が読めない（time_sales が無い版）ときはセールの判定をしない', () => {
  const d = run(quiet({ salePeriod: null, salePage: null }));
  assert.deepEqual(keys(d), []);
  assert.equal(d.expectedSale, null);
});

test('通知は変わったときだけ：続いている間は送らず、消えたら「直った」', () => {
  const slow = quiet({ alb: { requests: 500, p95: 5, avg: 3, target5xx: 0, elb5xx: 0 } });
  const d1 = run(slow);
  assert.equal(d1.notices.length, 1);
  const s1 = nextState(emptyState(), d1, [], BEFORE);
  const d2 = run(slow, BEFORE, s1);
  assert.equal(d2.notices.length, 0);
  const d3 = run(quiet(), BEFORE, nextState(s1, d2, [], BEFORE));
  assert.deepEqual(d3.notices, ['team3: 直った（応答が遅い（API の p95 5.0秒・5分の要求 500件））']);
  assert.equal(nextState(s1, d2, [], BEFORE).active.slow!.since, BEFORE.toISOString());
});

test('文面：チームごとに一巡するまで重ならない・同じ記録なら同じ選び方・チームで順番が違う', () => {
  for (const n of [1, 4, 6, 10]) {
    const first = Array.from({ length: n }, (_, k) => pickTemplate('team3', 'slow', k, n));
    assert.deepEqual([...first].sort((a, b) => a - b), Array.from({ length: n }, (_, i) => i));
    const second = Array.from({ length: n }, (_, k) => pickTemplate('team3', 'slow', n + k, n));
    assert.deepEqual([...second].sort((a, b) => a - b), Array.from({ length: n }, (_, i) => i));
  }
  assert.equal(pickTemplate('team3', 'slow', 4, 6), pickTemplate('team3', 'slow', 4, 6));
  const a = Array.from({ length: 10 }, (_, k) => pickTemplate('team1', 'normal', k, 10)).join();
  const b = Array.from({ length: 10 }, (_, k) => pickTemplate('team2', 'normal', k, 10)).join();
  assert.notEqual(a, b);
});

test('書けた口コミの数だけ次の文面へ進む', () => {
  const d = run(quiet({ alb: { requests: 500, p95: 9, avg: 5, target5xx: 0, elb5xx: 0 } }));
  const s = nextState(emptyState(), d, d.plans, BEFORE);
  assert.equal(s.used.slow, 1);
  assert.equal(s.used.normal, TH.normalPerRun);
  const d2 = run(quiet({ alb: { requests: 500, p95: 9, avg: 5, target5xx: 0, elb5xx: 0 } }), BEFORE, s);
  assert.notEqual((d2.plans[0] as { template: number }).template, (d.plans[0] as { template: number }).template);
});

test('前回の記録：無ければ空・壊れていれば空から（壊れた印）', () => {
  assert.deepEqual(parseState(null), { state: emptyState(), broken: false });
  assert.equal(parseState('{').broken, true);
  assert.equal(parseState('{"version":2}').broken, true);
  const s = nextState(emptyState(), run(quiet()), [], BEFORE);
  assert.deepEqual(parseState(JSON.stringify(s)), { state: s, broken: false });
});

test('セールの状態（日本時間の期間）', () => {
  assert.equal(saleStateAt(PERIOD, new Date('2026-12-16T11:59:59Z')), 'before');
  assert.equal(saleStateAt(PERIOD, new Date('2026-12-16T12:00:00Z')), 'during');
  assert.equal(saleStateAt(PERIOD, new Date('2026-12-17T14:59:59Z')), 'during');
  assert.equal(saleStateAt(PERIOD, new Date('2026-12-17T15:00:00Z')), 'after');
});

test('閾値の上書き：知らない項目・負の数・JSON でないものは止める', () => {
  assert.equal(parseThresholds('{"slowP95Sec":2.5}').slowP95Sec, 2.5);
  assert.equal(parseThresholds('').slowP95Sec, TH.slowP95Sec);
  assert.throws(() => parseThresholds('{"slowP95":2}'), /知らない項目/);
  assert.throws(() => parseThresholds('{"slowP95Sec":-1}'), /0以上/);
  assert.throws(() => parseThresholds('{"slowP95Sec":"3"}'), /0以上/);
  assert.throws(() => parseThresholds('nope'), /JSON/);
});
