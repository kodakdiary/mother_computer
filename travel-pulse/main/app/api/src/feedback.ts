// 段階2：口コミ（宿泊者の投稿・管理側の返信と非表示）とお問い合わせ（受付・受信箱）。
// 予約の流れ・既存の表には触らない。入力は必ずここで検証し、DB の CHECK 制約でも二重に守る
import type { Pool } from './db.ts';
import { AppError, badRequest, conflict, notFound } from './errors.ts';
import { EMAIL_RE, newReservationCode, parseId, text } from './reservations.ts';

export const TRAVELER_TYPES = ['solo', 'couple', 'family', 'friends', 'business'] as const;
export const CATEGORIES = ['cleanliness', 'location', 'staff', 'facilities', 'comfort', 'value'] as const;
export const INQUIRY_CATEGORIES = ['reservation', 'cancel', 'facility', 'payment', 'other'] as const;
const LIST_MAX = 50;

function score(name: string, v: unknown): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 10) throw badRequest('invalid_score', `${name} は1〜10の整数で指定してください`);
  return n;
}
export function oneOf<T extends string>(name: string, v: unknown, list: readonly T[]): T {
  if (typeof v !== 'string' || !(list as readonly string[]).includes(v)) throw badRequest('invalid_input', `${name} が正しくありません`);
  return v as T;
}
export function optionalText(name: string, v: unknown, max: number): string | null {
  if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) return null;
  return text(name, v, max);
}
export function pageArgs(q: { limit?: unknown; offset?: unknown }) {
  const limit = q.limit === undefined ? 20 : Number(q.limit);
  const offset = q.offset === undefined ? 0 : Number(q.offset);
  if (!Number.isInteger(limit) || limit < 1 || limit > LIST_MAX) throw badRequest('invalid_limit', `limit は1〜${LIST_MAX}です`);
  if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) throw badRequest('invalid_offset', 'offset が正しくありません');
  return { limit, offset };
}

// ---------- 口コミ：投稿 ----------
// 本人確認は照会と同じ（予約番号＋メールの両方が一致）。書けるのはチェックイン済みの予約だけ（藤原さん決定 11/28）
export interface ReviewInput {
  code?: unknown; email?: unknown; score?: unknown; scores?: Record<string, unknown>;
  travelerType?: unknown; title?: unknown; good?: unknown; bad?: unknown; nickname?: unknown;
}
export async function postReview(pool: Pool, b: ReviewInput) {
  const code = text('予約番号', b.code, 20).toUpperCase();
  const email = text('メールアドレス', b.email, 200).toLowerCase();
  const overall = score('総合評価', b.score);
  const s = b.scores ?? {};
  const cats = CATEGORIES.map((k) => score(k, s[k]));
  const travelerType = oneOf('旅行の種類', b.travelerType, TRAVELER_TYPES);
  const title = text('タイトル', b.title, 60);
  const good = text('良かった点', b.good, 1000);
  const bad = optionalText('気になった点', b.bad, 1000);
  // 表示名：入れなければ「宿泊したお客様」。氏名は画面に出さない
  const nickname = optionalText('表示名', b.nickname, 20) ?? '宿泊したお客様';

  const { rows } = await pool.query<{ id: number; hotel_id: number; status: string }>(
    'SELECT id, hotel_id, status FROM reservations WHERE code = $1 AND email = $2', [code, email]);
  // どちらが違っていても同じ応答（予約番号の存在を推測させない）
  const r = rows[0];
  if (!r) throw notFound('予約番号またはメールアドレスが一致しません');
  if (r.status !== 'checked_in') throw conflict('not_stayed', '口コミは、チェックインした後に投稿できます');
  try {
    const ins = await pool.query<{ id: number; createdAt: string; hotelCode: string }>(
      `INSERT INTO reviews (hotel_id, reservation_id, score, cleanliness, location, staff, facilities, comfort, value,
                            traveler_type, title, good, bad, display_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       RETURNING id, created_at AS "createdAt", (SELECT code FROM hotels WHERE id = $1) AS "hotelCode"`,
      [r.hotel_id, r.id, overall, ...cats, travelerType, title, good, bad, nickname],
    );
    return ins.rows[0]!;
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw conflict('already_reviewed', 'この予約の口コミは投稿済みです');
    throw err;
  }
}

// ---------- 口コミ：お客様向けの一覧と集計（非表示は除く。メール・予約番号は返さない） ----------
const PUBLIC_COLS = `rv.id, rv.score, rv.traveler_type AS "travelerType", rv.title, rv.good, rv.bad,
  rv.display_name AS "nickname", rv.reply, rv.replied_at AS "repliedAt", rv.created_at AS "createdAt",
  rt.name AS "roomTypeName", to_char(r.check_in, 'YYYY-MM') AS "stayedMonth"`;

