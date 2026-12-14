// タイムセール（催し）：期間の表示用の文字と、いまの状態（開始前・開催中・終了）と、対象の部屋
import type { Pool } from './db.ts';

export type SaleState = 'before' | 'during' | 'after';

export interface SaleItem {
  code: string; title: string; hotelCode: string; hotelName: string; roomTypeId: number; roomTypeCode: string; roomTypeName: string;
  stayDate: string; price: number; quota: number; remaining: number;
}

export interface SaleView {
  code: string;
  title: string;
  startsAt: Date;
  endsAt: Date;
  // 画面に出す期間（日本時間。終了は「この分まで」）
  period: { start: string; end: string };
  state: SaleState;
  items: SaleItem[];
}

export function saleState(startsAt: Date, endsAt: Date, now = Date.now()): SaleState {
  if (now < startsAt.getTime()) return 'before';
  if (now < endsAt.getTime()) return 'during';
  return 'after';
}

// いちばん新しい催し（無ければ null）
export async function currentSale(pool: Pool): Promise<SaleView | null> {
  const { rows } = await pool.query<{ id: number; code: string; title: string; starts_at: Date; ends_at: Date; start_text: string; end_text: string }>(
    `SELECT id, code, title, starts_at, ends_at,
            to_char(starts_at, 'YYYY-MM-DD HH24:MI') AS start_text,
            to_char(ends_at - interval '1 minute', 'YYYY-MM-DD HH24:MI') AS end_text
       FROM time_sales ORDER BY starts_at DESC, id DESC LIMIT 1`,
  );
  const s = rows[0];
  if (!s) return null;
  const items = await pool.query<SaleItem>(
    `SELECT c.code, c.title, h.code AS "hotelCode", h.name AS "hotelName", rt.id AS "roomTypeId", rt.code AS "roomTypeCode",
            rt.name AS "roomTypeName", c.stay_date AS "stayDate", c.price, c.quota, GREATEST(c.quota - c.sold, 0) AS remaining
       FROM campaigns c JOIN room_types rt ON rt.id = c.room_type_id JOIN hotels h ON h.id = rt.hotel_id
      WHERE c.sale_id = $1 ORDER BY c.stay_date, c.code`,
    [s.id],
  );
  return {
    code: s.code,
    title: s.title,
    startsAt: s.starts_at,
    endsAt: s.ends_at,
    period: { start: s.start_text, end: s.end_text },
    state: saleState(s.starts_at, s.ends_at),
    items: items.rows,
  };
}
