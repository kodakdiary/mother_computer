// 運営の見張り（watch）の書き込み：苦情・普通の口コミと、掲載施設からの連絡を参加者の DB に直接書く。運営専用。docs/watch.md
// 決まり（新しい予約は作らない・セールや在庫は変えない）：
//  - 口コミは、負荷配信（需要）が直近 REVIEW_WINDOW_MIN 分に作った、取り消されていない・まだ口コミの無い予約に付ける
//    （チェックイン済みを先に選ぶ。セールの苦情はセールのホテルの予約を先に選ぶ）。付ける予約が無ければ書かない（失敗ではない）
//  - 接続は見張りの1回分の1本（読むのと同じ。main.ts が開いて閉じる）。1件ずつ別の取引（1件の失敗で他を巻き込まない）。表・列が無い等は失敗として返す（run.ts が記録して通知する）
//  - 連絡を送ったかは DB が正（同じ施設・送り主・件名があれば送らない）。初期化で消えたチームにはまた送る
//  - 点数・旅行の種類・表示名は予約 ID から決める（同じ予約なら同じ値。乱数に頼らない）
import type pg from 'pg';
import type { Plan, Scenario } from './decide.ts';
import { sanitize, type ExecResult } from './run.ts';

export const REVIEW_WINDOW_MIN = 60;

export interface ReviewText { title: string; good: string; bad: string | null; score?: number }
export interface ScenarioText extends Scenario { from: string; subject: string; text: string }

const TRAVELERS = ['solo', 'couple', 'family', 'friends', 'business'] as const;
const INITIALS = ['K.S.', 'M.T.', 'Y.N.', 'A.K.', 'H.I.', 'R.O.', 'S.M.', 'T.W.', 'N.Y.', 'E.F.', 'J.H.', 'C.U.'];
// 苦情の総合点：仕掛けの症状の苦情は ★1（藤原さん 12/10）。見本の口コミ（ops/contest-data/gen-reviews.mjs）の仕掛けの症状と同じ総合 1 点
// （10点満点。画面は X.X で出す）。項目別はホテルの評価なのでふつうの値（6〜9。見本と同じ。苦情だけ項目別まで低いと見張りの口コミと見分けられる）。
// 普通の口コミは文面の点、項目別は総合点から ±1
export const COMPLAINT_SCORE: Record<string, number> = { slow: 1, errors: 1, delay: 1, sale: 1 };

function mix(n: number): number {
  let h = (n ^ 0x9e3779b9) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}
const clamp = (v: number) => Math.min(10, Math.max(1, v));

// 予約 ID と文面から、口コミの1行に入れる値を決める（DB の CHECK 制約に合う範囲だけ）
export function reviewValues(reservationId: number, symptom: string, t: ReviewText) {
  const h = mix(reservationId);
  const complaint = symptom in COMPLAINT_SCORE;
  const score = clamp(complaint ? COMPLAINT_SCORE[symptom]! : t.score ?? 5);
  const cats = Array.from({ length: 6 }, (_, i) => clamp(complaint ? 6 + ((h >>> (i * 2)) & 3) : score + (((h >>> (i * 2)) & 3) % 3) - 1));
  return {
    score,
    cats,
    travelerType: TRAVELERS[h % TRAVELERS.length]!,
    displayName: INITIALS[(h >>> 8) % INITIALS.length]!,
    title: t.title, good: t.good, bad: t.bad,
  };
}

type Q = Pick<pg.Client, 'query'>;

