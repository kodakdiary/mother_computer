// 管理 API の「触ってよいホテルか」を1か所で確かめる関門（12/4 予約プラットフォーム化・A 案）。
// 本部（hq）は全ホテル。ホテル事業者（partner）は自分の事業者（operators.code）が持つホテルだけ。
// 事業者は operators.code（初期化で番号が振り直される連番の id ではなく、変わらないコード）で識別する。
// 他社のものは「無い」と同じ 404 を返す（存在するかどうかを他社に教えない）。
// 事業者別の機能が off（既定）のときは、ログインは本部だけなので、どの確かめも素通り＝今と同じ動き。
import type { Pool } from './db.ts';
import { notFound } from './errors.ts';

export type Principal = { role: 'hq' } | { role: 'partner'; operator: string };
export const HQ: Principal = { role: 'hq' };

const idOf = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,9}$/.test(v) ? Number(v) : Number.NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
};

export class Scope {
  private cache: Promise<Set<number>> | null = null;
  private readonly pool: Pool;
  readonly principal: Principal;
  constructor(pool: Pool, principal: Principal) {
    this.pool = pool;
    this.principal = principal;
  }

  get isHq(): boolean {
    return this.principal.role === 'hq';
  }

  /** 触ってよいホテルの id。本部は null（全部） */
  async hotelIds(): Promise<number[] | null> {
    if (this.principal.role === 'hq') return null;
    return [...(await this.set())];
  }

  private set(): Promise<Set<number>> {
    const p = this.principal;
    if (p.role !== 'partner') throw new Error('unreachable');
    this.cache ??= this.pool
      .query<{ id: number }>('SELECT h.id FROM hotels h JOIN operators o ON o.id = h.operator_id WHERE o.code = $1', [p.operator])
      .then((r) => new Set(r.rows.map((x) => x.id)));
    return this.cache;
  }

  private async must(hotelId: number | null | undefined): Promise<void> {
    if (this.isHq) return;
    if (hotelId == null || !(await this.set()).has(hotelId)) throw notFound();
  }

  private async lookup(sql: string, v: unknown): Promise<void> {
    if (this.isHq) return; // 本部は今までどおり（入力の検査はそれぞれの処理が行う）
    if (v === undefined || v === null || v === '') throw notFound();
    const r = await this.pool.query<{ hotel_id: number | null }>(sql, [v]);
    await this.must(r.rows[0]?.hotel_id);
  }

  /** ホテルコード（予約一覧・ダッシュボード・口コミ一覧の hotel） */
  hotelCode(code: unknown): Promise<void> {
    return this.lookup('SELECT id AS hotel_id FROM hotels WHERE code = $1', typeof code === 'string' ? code : '');
  }
  /** 部屋タイプ（在庫の取得・変更・まとめて変更・セール作成の roomTypeId） */
  roomType(id: unknown): Promise<void> {
    return this.lookup('SELECT hotel_id FROM room_types WHERE id = $1', idOf(id));
  }
  /** 予約コード（チェックイン・取消） */
  reservation(code: unknown): Promise<void> {
    return this.lookup('SELECT hotel_id FROM reservations WHERE code = $1', typeof code === 'string' ? code : '');
  }
  /** 口コミ ID（返信・非表示・再表示） */
  review(id: unknown): Promise<void> {
    return this.lookup('SELECT hotel_id FROM reviews WHERE id = $1', idOf(id));
  }
  /** お問い合わせ ID（対応状況の変更） */
  inquiry(id: unknown): Promise<void> {
    return this.lookup('SELECT hotel_id FROM inquiries WHERE id = $1', idOf(id));
  }
}
