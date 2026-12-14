// 口コミ（サーバーの DB が正）。ホテルのページの総合点・項目別の点数・点数の分布は、表示中の口コミの集計から出す
export const CATEGORIES = ['清潔さ', '立地', 'スタッフ', '設備', '快適さ', 'コスパ'] as const;
export type Category = (typeof CATEGORIES)[number];

// /api/hotels/:code/reviews の stats（合計と分布。平均はここで計算する）
export interface PostedStats {
  count: number; scoreSum: number; cleanliness: number; location: number; staff: number; facilities: number; comfort: number; value: number;
  dist: number[]; // 9〜10・8・7・6・5以下 の件数
}
export interface PostedReview {
  id: number; score: number; travelerType: string; title: string; good: string; bad: string | null;
  nickname: string; reply: string | null; repliedAt: string | null; createdAt: string; roomTypeName: string; stayedMonth: string;
}
const CAT_KEY: Record<Category, keyof Omit<PostedStats, 'count' | 'scoreSum' | 'dist'>> = {
  清潔さ: 'cleanliness', 立地: 'location', スタッフ: 'staff', 設備: 'facilities', 快適さ: 'comfort', コスパ: 'value',
};
export const TRAVELER_JA: Record<string, string> = { solo: '一人旅', couple: 'カップル', family: '家族', friends: '友人', business: '出張' };
const DIST_LABELS = ['すばらしい（9〜10）', 'とても良い（8）', '良い（7）', 'ふつう（6）', '残念（5以下）'];

// 合計 ÷ 件数を小数1桁に（先に10倍してから割る＝サーバーの ROUND と同じ丸め。7.35 が 7.3 にならない）
const avg1 = (sum: number, n: number) => Math.round((sum * 10) / n) / 10;

/** 総合点（口コミが無ければ null）・件数・項目別の平均・点数の分布の割合 */
export function summarize(s: PostedStats | null) {
  const count = s?.count ?? 0;
  const cats = {} as Record<Category, number | null>;
  for (const k of CATEGORIES) cats[k] = s && count ? avg1(s[CAT_KEY[k]], count) : null;
  const dist = DIST_LABELS.map((label, i) => ({ label, ratio: s && count ? (s.dist?.[i] ?? 0) / count : 0 }));
  return { rating: s && count ? avg1(s.scoreSum, count) : null, count, cats, dist };
}