// 口コミを1件。付けられる予約が無ければ null
// range を渡すと、その時間（昼の口コミ＝前の夜の窓）に作られた需要の予約に付ける（渡さなければ直近 REVIEW_WINDOW_MIN 分）
export async function insertReview(c: Q, symptom: string, t: ReviewText, saleHotel: string, range?: { start: number; end: number }): Promise<number | null> {
  const pick = await c.query<{ id: string }>(
    `SELECT r.id FROM reservations r JOIN hotels h ON h.id = r.hotel_id
      WHERE r.email LIKE '%@demand.example.com' AND r.status <> 'cancelled'
        AND (CASE WHEN $4::timestamptz IS NULL THEN r.created_at > now() - make_interval(mins => $1::int)
                  ELSE r.created_at >= $4::timestamptz AND r.created_at < $5::timestamptz END)
        AND NOT EXISTS (SELECT 1 FROM reviews v WHERE v.reservation_id = r.id)
      ORDER BY (h.code = $2 AND $3::boolean) DESC, (r.status = 'checked_in') DESC, r.created_at DESC, r.id DESC
      LIMIT 1`,
    [REVIEW_WINDOW_MIN, saleHotel, symptom === 'sale', range ? new Date(range.start).toISOString() : null, range ? new Date(range.end).toISOString() : null],
  );
  const row = pick.rows[0];
  if (!row) return null;
  const id = Number(row.id);
  const v = reviewValues(id, symptom, t);
  const ins = await c.query<{ id: string }>(
    `INSERT INTO reviews (hotel_id, reservation_id, score, cleanliness, location, staff, facilities, comfort, value,
                          traveler_type, title, good, bad, display_name)
     SELECT hotel_id, id, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13 FROM reservations WHERE id = $1
     ON CONFLICT (reservation_id) DO NOTHING RETURNING id`,
    [id, v.score, ...v.cats, v.travelerType, v.title, v.good, v.bad, v.displayName],
  );
  return ins.rows[0] ? Number(ins.rows[0].id) : null;
}

// 掲載施設からの連絡を1件（app の hotel_messages。施設が管理画面から送ったのと同じ形）。
// 同じ施設・送り主・件名の連絡が DB にもうあれば送らない（since を渡すと、その時刻より後にあるものだけを見る＝インフラの苦情は窓ごとに1回）。
// createdAt を渡すとその時刻で入れる（開始の便を初期化で入れるとき）。返り値：書いた（'sent'）・もうあった（'exists'）
export async function insertMessage(c: Q, s: ScenarioText, opt: { since?: number; createdAt?: number } = {}): Promise<'sent' | 'exists'> {
  const r = await c.query<{ id: string | null; hotel: number }>(
    `WITH h AS (SELECT id FROM hotels WHERE code = $1),
          ins AS (INSERT INTO hotel_messages (hotel_id, sender, subject, body, created_at)
                  SELECT h.id, $2, $3, $4, COALESCE($6::timestamptz, now()) FROM h
                   WHERE NOT EXISTS (SELECT 1 FROM hotel_messages m WHERE m.hotel_id = h.id AND m.sender = $2 AND m.subject = $3
                                       AND ($5::timestamptz IS NULL OR m.created_at >= $5::timestamptz))
                  RETURNING id)
     SELECT (SELECT id FROM ins) AS id, h.id AS hotel FROM h`,
    [s.hotel, s.from, s.subject, s.text, opt.since === undefined ? null : new Date(opt.since).toISOString(), opt.createdAt === undefined ? null : new Date(opt.createdAt).toISOString()],
  );
  if (!r.rows[0]) throw new Error(`施設 ${s.hotel} が DB に無い`);
  return r.rows[0].id === null ? 'exists' : 'sent';
}

// お問い合わせを1件、DB に直接（台本の行・開始の便の種）。受付番号は決まったもの（deliver.ts の inquiryCode）＝同じ番号があれば書かない
export async function insertInquiry(c: Q, q: { code: string; category: string; name: string; email: string; hotel: string | null; body: string }, opt: { createdAt?: number } = {}): Promise<'sent' | 'exists'> {
  if (q.hotel !== null && !(await c.query('SELECT 1 FROM hotels WHERE code = $1', [q.hotel])).rows[0]) throw new Error(`施設 ${q.hotel} が DB に無い`);
  const r = await c.query<{ id: string }>(
    `INSERT INTO inquiries (code, category, name, email, hotel_id, body, created_at)
     VALUES ($1, $2, $3, $4, (SELECT id FROM hotels WHERE code = $5), $6, COALESCE($7::timestamptz, now()))
     ON CONFLICT (code) DO NOTHING RETURNING id`,
    [q.code, q.category, q.name, q.email.toLowerCase(), q.hotel, q.body, opt.createdAt === undefined ? null : new Date(opt.createdAt).toISOString()],
  );
  return r.rows[0] ? 'sent' : 'exists';
}

