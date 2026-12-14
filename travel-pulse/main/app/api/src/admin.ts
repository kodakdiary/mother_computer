// 裏側（ホテルの人）の機能：予約一覧・在庫と料金・タイムセール・経営ダッシュボード
import type { Pool } from './db.ts';
import { withTx } from './db.ts';
import { AppError, badRequest, conflict, notFound } from './errors.ts';
import { parseDate, parseId, validateStay, type ReservationView } from './reservations.ts';

// 存在しない日付（2/30 等）も 400 にする
const date = parseDate;
// 時差の書いていない時刻はサーバーの時計（UTC）で解釈されて9時間ずれるため、時差付きを必須にする
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

function hotelCode(v: unknown): string {
  if (typeof v !== 'string' || v === '' || v.length > 40) throw badRequest('invalid_hotel', 'hotel を指定してください');
  return v;
}

/** 予約一覧（1施設ずつ）。status=active は確定とチェックイン済み（取消を除く） */
export async function listReservations(
  pool: Pool,
  q: { hotel: unknown; date?: unknown; status?: unknown; limit?: unknown },
): Promise<ReservationView[]> {
  const params: unknown[] = [hotelCode(q.hotel)];
  const where = ['h.code = $1'];
  if (q.date !== undefined) {
    params.push(date('date', q.date));
    where.push(`r.check_in <= $${params.length} AND r.check_out > $${params.length}`);
  }
  if (q.status === 'active') {
    where.push(`r.status = 'confirmed' OR r.status = 'checked_in'`);
  } else if (q.status !== undefined) {
    if (!['confirmed', 'checked_in', 'cancelled'].includes(String(q.status))) throw badRequest('invalid_status', 'status が不正です');
    params.push(q.status);
    where.push(`r.status = $${params.length}`);
  }
  const limit = Math.min(Math.max(Number(q.limit ?? 100) || 100, 1), 500);
  params.push(limit);
  const { rows } = await pool.query<ReservationView>(
    `SELECT r.code, h.code AS "hotelCode", h.name AS "hotelName", rt.name AS "roomTypeName",
            r.check_in AS "checkIn", r.check_out AS "checkOut", r.nights, r.guests,
            r.guest_name AS "guestName", r.email, r.phone, r.total_amount AS "totalAmount",
            r.status, c.code AS "campaignCode", r.created_at AS "createdAt"
       FROM reservations r
       JOIN hotels h ON h.id = r.hotel_id
       JOIN room_types rt ON rt.id = r.room_type_id
       LEFT JOIN campaigns c ON c.id = r.campaign_id
      WHERE ${where.join(' AND ')}
      ORDER BY r.created_at DESC
      LIMIT $${params.length}`,
    params,
  );
  return rows;
}

export async function getInventory(pool: Pool, q: { roomTypeId: unknown; from: unknown; to: unknown }) {
  const roomTypeId = parseId('roomTypeId', q.roomTypeId);
  const { checkIn: from, checkOut: to } = validateStay(q.from, q.to);
  const { rows } = await pool.query(
    `SELECT stay_date AS date, total, booked, price FROM inventory
      WHERE room_type_id = $1 AND stay_date >= $2 AND stay_date < $3 ORDER BY stay_date`,
    [roomTypeId, from, to],
  );
  return rows;
}

// 室数・料金の読み取り。数値か数字だけの文字列のみ受け付ける（Number("")・Number(false) が 0 になり
// 「販売0室」に化けるのを防ぐ。一括変更では最長92日に効くため）。未指定（undefined/null）は「変えない」
function intField(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && /^\d+$/.test(v)) return Number(v);
  return Number.NaN; // 後の整数チェックで 400 になる
}

export async function updateInventory(pool: Pool, body: { roomTypeId: unknown; date: unknown; total?: unknown; price?: unknown }) {
  const roomTypeId = parseId('roomTypeId', body.roomTypeId);
  const d = date('date', body.date);
  const total = intField(body.total);
  const price = intField(body.price);
  if (total !== null && (!Number.isInteger(total) || total < 0 || total > 1000)) throw badRequest('invalid_total', 'total は0〜1000の整数です');
  if (price !== null && (!Number.isInteger(price) || price < 0 || price > 10_000_000)) throw badRequest('invalid_price', 'price は0〜1000万の整数です');
  if (total === null && price === null) throw badRequest('nothing_to_update', 'total か price を指定してください');
  try {
    const { rows } = await pool.query(
      `UPDATE inventory SET total = COALESCE($3, total), price = COALESCE($4, price)
        WHERE room_type_id = $1 AND stay_date = $2
        RETURNING stay_date AS date, total, booked, price`,
      [roomTypeId, d, total, price],
    );
    if (!rows[0]) throw notFound('その日の在庫がありません');
    return rows[0];
  } catch (err) {
    // 予約済みより少ない室数にはできない（DB 制約 inventory_not_overbooked）
    if ((err as { constraint?: string }).constraint === 'inventory_not_overbooked') {
      throw conflict('below_booked', '予約済みの室数より少なくはできません');
    }
    throw err;
  }
}

