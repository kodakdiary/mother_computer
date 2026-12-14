// 掲載施設から本部への連絡（12/10）。施設（事業者）は自社の施設として送り、自社の施設の連絡だけ見られる。
// 本部は全施設の連絡を受信箱で読み、対応メモを残して対応済みにする。メールは送らない（お問い合わせと同じ運用）
import type { Pool } from './db.ts';
import { notFound } from './errors.ts';
import { oneOf, optionalText, pageArgs } from './feedback.ts';
import { parseId, text } from './reservations.ts';

const COLS = `m.id, h.code AS "hotelCode", h.name AS "hotelName", m.sender, m.subject, m.body, m.status, m.note,
  m.closed_at AS "closedAt", m.created_at AS "createdAt"`;

// 送る。触ってよい施設かは呼ぶ側（authz.ts の Scope）が先に確かめる
export async function postMessage(pool: Pool, b: { hotel?: unknown; sender?: unknown; subject?: unknown; body?: unknown }) {
  const hotelCode = text('施設', b.hotel, 40);
  const sender = text('送る人', b.sender, 60);
  const subject = text('件名', b.subject, 100);
  const body = text('内容', b.body, 2000);
  const { rows } = await pool.query(
    `WITH ins AS (
       INSERT INTO hotel_messages (hotel_id, sender, subject, body)
       SELECT id, $2, $3, $4 FROM hotels WHERE code = $1
       RETURNING *)
     SELECT ${COLS} FROM ins m JOIN hotels h ON h.id = m.hotel_id`,
    [hotelCode, sender, subject, body],
  );
  if (!rows[0]) throw notFound('施設が見つかりません');
  return rows[0];
}

// hotelIds：見てよい施設の id（null＝全部＝本部）
export async function listMessages(pool: Pool, q: { status?: unknown; limit?: unknown; offset?: unknown }, hotelIds: number[] | null = null) {
  const status = q.status === undefined || q.status === '' ? null : oneOf('status', q.status, ['open', 'closed'] as const);
  const { limit, offset } = pageArgs(q);
  const [list, counts] = await Promise.all([
    pool.query(
      `SELECT ${COLS} FROM hotel_messages m JOIN hotels h ON h.id = m.hotel_id
        WHERE ($1::text IS NULL OR m.status = $1) AND ($4::int[] IS NULL OR m.hotel_id = ANY($4::int[]))
        ORDER BY m.created_at DESC, m.id DESC LIMIT $2 OFFSET $3`,
      [status, limit, offset, hotelIds],
    ),
    pool.query(`SELECT COUNT(*) FILTER (WHERE status = 'open')::int AS open, COUNT(*) FILTER (WHERE status = 'closed')::int AS closed
                  FROM hotel_messages WHERE $1::int[] IS NULL OR hotel_id = ANY($1::int[])`, [hotelIds]),
  ]);
  return { messages: list.rows, counts: counts.rows[0] };
}

// 本部だけ（呼ぶ側が確かめる）。note が送られてきたら上書き（空欄なら消す）
export async function updateMessage(pool: Pool, idRaw: unknown, b: { status?: unknown; note?: unknown }) {
  const id = parseId('id', idRaw);
  const status = oneOf('status', b.status, ['open', 'closed'] as const);
  const hasNote = b.note !== undefined;
  const note = hasNote ? optionalText('対応メモ', b.note, 1000) : null;
  const { rows } = await pool.query(
    `UPDATE hotel_messages SET status = $2, note = CASE WHEN $4 THEN $3 ELSE note END,
            closed_at = CASE WHEN $2 = 'closed' THEN COALESCE(closed_at, now()) ELSE NULL END
      WHERE id = $1 RETURNING id, status, note, closed_at AS "closedAt"`, [id, status, note, hasNote]);
  if (!rows[0]) throw notFound('連絡が見つかりません');
  return rows[0];
}