export async function listReviews(pool: Pool, hotelCodeRaw: unknown, q: { type?: unknown; limit?: unknown; offset?: unknown }) {
  const hotelCode = text('hotel', hotelCodeRaw, 40);
  const type = q.type === undefined || q.type === '' ? null : oneOf('type', q.type, TRAVELER_TYPES);
  const { limit, offset } = pageArgs(q);
  const h = (await pool.query<{ id: number }>('SELECT id FROM hotels WHERE code = $1', [hotelCode])).rows[0];
  if (!h) throw notFound('ホテルが見つかりません');
  const [list, stats] = await Promise.all([
    pool.query(
      `SELECT ${PUBLIC_COLS}
         FROM reviews rv JOIN reservations r ON r.id = rv.reservation_id JOIN room_types rt ON rt.id = r.room_type_id
        WHERE rv.hotel_id = $1 AND NOT rv.hidden AND ($2::text IS NULL OR rv.traveler_type = $2)
        ORDER BY rv.created_at DESC, rv.id DESC LIMIT $3 OFFSET $4`,
      [h.id, type, limit, offset],
    ),
    pool.query(
      `SELECT COUNT(*)::int AS count, COALESCE(SUM(score), 0)::int AS "scoreSum",
              COALESCE(SUM(cleanliness), 0)::int AS cleanliness, COALESCE(SUM(location), 0)::int AS location,
              COALESCE(SUM(staff), 0)::int AS staff, COALESCE(SUM(facilities), 0)::int AS facilities,
              COALESCE(SUM(comfort), 0)::int AS comfort, COALESCE(SUM(value), 0)::int AS value,
              ARRAY[COUNT(*) FILTER (WHERE score >= 9), COUNT(*) FILTER (WHERE score = 8), COUNT(*) FILTER (WHERE score = 7),
                    COUNT(*) FILTER (WHERE score = 6), COUNT(*) FILTER (WHERE score <= 5)]::int[] AS dist
         FROM reviews WHERE hotel_id = $1 AND NOT hidden`,
      [h.id],
    ),
  ]);
  // 集計は合計と点の分布（9〜10・8・7・6・5以下の件数）で返す（平均は画面が計算する）
  return { reviews: list.rows, stats: stats.rows[0] };
}

// ---------- 口コミ：管理（一覧・返信・非表示） ----------
// 1施設の口コミを新しい順にすべて返す
export async function adminListReviews(pool: Pool, q: { hotel?: unknown; hidden?: unknown }) {
  const hotelCode = text('hotel', q.hotel, 40);
  const hidden = q.hidden === undefined || q.hidden === '' ? null : q.hidden === 'true' ? true : q.hidden === 'false' ? false
    : (() => { throw badRequest('invalid_hidden', 'hidden は true か false です'); })();
  const { rows } = await pool.query(
    `SELECT ${PUBLIC_COLS}, rv.hidden, r.code AS "reservationCode", r.guest_name AS "guestName",
            rv.cleanliness, rv.location, rv.staff, rv.facilities, rv.comfort, rv.value
       FROM reviews rv JOIN reservations r ON r.id = rv.reservation_id JOIN room_types rt ON rt.id = r.room_type_id
       JOIN hotels h ON h.id = rv.hotel_id
      WHERE h.code = $1 AND ($2::boolean IS NULL OR rv.hidden = $2)
      ORDER BY rv.created_at DESC, rv.id DESC`,
    [hotelCode, hidden],
  );
  return rows;
}

export async function replyReview(pool: Pool, idRaw: unknown, b: { reply?: unknown }) {
  const id = parseId('id', idRaw);
  // 空にすると返信を取り消す
  const reply = optionalText('返信', b.reply, 1000);
  const { rows } = await pool.query(
    `UPDATE reviews SET reply = $2, replied_at = CASE WHEN $2::text IS NULL THEN NULL ELSE now() END
      WHERE id = $1 RETURNING id, reply, replied_at AS "repliedAt"`, [id, reply]);
  if (!rows[0]) throw notFound('口コミが見つかりません');
  return rows[0];
}

export async function setReviewHidden(pool: Pool, idRaw: unknown, hidden: boolean) {
  const id = parseId('id', idRaw);
  const { rows } = await pool.query(
    `UPDATE reviews SET hidden = $2, hidden_at = CASE WHEN $2 THEN now() ELSE NULL END
      WHERE id = $1 RETURNING id, hidden`, [id, hidden]);
  if (!rows[0]) throw notFound('口コミが見つかりません');
  return rows[0];
}