// 一括変更：期間（最長92日）と曜日（0=日〜6=土）を選び、販売室数・料金をまとめて変える。
// 予約済みより少なくなる日が1日でもあれば、何も変えずに止めて、その日付を返す（一部だけ変わった状態を作らない）
const BULK_MAX_DAYS = 92;
export async function bulkUpdateInventory(
  pool: Pool,
  body: { roomTypeId: unknown; from: unknown; to: unknown; weekdays?: unknown; total?: unknown; price?: unknown },
) {
  const roomTypeId = parseId('roomTypeId', body.roomTypeId);
  const from = date('from', body.from);
  const to = date('to', body.to); // to の日は含まない（在庫 API と同じ）
  const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
  if (days < 1 || days > BULK_MAX_DAYS) throw badRequest('invalid_range', `期間は1〜${BULK_MAX_DAYS}日です`);
  const weekdays = body.weekdays === undefined ? [0, 1, 2, 3, 4, 5, 6] : body.weekdays;
  if (!Array.isArray(weekdays) || weekdays.length === 0 || weekdays.length > 7 || weekdays.some((w) => !Number.isInteger(w) || w < 0 || w > 6)) {
    throw badRequest('invalid_weekdays', '曜日は 0（日）〜6（土）で1つ以上指定してください');
  }
  const total = intField(body.total);
  const price = intField(body.price);
  if (total !== null && (!Number.isInteger(total) || total < 0 || total > 1000)) throw badRequest('invalid_total', 'total は0〜1000の整数です');
  if (price !== null && (!Number.isInteger(price) || price < 1 || price > 10_000_000)) throw badRequest('invalid_price', 'price は1〜1000万の整数です');
  if (total === null && price === null) throw badRequest('nothing_to_update', 'total か price を指定してください');

  return withTx(pool, async (c) => {
    // 対象の行を先に押さえる（同時の予約と競合しても数字が崩れないように）
    const target = await c.query<{ date: string; booked: number }>(
      `SELECT stay_date AS date, booked FROM inventory
        WHERE room_type_id = $1 AND stay_date > $2 AND stay_date <= $3 AND EXTRACT(DOW FROM stay_date)::int = ANY($4::int[])
        ORDER BY stay_date FOR UPDATE`,
      [roomTypeId, from, to, weekdays],
    );
    if (!target.rowCount) throw notFound('対象の日がありません（販売期間・曜日を確かめてください）');
    if (total !== null) {
      const below = target.rows.filter((r) => r.booked > total).map((r) => r.date);
      if (below.length) {
        throw new AppError(409, 'below_booked', `予約済みの室数より少なくなる日があります（${below.slice(0, 5).join('、')}${below.length > 5 ? ` ほか${below.length - 5}日` : ''}）。何も変更していません`);
      }
    }
    const upd = await c.query(
      `UPDATE inventory SET total = COALESCE($5, total), price = COALESCE($6, price)
        WHERE room_type_id = $1 AND stay_date > $2 AND stay_date <= $3 AND EXTRACT(DOW FROM stay_date)::int = ANY($4::int[])`,
      [roomTypeId, from, to, weekdays, total, price],
    );
    return { updated: upd.rowCount ?? 0 };
  });
}

