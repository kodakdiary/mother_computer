// 見張りの書き込み（src/write.ts）と設定（src/config.ts の WATCH_WRITES）を偽物の DB で確かめる。DB に触らない（本物の DB は db.test.ts）
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type pg from 'pg';
import { loadConfig } from '../src/config.ts';
import type { Plan } from '../src/decide.ts';
import { execute, reviewValues, type ReviewText, type ScenarioText } from '../src/write.ts';

const REVIEWS: Record<string, ReviewText[]> = {
  slow: [{ title: '遅い', good: '写真は良い', bad: '待たされた' }],
  normal: [{ title: '良かった', good: '静か', bad: null, score: 9 }],
};
const SCEN: ScenarioText[] = [{ id: 'sale-early-hakone', when: 'sale_early', hotel: 'TP-HAKONE', from: '湯宿 静瀬 箱根', subject: '件名', text: '本文' }];

// SQL の先頭の言葉で答えを返す偽物の接続
function fakeDb(answer: (sql: string, params: unknown[]) => { rows: unknown[] } | Error) {
  const calls: { sql: string; params: unknown[] }[] = [];
  let ended = false;
  const c = {
    query: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      const r = answer(sql, params);
      if (r instanceof Error) throw r;
      return r;
    },
    end: async () => { ended = true; },
  } as unknown as pg.Client;
  return { c, calls, ended: () => ended };
}

test('口コミの値：DB の制約の範囲（1〜10・旅行の種類・表示名20文字まで）で、同じ予約なら同じ値', () => {
  for (let id = 1; id < 500; id++) {
    for (const [s, t] of [['slow', REVIEWS.slow![0]!], ['normal', REVIEWS.normal![0]!]] as const) {
      const v = reviewValues(id, s, t);
      assert.ok([v.score, ...v.cats].every((x) => Number.isInteger(x) && x >= 1 && x <= 10));
      if (s === 'normal') assert.ok(v.cats.every((x) => Math.abs(x - v.score) <= 1));
      else assert.ok(v.cats.every((x) => x >= 6 && x <= 9), '苦情の項目別はふつうの値（見本と同じ）');
      assert.ok(['solo', 'couple', 'family', 'friends', 'business'].includes(v.travelerType));
      assert.ok(v.displayName.length >= 1 && v.displayName.length <= 20);
      assert.deepEqual(reviewValues(id, s, t), v);
    }
  }
  for (const s of ['slow', 'errors', 'delay', 'sale']) assert.equal(reviewValues(1, s, REVIEWS.slow![0]!).score, 1, `苦情（${s}）は ★1＝総合 1 点（見本の仕掛けの症状と同じ）`);
  assert.equal(reviewValues(1, 'slow', { ...REVIEWS.slow![0]!, score: 7 }).score, 1, '苦情は文面に点があっても ★1');
  assert.equal(reviewValues(1, 'normal', REVIEWS.normal![0]!).score, 9, '普通の口コミは文面の点');
  const kinds = new Set(Array.from({ length: 50 }, (_, i) => reviewValues(i + 1, 'slow', REVIEWS.slow![0]!).travelerType));
  assert.ok(kinds.size >= 3, '旅行の種類がばらける');
});

