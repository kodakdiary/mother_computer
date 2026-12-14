// 予約の中核。不変条件（docs/design.md）をここと DB 制約の両方で守る。
import { createHash, randomInt } from 'node:crypto';
import type { Client, Pool } from './db.ts';
import { withTx } from './db.ts';
import { AppError, badRequest, conflict, notFound } from './errors.ts';

const MAX_NIGHTS = 14;
export const MAX_INT4 = 2_147_483_647;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^[0-9+\-() ]{8,20}$/;
// 紛らわしい文字（0/O, 1/I）を除いた32文字。10桁で約10^15通り＝推測できない
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function newReservationCode(): string {
  let s = '';
  for (let i = 0; i < 10; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return s;
}

export function parseDate(name: string, v: unknown): string {
  if (typeof v !== 'string' || !DATE_RE.test(v)) throw badRequest('invalid_date', `${name} は YYYY-MM-DD で指定してください`);
  const d = new Date(`${v}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== v) {
    throw badRequest('invalid_date', `${name} が正しい日付ではありません`);
  }
  return v;
}

// 日本時間の今日（YYYY-MM-DD）
export function todayJst(now = new Date()): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(now);
}

// 予約・検索は今日（日本時間）以降のチェックインだけ
function requireNotPast(checkIn: string): void {
  if (checkIn < todayJst()) throw badRequest('past_date', '過去の日付は指定できません');
}

export function parseId(name: string, v: unknown): number {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_INT4) throw badRequest('invalid_id', `${name} が正しくありません`);
  return n;
}

export function nightsBetween(checkIn: string, checkOut: string): number {
  return Math.round((Date.parse(`${checkOut}T00:00:00Z`) - Date.parse(`${checkIn}T00:00:00Z`)) / 86_400_000);
}

export function validateStay(checkInRaw: unknown, checkOutRaw: unknown): { checkIn: string; checkOut: string; nights: number } {
  const checkIn = parseDate('checkIn', checkInRaw);
  const checkOut = parseDate('checkOut', checkOutRaw);
  const nights = nightsBetween(checkIn, checkOut);
  if (nights < 1) throw badRequest('invalid_stay', 'チェックアウトはチェックインより後の日付にしてください');
  if (nights > MAX_NIGHTS) throw badRequest('invalid_stay', `宿泊は${MAX_NIGHTS}泊までです`);
  return { checkIn, checkOut, nights };
}

function parseGuests(v: unknown): number {
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > 10) throw badRequest('invalid_guests', '人数は1〜10で指定してください');
  return n;
}

// ---------- 空室検索 ----------
export interface AvailabilityRow {
  roomTypeId: number;
  code: string;
  name: string;
  capacity: number;
  available: number;
  totalPrice: number;
}

export async function searchAvailability(
  pool: Pool,
  q: { hotel: unknown; checkIn: unknown; checkOut: unknown; guests: unknown },
): Promise<{ hotel: { code: string; name: string }; nights: number; rooms: AvailabilityRow[] }> {
  if (typeof q.hotel !== 'string' || q.hotel.length > 40) throw badRequest('invalid_hotel', 'hotel を指定してください');
  const { checkIn, checkOut, nights } = validateStay(q.checkIn, q.checkOut);
  requireNotPast(checkIn);
  const guests = parseGuests(q.guests ?? 1);
  const h = await pool.query<{ id: number; code: string; name: string }>('SELECT id, code, name FROM hotels WHERE code = $1', [q.hotel]);
  if (h.rowCount === 0) throw notFound('ホテルが見つかりません');
  const hotel = h.rows[0]!;
  // 全泊ぶんの在庫行がそろっている部屋タイプだけを出す（販売していない日を含む検索は空室なし）
  const { rows } = await pool.query<AvailabilityRow>(
    `SELECT rt.id AS "roomTypeId", rt.code, rt.name, rt.capacity,
            MIN(i.total - i.booked)::int AS available, SUM(i.price)::int AS "totalPrice"
       FROM room_types rt
       JOIN inventory i ON i.room_type_id = rt.id AND i.stay_date >= $2 AND i.stay_date < $3
      WHERE rt.hotel_id = $1 AND rt.capacity >= $4
      GROUP BY rt.id
     HAVING COUNT(*) = $5
      ORDER BY rt.base_price`,
    [hotel.id, checkIn, checkOut, guests, nights],
  );
  return { hotel: { code: hotel.code, name: hotel.name }, nights, rooms: rows.map((r) => ({ ...r, available: Math.max(0, r.available) })) };
}

// ---------- 予約 ----------
export interface CreateInput {
  roomTypeId: unknown;
  checkIn: unknown;
  checkOut: unknown;
  guests: unknown;
  name: unknown;
  email: unknown;
  phone: unknown;
  campaignCode?: unknown;
}

export interface ReservationView {
  code: string;
  hotelCode: string;
  hotelName: string;
  roomTypeName: string;
  checkIn: string;
  checkOut: string;
  nights: number;
  guests: number;
  guestName: string;
  email: string;
  phone: string;
  totalAmount: number;
  status: string;
  campaignCode: string | null;
  createdAt: string;
}

const VIEW_SQL = `
  SELECT r.code, h.code AS "hotelCode", h.name AS "hotelName", rt.name AS "roomTypeName",
         r.check_in AS "checkIn", r.check_out AS "checkOut", r.nights, r.guests,
         r.guest_name AS "guestName", r.email, r.phone, r.total_amount AS "totalAmount",
         r.status, c.code AS "campaignCode", r.created_at AS "createdAt"
    FROM reservations r
    JOIN hotels h ON h.id = r.hotel_id
    JOIN room_types rt ON rt.id = r.room_type_id
    LEFT JOIN campaigns c ON c.id = r.campaign_id`;

export function text(name: string, v: unknown, max: number): string {
  if (typeof v !== 'string' || v.trim() === '' || v.length > max) throw badRequest('invalid_input', `${name} を正しく入力してください`);
  return v.trim();
}

export async function createReservation(pool: Pool, input: CreateInput, idempotencyKey: string | undefined): Promise<{ created: boolean; reservation: ReservationView }> {
  const roomTypeId = parseId('部屋タイプ', input.roomTypeId);
  const { checkIn, checkOut, nights } = validateStay(input.checkIn, input.checkOut);
  requireNotPast(checkIn);
  const guests = parseGuests(input.guests);
  const name = text('氏名', input.name, 100);
  const email = text('メールアドレス', input.email, 200).toLowerCase();
  if (!EMAIL_RE.test(email)) throw badRequest('invalid_email', 'メールアドレスの形式が正しくありません');
  const phone = text('電話番号', input.phone, 20);
  if (!PHONE_RE.test(phone)) throw badRequest('invalid_phone', '電話番号の形式が正しくありません');
  const campaignCode = input.campaignCode == null || input.campaignCode === '' ? null : text('キャンペーン', input.campaignCode, 40);
  if (idempotencyKey !== undefined && (idempotencyKey.length < 8 || idempotencyKey.length > 100)) {
    throw badRequest('invalid_idempotency_key', 'Idempotency-Key は8〜100文字にしてください');
  }

  // 同じ申し込みの再送（通信が切れて再送信した等）は、最初の予約をそのまま返す。
  // 中身が違う申し込みに同じキーが使われたら拒否する（他人の予約を返さない）
  const requestHash = createHash('sha256')
    .update(JSON.stringify([roomTypeId, checkIn, checkOut, guests, name, email, phone, campaignCode]))
    .digest('hex');
  if (idempotencyKey) {
    const prev = await findByIdempotencyKey(pool, idempotencyKey, requestHash);
    if (prev) return { created: false, reservation: prev };
  }

  try {
    const code = await withTx(pool, async (c) => {
      const rt = await c.query<{ hotel_id: number; capacity: number }>('SELECT hotel_id, capacity FROM room_types WHERE id = $1', [roomTypeId]);
      if (rt.rowCount === 0) throw notFound('部屋タイプが見つかりません');
      const { hotel_id: hotelId, capacity } = rt.rows[0]!;
      if (guests > capacity) throw badRequest('over_capacity', `この部屋は${capacity}名までです`);

      let campaignId: number | null = null;
      let campaignPrice: number | null = null;
      if (campaignCode) {
        const camp = await reserveCampaignSlot(c, campaignCode, roomTypeId, checkIn, nights);
        campaignId = camp.id;
        campaignPrice = camp.price;
      }

      // 在庫が残っている日だけ1つ減らす。全泊ぶん減らせなければ満室（ROLLBACK で全部戻る）
      const inv = await c.query<{ price: number }>(
        `UPDATE inventory SET booked = booked + 1
          WHERE room_type_id = $1 AND stay_date >= $2 AND stay_date < $3 AND booked < total
          RETURNING price`,
        [roomTypeId, checkIn, checkOut],
      );
      if (inv.rowCount !== nights) throw conflict('sold_out', '申し訳ありません。満室になりました');
      const total = campaignPrice ?? inv.rows.reduce((s, r) => s + r.price, 0);

      const code = newReservationCode();
      const ins = await c.query<{ id: number }>(
        `INSERT INTO reservations (code, hotel_id, room_type_id, campaign_id, check_in, check_out, nights, guests,
                                   guest_name, email, phone, total_amount, status, idempotency_key, idempotency_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'confirmed',$13,$14) RETURNING id`,
        [code, hotelId, roomTypeId, campaignId, checkIn, checkOut, nights, guests, name, email, phone, total, idempotencyKey ?? null, idempotencyKey ? requestHash : null],
      );
      const reservationId = ins.rows[0]!.id;
      await c.query(`INSERT INTO payments (reservation_id, kind, amount) VALUES ($1, 'charge', $2)`, [reservationId, total]);
      await c.query(`INSERT INTO outbox (type, payload) VALUES ('reservation.confirmed', $1)`, [
        { reservationId, hotelId, amount: total },
      ]);
      return code;
    });
    const view = await findByCode(pool, code);
    return { created: true, reservation: view! };
  } catch (err) {
    // 同じ Idempotency-Key が同時に2本届いた場合、後から来た方は先の予約を返す
    if ((err as { code?: string; constraint?: string }).constraint === 'reservations_idempotency_key_key' && idempotencyKey) {
      const prev = await findByIdempotencyKey(pool, idempotencyKey, requestHash);
      if (prev) return { created: false, reservation: prev };
    }
    throw err;
  }
}

async function reserveCampaignSlot(c: Client, code: string, roomTypeId: number, checkIn: string, nights: number): Promise<{ id: number; price: number }> {
  const found = await c.query<{ id: number; room_type_id: number; stay_date: string }>(
    'SELECT id, room_type_id, stay_date FROM campaigns WHERE code = $1',
    [code],
  );
  if (found.rowCount === 0) throw notFound('タイムセールが見つかりません');
  const camp = found.rows[0]!;
  if (camp.room_type_id !== roomTypeId || camp.stay_date !== checkIn || nights !== 1) {
    throw badRequest('campaign_mismatch', 'このタイムセールの対象（部屋・日付・1泊）と一致しません');
  }
  // 上限に達していなければ1つ確保。DB 制約 campaign_not_oversold でも守られる
  const upd = await c.query<{ id: number; price: number }>(
    `UPDATE campaigns SET sold = sold + 1
      WHERE id = $1 AND sold < quota
      RETURNING id, price`,
    [camp.id],
  );
  if (upd.rowCount === 0) throw conflict('campaign_sold_out', 'タイムセールは完売しました');
  return upd.rows[0]!;
}

export async function findByCode(pool: Pool | Client, code: string): Promise<ReservationView | null> {
  const { rows } = await pool.query<ReservationView>(`${VIEW_SQL} WHERE r.code = $1`, [code]);
  return rows[0] ?? null;
}

async function findByIdempotencyKey(pool: Pool, key: string, requestHash: string): Promise<ReservationView | null> {
  const { rows } = await pool.query<ReservationView & { idempotencyHash: string | null }>(
    `${VIEW_SQL.replace('SELECT r.code,', 'SELECT r.idempotency_hash AS "idempotencyHash", r.code,')} WHERE r.idempotency_key = $1`,
    [key],
  );
  const row = rows[0];
  if (!row) return null;
  if (row.idempotencyHash !== requestHash) {
    throw new AppError(422, 'idempotency_key_reused', 'この申し込みキーは別の内容ですでに使われています。画面を読み込み直してください');
  }
  const { idempotencyHash: _omit, ...view } = row;
  return view;
}

// ---------- 照会（本人確認：予約番号＋メールの両方が一致したときだけ） ----------
export async function lookupReservation(pool: Pool, codeRaw: unknown, emailRaw: unknown): Promise<ReservationView> {
  const code = text('予約番号', codeRaw, 20).toUpperCase();
  const email = text('メールアドレス', emailRaw, 200).toLowerCase();
  const { rows } = await pool.query<ReservationView>(`${VIEW_SQL} WHERE r.code = $1 AND r.email = $2`, [code, email]);
  // どちらが違っていても同じ応答にする（予約番号が存在するかを推測させない）
  if (!rows[0]) throw notFound('予約番号またはメールアドレスが一致しません');
  return rows[0];
}

// ---------- キャンセル ----------
// email あり＝お客様（チェックイン日の前日まで）、email なし＝ホテルスタッフ（チェックイン日当日まで）
export async function cancelReservation(pool: Pool, code: string, email: string | null): Promise<ReservationView> {
  const done = await withTx(pool, async (c) => {
    const params: unknown[] = [code];
    let where = 'code = $1';
    if (email !== null) {
      params.push(email);
      where += ' AND email = $2';
    }
    const { rows } = await c.query<{ id: number; hotel_id: number; room_type_id: number; campaign_id: number | null; check_in: string; check_out: string; status: string; total_amount: number; today: string }>(
      `SELECT id, hotel_id, room_type_id, campaign_id, check_in, check_out, status, total_amount,
              (now() AT TIME ZONE 'Asia/Tokyo')::date AS today
         FROM reservations WHERE ${where} FOR UPDATE`,
      params,
    );
    const r = rows[0];
    if (!r) throw notFound('予約番号またはメールアドレスが一致しません');
    if (r.status === 'cancelled') throw conflict('already_cancelled', 'この予約はすでにキャンセルされています');
    if (r.status === 'checked_in') throw conflict('already_checked_in', 'チェックイン済みの予約はキャンセルできません');
    // 泊まった後のキャンセル（さかのぼって売上が減る）を防ぐ
    if (email !== null && r.today >= r.check_in) throw conflict('cancel_deadline_passed', 'チェックイン日の前日を過ぎたため、オンラインではキャンセルできません。ホテルへご連絡ください');
    if (email === null && r.today > r.check_in) throw conflict('cancel_deadline_passed', 'チェックイン日を過ぎた予約は取り消せません');

    await c.query(`UPDATE reservations SET status = 'cancelled', cancelled_at = now() WHERE id = $1`, [r.id]);
    // 在庫を戻す（タイムセール枠も戻す＝再販売できる）
    await c.query(
      `UPDATE inventory SET booked = booked - 1 WHERE room_type_id = $1 AND stay_date >= $2 AND stay_date < $3`,
      [r.room_type_id, r.check_in, r.check_out],
    );
    if (r.campaign_id !== null) await c.query('UPDATE campaigns SET sold = sold - 1 WHERE id = $1', [r.campaign_id]);
    await c.query(`INSERT INTO payments (reservation_id, kind, amount) VALUES ($1, 'refund', $2)`, [r.id, r.total_amount]);
    await c.query(`INSERT INTO outbox (type, payload) VALUES ('reservation.cancelled', $1)`, [
      { reservationId: r.id, hotelId: r.hotel_id, amount: r.total_amount },
    ]);
    return code;
  });
  return (await findByCode(pool, done))!;
}

export async function checkInReservation(pool: Pool, code: string): Promise<ReservationView> {
  // チェックインは宿泊期間中（チェックイン日〜チェックアウト前日、日本時間）だけ
  const upd = await pool.query(
    `UPDATE reservations SET status = 'checked_in'
      WHERE code = $1 AND status = 'confirmed'
        AND (now() AT TIME ZONE 'Asia/Tokyo')::date >= check_in AND (now() AT TIME ZONE 'Asia/Tokyo')::date < check_out`,
    [code],
  );
  if (upd.rowCount === 0) {
    const r = await findByCode(pool, code);
    if (!r) throw notFound('予約が見つかりません');
    if (r.status !== 'confirmed') throw conflict('invalid_status', `この予約は ${r.status} のためチェックインできません`);
    throw conflict('not_check_in_day', `チェックインは ${r.checkIn} 〜 ${r.checkOut} の前日までです`);
  }
  return (await findByCode(pool, code))!;
}

export { AppError };