export async function createCampaign(
  pool: Pool,
  body: { code: unknown; title: unknown; roomTypeId: unknown; stayDate: unknown; price: unknown; quota: unknown; startsAt: unknown; endsAt: unknown },
) {
  if (typeof body.code !== 'string' || !/^[A-Z0-9-]{3,40}$/.test(body.code)) throw badRequest('invalid_code', 'code は英大文字・数字・ハイフン3〜40文字です');
  if (typeof body.title !== 'string' || body.title.trim() === '' || body.title.length > 100) throw badRequest('invalid_title', 'title を入力してください');
  const roomTypeId = parseId('roomTypeId', body.roomTypeId);
  const price = Number(body.price);
  const quota = Number(body.quota);
  if (!Number.isInteger(price) || price < 0 || price > 10_000_000) throw badRequest('invalid_price', 'price は0〜1000万の整数です');
  if (!Number.isInteger(quota) || quota < 1 || quota > 1000) throw badRequest('invalid_quota', 'quota は1〜1000です');
  const stayDate = date('stayDate', body.stayDate);
  if (typeof body.startsAt !== 'string' || typeof body.endsAt !== 'string' || !ISO_WITH_OFFSET.test(body.startsAt) || !ISO_WITH_OFFSET.test(body.endsAt)) {
    throw badRequest('invalid_period', 'startsAt / endsAt は時差付き（例 2026-12-15T10:00:00+09:00）で指定してください');
  }
  const startsAt = new Date(body.startsAt);
  const endsAt = new Date(body.endsAt);
  if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime()) || startsAt >= endsAt) {
    throw badRequest('invalid_period', 'startsAt < endsAt の日時を指定してください');
  }
  try {
    const { rows } = await pool.query(
      `INSERT INTO campaigns (code, title, room_type_id, stay_date, price, quota, starts_at, ends_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING code, title, room_type_id AS "roomTypeId", stay_date AS "stayDate", price, quota, sold, starts_at AS "startsAt", ends_at AS "endsAt"`,
      [body.code, body.title.trim(), roomTypeId, stayDate, price, quota, startsAt, endsAt],
    );
    return rows[0];
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw conflict('duplicate_code', 'その code はすでにあります');
    if ((err as { code?: string }).code === '23503') throw notFound('部屋タイプが見つかりません');
    throw err;
  }
}

// 経営ダッシュボード。売上は worker が集計した daily_sales（数秒遅れる）、稼働率は在庫から直接
// from/to＝売上を見る期間（予約日）。stayFrom/stayTo＝稼働率・単価を見る期間（宿泊日、省略時は from/to）
// hotelIds：処理状況（pipeline）を数えるホテル。null＝全体（本部）。事業者には自社のホテルのイベントだけを見せる（他社の取引の量を漏らさない）
type DashQuery = { from: unknown; to: unknown; stayFrom?: unknown; stayTo?: unknown };

/** 1施設のダッシュボード（hotel で選んだ施設） */
export async function dashboard(pool: Pool, q: DashQuery & { hotel: unknown }, hotelIds: number[] | null = null) {
  const code = hotelCode(q.hotel);
  const range = ranges(q);
  const h = await pool.query<{ id: number; name: string }>('SELECT id, name FROM hotels WHERE code = $1', [code]);
  if (!h.rows[0]) throw notFound('ホテルが見つかりません');
  return { hotel: { code, name: h.rows[0].name }, ...(await summarize(pool, [h.rows[0].id], range, hotelIds)) };
}

function ranges(q: DashQuery) {
  const from = date('from', q.from);
  const to = date('to', q.to);
  if (to <= from) throw badRequest('invalid_range', 'to は from より後にしてください');
  const stayFrom = q.stayFrom === undefined ? from : date('stayFrom', q.stayFrom);
  const stayTo = q.stayTo === undefined ? to : date('stayTo', q.stayTo);
  if (stayTo <= stayFrom) throw badRequest('invalid_range', 'stayTo は stayFrom より後にしてください');
  return { from, to, stayFrom, stayTo };
}

