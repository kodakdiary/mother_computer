// 届け物の記録（S3 の <環境>/delivery.json）の置き方。運営専用。docs/watch.md 11.
// 書くのは見張りの回（5分ごと）・開始の便の種（WATCH_MODE=seed-b0）・初期化の後の消去（WATCH_MODE=reset-clear）の3つで、同時に動くことがある。
// 丸ごと置き直すと、後から置いた方が先の方の変更を消す（取り合い）。そこで：
//  - 置くのは「自分が変えた分」（DeliveryPatch）だけ。読んだときの ETag を付けた条件付きの書き込み（If-Match。まだ無ければ If-None-Match: *）
//  - 412（ほかが先に置いた）なら読み直し、自分の変えた分だけを載せ直して置き直す（5回まで）
import { parseDelivery, type DeliveryRecord, type ItemRec } from './deliver.ts';

// S3 の1つのもの（ETag 付きで読む・条件付きで置く）。ok:false は 412（条件が合わない＝ほかが先に置いた）
export interface CasObject {
  get(): Promise<{ body: string | null; etag: string | null }>;
  put(body: string, cond: { ifMatch: string } | { ifNoneMatch: '*' }): Promise<{ ok: true; etag: string | null } | { ok: false }>;
}

export interface DeliveryPatch {
  clearItems?: boolean;                    // 先に items を全部消す（初期化で DB を消した後）
  items: Record<string, ItemRec | null>;   // 置く（null＝消す）
  nights: Record<string, string[]>;        // 足す（今ある症状との和）
  noticed: string[];                       // 足す
  unnotice?: string[];                     // 消す（初期化の後に、もう一度知らせられるように）
}
export const emptyPatch = (): DeliveryPatch => ({ items: {}, nights: {}, noticed: [] });
export const patchIsEmpty = (p: DeliveryPatch) =>
  !p.clearItems && !Object.keys(p.items).length && !Object.keys(p.nights).length && !p.noticed.length && !(p.unnotice ?? []).length;

export function applyPatch(base: DeliveryRecord, p: DeliveryPatch): DeliveryRecord {
  const r = structuredClone(base);
  if (p.clearItems) r.items = {};
  for (const [id, v] of Object.entries(p.items)) {
    if (v === null) delete r.items[id];
    else r.items[id] = structuredClone(v);
  }
  for (const [d, s] of Object.entries(p.nights)) r.nights[d] = [...new Set([...(r.nights[d] ?? []), ...s])].sort();
  const un = new Set(p.unnotice ?? []);
  r.noticed = [...new Set([...r.noticed.filter((k) => !un.has(k)), ...p.noticed])];
  return r;
}

export class DeliveryStore {
  private obj: CasObject;
  private base: DeliveryRecord | null = null;
  private etag: string | null = null;
  constructor(obj: CasObject) { this.obj = obj; }

  // 読む（壊れていれば broken。呼ぶ側は届けない）
  async load(): Promise<{ rec: DeliveryRecord; broken: boolean }> {
    const g = await this.obj.get();
    const p = parseDelivery(g.body);
    this.base = p.broken ? null : structuredClone(p.rec);
    this.etag = g.etag;
    return p;
  }

  // 自分の変えた分を置く。置けた後の記録（ほかの変更も入ったもの）を返す
  async save(p: DeliveryPatch): Promise<DeliveryRecord> {
    if (!this.base && (await this.load()).broken) throw new Error('delivery.json が壊れている（人が直してから）');
    if (patchIsEmpty(p)) return structuredClone(this.base!); // 変えた分が無い：置かない
    for (let i = 0; i < 5; i++) {
      const next = applyPatch(this.base!, p);
      const r = await this.obj.put(JSON.stringify(next), this.etag ? { ifMatch: this.etag } : { ifNoneMatch: '*' });
      if (r.ok) { this.base = next; this.etag = r.etag; return structuredClone(next); }
      if ((await this.load()).broken) throw new Error('delivery.json が壊れている（読み直したとき）');
    }
    throw new Error('delivery.json をほかと取り合って5回置けなかった');
  }
}