// 開始の便（B0）の確かめ：決まった受付番号のうち DB にあるもの・施設からの連絡（施設・送り主・件名）があるか
export async function inquiryCodesPresent(c: Q, codes: string[]): Promise<string[]> {
  if (codes.length === 0) return [];
  return (await c.query<{ code: string }>('SELECT code FROM inquiries WHERE code = ANY($1::text[])', [codes])).rows.map((r) => r.code);
}
export async function messageExists(c: Q, m: { hotel: string; sender: string; subject: string }): Promise<boolean> {
  return !!(await c.query(
    'SELECT 1 FROM hotel_messages m JOIN hotels h ON h.id = m.hotel_id WHERE h.code = $1 AND m.sender = $2 AND m.subject = $3 LIMIT 1',
    [m.hotel, m.sender, m.subject],
  )).rows[0];
}

// 送っている途中で止まった送り手の1件が、DB に入っているか（本文と時刻で見る。名前・メールは P2 の取り違えで変わりうるので見ない）
export async function inquiryExists(c: Q, body: string, since: number, until: number): Promise<boolean> {
  return !!(await c.query('SELECT 1 FROM inquiries WHERE body = $1 AND created_at >= $2::timestamptz AND created_at < $3::timestamptz LIMIT 1',
    [body, new Date(since).toISOString(), new Date(until).toISOString()])).rows[0];
}
// 送っている途中で止まった昼の口コミが、DB に入っているか（文面と時刻で見る）
export async function reviewExists(c: Q, t: ReviewText, since: number): Promise<boolean> {
  return !!(await c.query('SELECT 1 FROM reviews WHERE title = $1 AND good = $2 AND created_at >= $3::timestamptz LIMIT 1', [t.title, t.good, new Date(since).toISOString()])).rows[0];
}

const errText = (e: unknown) => sanitize((e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ')).slice(0, 200);

// 予定を1件ずつ書く。接続は client() で受け取り、閉じない（main.ts が閉じる）。接続できなければ全部を失敗として返す
export async function execute(
  plans: Plan[],
  opt: { reviews: Record<string, ReviewText[]>; scenarios: ScenarioText[]; saleHotel: string; client: () => Promise<Q> },
): Promise<ExecResult> {
  const out: ExecResult = { done: [], failed: [], skipped: [] };
  let c: Q;
  try {
    c = await opt.client();
  } catch (e) {
    return { done: [], failed: plans.map((plan) => ({ plan, message: `DB につながらない: ${errText(e)}` })), skipped: [] };
  }
  for (const plan of plans) {
    try {
      if (plan.kind === 'review') {
        const t = opt.reviews[plan.symptom]?.[plan.template];
        if (!t) throw new Error(`文面が無い: ${plan.symptom}#${plan.template}`);
        const id = await insertReview(c, plan.symptom, t, opt.saleHotel);
        if (id === null) out.skipped!.push({ plan, message: `口コミを付けられる需要の予約が無い（直近${REVIEW_WINDOW_MIN}分）` });
        else out.done.push(plan);
      } else {
        const s = opt.scenarios.find((x) => x.id === plan.scenario);
        if (!s) throw new Error(`筋書きが無い: ${plan.scenario}`);
        if ((await insertMessage(c, s)) === 'sent') out.done.push(plan);
        else out.skipped!.push({ plan, message: '送り済み（同じ連絡が DB にある）' });
      }
    } catch (e) {
      out.failed.push({ plan, message: errText(e) });
    }
  }
  return out;
}