// 指定した施設の数字
async function summarize(pool: Pool, ids: number[], range: ReturnType<typeof ranges>, hotelIds: number[] | null) {
  const { from, to, stayFrom, stayTo } = range;
  const [sales, occ, adr, cancel, camps, pipe] = await Promise.all([
    pool.query<{ date: string; gross: number; refunds: number; net: number; bookings: number; cancels: number }>(
      `SELECT sales_date AS date, SUM(gross) AS gross, SUM(refunds) AS refunds, SUM(gross - refunds) AS net,
              SUM(bookings)::int AS bookings, SUM(cancels)::int AS cancels
         FROM daily_sales WHERE hotel_id = ANY($1::int[]) AND sales_date >= $2 AND sales_date < $3
        GROUP BY sales_date ORDER BY sales_date`,
      [ids, from, to],
    ),
    pool.query<{ sold: number; available: number }>(
      `SELECT COALESCE(SUM(i.booked),0) AS sold, COALESCE(SUM(i.total),0) AS available
         FROM inventory i JOIN room_types rt ON rt.id = i.room_type_id
        WHERE rt.hotel_id = ANY($1::int[]) AND i.stay_date >= $2 AND i.stay_date < $3
        GROUP BY i.room_type_id`,
      [ids, stayFrom, stayTo],
    ),
    // 平均単価：期間内に「泊まる夜」だけを数える（期間をまたぐ予約は按分）。稼働率と同じ土台
    pool.query<{ revenue: number; room_nights: number }>(
      `SELECT COALESCE(SUM(total_amount::numeric * n / nights), 0) AS revenue, COALESCE(SUM(n), 0) AS room_nights
         FROM (SELECT total_amount, nights,
                      GREATEST(0, LEAST(check_out, $3::date) - GREATEST(check_in, $2::date)) AS n
                 FROM reservations
                WHERE hotel_id = ANY($1::int[]) AND status <> 'cancelled' AND check_in < $3 AND check_out > $2) x`,
      [ids, stayFrom, stayTo],
    ),
    pool.query<{ total: number; cancelled: number }>(
      `SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE status = 'cancelled') AS cancelled
         FROM reservations
        WHERE ($1::int[] IS NULL OR hotel_id = ANY($1::int[])) AND (created_at AT TIME ZONE 'Asia/Tokyo')::date >= $2
          AND (created_at AT TIME ZONE 'Asia/Tokyo')::date < $3`,
      [hotelIds, from, to],
    ),
    pool.query(
      `SELECT c.code, c.title, c.quota, c.sold, c.starts_at AS "startsAt", c.ends_at AS "endsAt", h.name AS "hotelName"
         FROM campaigns c JOIN room_types rt ON rt.id = c.room_type_id JOIN hotels h ON h.id = rt.hotel_id
        WHERE rt.hotel_id = ANY($1::int[]) AND c.ends_at >= ($2::date)::timestamp AT TIME ZONE 'Asia/Tokyo'
          AND c.starts_at < ($3::date)::timestamp AT TIME ZONE 'Asia/Tokyo' ORDER BY c.starts_at, c.code`,
      [ids, from, to],
    ),
    // 集計の遅れ（売上の数字が古いまま表示される「静かな失敗」を見える化する）
    pool.query<{ pending: number; oldest_pending_sec: number | null; last_processed_at: string | null }>(
      `SELECT COUNT(*) AS pending,
              EXTRACT(EPOCH FROM now() - MIN(o.created_at))::int AS oldest_pending_sec,
              (SELECT MAX(p.processed_at) FROM processed_events p JOIN outbox o2 ON o2.id = p.outbox_id
                WHERE $1::int[] IS NULL OR (o2.payload->>'hotelId')::int = ANY($1::int[])) AS last_processed_at
         FROM outbox o
        WHERE NOT EXISTS (SELECT 1 FROM processed_events p WHERE p.outbox_id = o.id)
          AND ($1::int[] IS NULL OR (o.payload->>'hotelId')::int = ANY($1::int[]))`,
      [hotelIds],
    ),
  ]);

  const rates = occ.rows.filter((r) => r.available > 0).map((r) => r.sold / r.available);
  const occupancy = rates.length > 0 ? rates.reduce((s, x) => s + x, 0) / rates.length : 0;
  const { revenue, room_nights: roomNights } = adr.rows[0]!;
  const averageDailyRate = roomNights > 0 ? Math.round(revenue / roomNights) : 0;
  const { total, cancelled } = cancel.rows[0]!;
  const round = (x: number) => Math.round(x * 1000) / 1000;
  return {
    range: { from, to, stayFrom, stayTo },
    kpi: {
      netSales: sales.rows.reduce((s, r) => s + r.net, 0),
      bookings: sales.rows.reduce((s, r) => s + r.bookings, 0),
      occupancy: round(occupancy),
      averageDailyRate,
      revPar: Math.round(averageDailyRate * occupancy),
      cancelRate: total > 0 ? round(cancelled / total) : 0,
    },
    dailySales: sales.rows,
    campaigns: camps.rows,
    pipeline: {
      pendingEvents: pipe.rows[0]!.pending,
      oldestPendingSeconds: pipe.rows[0]!.oldest_pending_sec,
      lastProcessedAt: pipe.rows[0]!.last_processed_at,
      // 30秒以上集計されていないイベントがあれば「遅延」
      delayed: (pipe.rows[0]!.oldest_pending_sec ?? 0) > 30,
    },
  };
}