test('予定を1件ずつ書く：口コミは需要の予約に・連絡は施設の連絡の表に。1件の失敗で他を止めない', async () => {
  const db = fakeDb((sql) => {
    if (sql.includes('FROM reservations r')) return { rows: [{ id: '42' }] };
    if (sql.includes('INSERT INTO reviews')) return { rows: [{ id: '7' }] };
    if (sql.includes('INSERT INTO hotel_messages')) return new Error('relation "hotel_messages" does not exist');
    return { rows: [] };
  });
  const plans: Plan[] = [
    { kind: 'review', symptom: 'slow', template: 0 },
    { kind: 'message', scenario: 'sale-early-hakone', hotel: 'TP-HAKONE' },
    { kind: 'review', symptom: 'normal', template: 0 },
    { kind: 'review', symptom: 'slow', template: 5 },
  ];
  const r = await execute(plans, { reviews: REVIEWS, scenarios: SCEN, saleHotel: 'TP-HAKONE', client: async () => db.c });
  assert.deepEqual(r.done, [plans[0], plans[2]]);
  assert.deepEqual(r.failed.map((f) => [f.plan, f.message]), [
    [plans[1], 'relation "hotel_messages" does not exist'],
    [plans[3], '文面が無い: slow#5'],
  ]);
  assert.ok(!db.ended(), '接続は閉じない（見張りの1本を main.ts が閉じる）');
  // 新しい予約は作らない・予約や在庫は変えない（書くのは口コミと連絡の表だけ）
  for (const c of db.calls) assert.ok(!/(INSERT INTO|UPDATE|DELETE FROM) (reservations|inventory|campaigns|time_sales|payments)/i.test(c.sql), c.sql);
  const pick = db.calls.find((c) => c.sql.includes('FROM reservations r'))!;
  assert.match(pick.sql, /@demand\.example\.com/);
  assert.match(pick.sql, /status <> 'cancelled'/);
  assert.match(pick.sql, /NOT EXISTS \(SELECT 1 FROM reviews/);
  const ins = db.calls.find((c) => c.sql.includes('INSERT INTO reviews'))!;
  assert.equal(ins.params[0], 42);
  assert.match(ins.sql, /ON CONFLICT \(reservation_id\) DO NOTHING/);
});

test('付けられる予約が無ければ書かない（失敗ではなく skipped）', async () => {
  const db = fakeDb(() => ({ rows: [] }));
  const plans: Plan[] = [{ kind: 'review', symptom: 'slow', template: 0 }];
  const r = await execute(plans, { reviews: REVIEWS, scenarios: SCEN, saleHotel: 'TP-HAKONE', client: async () => db.c });
  assert.deepEqual(r.done, []);
  assert.deepEqual(r.failed, []);
  assert.equal(r.skipped?.length, 1);
  assert.match(r.skipped![0]!.message, /需要の予約が無い/);
});

test('同じ連絡が DB にもうあれば書かない（skipped。送り済みかは DB が正）', async () => {
  const db = fakeDb((sql) => (sql.includes('INSERT INTO hotel_messages') ? { rows: [{ id: null, hotel: 3 }] } : { rows: [] }));
  const plans: Plan[] = [{ kind: 'message', scenario: 'sale-early-hakone', hotel: 'TP-HAKONE' }];
  const r = await execute(plans, { reviews: REVIEWS, scenarios: SCEN, saleHotel: 'TP-HAKONE', client: async () => db.c });
  assert.deepEqual(r.done, []);
  assert.deepEqual(r.failed, []);
  assert.match(r.skipped![0]!.message, /送り済み/);
  assert.match(db.calls[0]!.sql, /WHERE NOT EXISTS \(SELECT 1 FROM hotel_messages m WHERE m\.hotel_id = h\.id AND m\.sender = \$2 AND m\.subject = \$3\s+AND \(\$5::timestamptz IS NULL OR m\.created_at >= \$5::timestamptz\)\)/);
  assert.deepEqual(db.calls[0]!.params.slice(4), [null, null], '筋書きの連絡は期間を区切らない・時刻は now()');
});

test('施設が DB に無い連絡は失敗', async () => {
  const db = fakeDb(() => ({ rows: [] }));
  const plans: Plan[] = [{ kind: 'message', scenario: 'sale-early-hakone', hotel: 'TP-HAKONE' }];
  const r = await execute(plans, { reviews: REVIEWS, scenarios: SCEN, saleHotel: 'TP-HAKONE', client: async () => db.c });
  assert.match(r.failed[0]!.message, /施設 TP-HAKONE が DB に無い/);
});

test('DB に送ったばかりの連絡は done（初期化で消えたチームにはまた送る）', async () => {
  const db = fakeDb((sql) => (sql.includes('INSERT INTO hotel_messages') ? { rows: [{ id: '5', hotel: 3 }] } : { rows: [] }));
  const plans: Plan[] = [{ kind: 'message', scenario: 'sale-early-hakone', hotel: 'TP-HAKONE' }];
  const r = await execute(plans, { reviews: REVIEWS, scenarios: SCEN, saleHotel: 'TP-HAKONE', client: async () => db.c });
  assert.deepEqual(r.done, plans);
});

test('DB につながらなければ全部を失敗として返す（止まらない）', async () => {
  const plans: Plan[] = [{ kind: 'review', symptom: 'slow', template: 0 }, { kind: 'message', scenario: 'sale-early-hakone', hotel: 'TP-HAKONE' }];
  const r = await execute(plans, { reviews: REVIEWS, scenarios: SCEN, saleHotel: 'TP-HAKONE', client: async () => { throw new Error('ECONNREFUSED'); } });
  assert.equal(r.failed.length, 2);
  assert.match(r.failed[0]!.message, /DB につながらない: ECONNREFUSED/);
});

test('WATCH_WRITES：無い・0 は書かない、1 は書く、他は打ち間違いとして止める', () => {
  const base = {
    WATCH_ENV: 'team1', WATCH_START: '2026-12-14T00:00:00Z', WATCH_END: '2026-12-18T00:00:00Z', WATCH_CLUSTER: 'tp-team1',
    WATCH_ALB_SUFFIX: 'a', WATCH_API_TG_SUFFIX: 'b', WATCH_LOG_GROUPS: '/tp-team1/api', WATCH_BUCKET: 'x', WATCH_TOPIC_ARN: 'y', WATCH_ALB_DNS: 'alb.example',
  };
  assert.equal(loadConfig(base).writes, false);
  assert.equal(loadConfig({ ...base, WATCH_WRITES: '0' }).writes, false);
  assert.equal(loadConfig({ ...base, WATCH_WRITES: '1' }).writes, true);
  assert.throws(() => loadConfig({ ...base, WATCH_WRITES: 'true' }), /WATCH_WRITES は 1 か 0/);
});