// ---------- お問い合わせ ----------
// 送り主（お名前・メール）。入力を確かめた値を、受付の登録まで持つ
const sender = { name: '', email: '' };

export async function postInquiry(pool: Pool, b: { category?: unknown; name?: unknown; email?: unknown; reservationCode?: unknown; hotel?: unknown; body?: unknown; clientRequestId?: unknown }) {
  const category = oneOf('お問い合わせの種類', b.category, INQUIRY_CATEGORIES);
  sender.name = text('お名前', b.name, 100);
  sender.email = text('メールアドレス', b.email, 200).toLowerCase();
  if (!EMAIL_RE.test(sender.email)) throw badRequest('invalid_email', 'メールアドレスを正しく入力してください');
  const reservationCode = optionalText('予約番号', b.reservationCode, 20)?.toUpperCase() ?? null;
  const hotelCode = optionalText('ホテル', b.hotel, 40);
  const body = text('お問い合わせ内容', b.body, 2000);
  let hotelId: number | null = null;
  if (hotelCode) {
    hotelId = (await pool.query<{ id: number }>('SELECT id FROM hotels WHERE code = $1', [hotelCode])).rows[0]?.id ?? null;
    if (hotelId === null) throw badRequest('invalid_hotel', 'ホテルが正しくありません');
  }
  // 受付番号は予約番号と同じ文字で10桁（Q- を付けて予約番号と見分ける）。使われていない番号を選んでから登録する
  for (let i = 0; i < 5; i++) {
    const code = `Q-${newReservationCode()}`;
    if ((await pool.query('SELECT 1 FROM inquiries WHERE code = $1', [code])).rowCount) continue;
    try {
      const { rows } = await pool.query<{ code: string; createdAt: string }>(
        `INSERT INTO inquiries (code, category, name, email, reservation_code, hotel_id, body)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING code, created_at AS "createdAt"`,
        [code, category, sender.name, sender.email, reservationCode, hotelId, body],
      );
      return rows[0]!;
    } catch (err) {
      if ((err as { code?: string; constraint?: string }).code === '23505') continue; // 同時に同じ番号を選んだ（まず起きない）ときは作り直す
      throw err;
    }
  }
  throw new AppError(500, 'code_exhausted', 'しばらくしてからお試しください');
}

// hotelIds：見てよいホテルの id（null＝全部＝本部）。事業者はホテル宛てでない問い合わせ（hotel_id が空）も見えない
export async function listInquiries(pool: Pool, q: { status?: unknown; limit?: unknown; offset?: unknown }, hotelIds: number[] | null = null) {
  const status = q.status === undefined || q.status === '' ? null : oneOf('status', q.status, ['open', 'closed'] as const);
  const { limit, offset } = pageArgs(q);
  const [list, counts] = await Promise.all([
    pool.query(
      `SELECT i.id, i.code, i.category, i.name, i.email, i.reservation_code AS "reservationCode", h.code AS "hotelCode",
              h.name AS "hotelName", i.body, i.status, i.note, i.closed_at AS "closedAt", i.created_at AS "createdAt"
         FROM inquiries i LEFT JOIN hotels h ON h.id = i.hotel_id
        WHERE ($1::text IS NULL OR i.status = $1) AND ($4::int[] IS NULL OR i.hotel_id = ANY($4::int[]))
        ORDER BY i.created_at DESC LIMIT $2 OFFSET $3`,
      [status, limit, offset, hotelIds],
    ),
    pool.query(`SELECT COUNT(*) FILTER (WHERE status = 'open')::int AS open, COUNT(*) FILTER (WHERE status = 'closed')::int AS closed
                  FROM inquiries WHERE $1::int[] IS NULL OR hotel_id = ANY($1::int[])`, [hotelIds]),
  ]);
  return { inquiries: list.rows, counts: counts.rows[0] };
}

export async function updateInquiry(pool: Pool, idRaw: unknown, b: { status?: unknown; note?: unknown }) {
  const id = parseId('id', idRaw);
  const status = oneOf('status', b.status, ['open', 'closed'] as const);
  // note が送られてきたら上書き（空欄なら消す）。キー自体が無いときだけ元のメモを残す
  const hasNote = b.note !== undefined;
  const note = hasNote ? optionalText('対応メモ', b.note, 1000) : null;
  const { rows } = await pool.query(
    `UPDATE inquiries SET status = $2, note = CASE WHEN $4 THEN $3 ELSE note END,
            closed_at = CASE WHEN $2 = 'closed' THEN COALESCE(closed_at, now()) ELSE NULL END
      WHERE id = $1 RETURNING id, status, note, closed_at AS "closedAt"`, [id, status, note, hasNote]);
  if (!rows[0]) throw notFound('お問い合わせが見つかりません');
  return rows[0];
}
