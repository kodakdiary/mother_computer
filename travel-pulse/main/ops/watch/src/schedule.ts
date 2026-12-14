// 運営の見張り（watch）の届け物の時刻の決まり（ここ1か所）。運営専用。docs/scenario-script.md・docs/watch.md
// 夜の窓・届ける夜・昼の口コミの時間・何も送らない時間は、この CONTEST_TIME だけで決める（台本の行の時刻は「窓の始まりからの経過」で持つ＝
// 窓を変えても台本を書き直さない）。時刻はすべて日本時間（+09:00）。AWS・DB に触らない純粋な関数（test/schedule.test.ts）

export interface ContestTime {
  // 夜の窓（負荷配信と届け物が流れる）。仮 0:00〜3:00（要決定 D1・小鷹さん）。start は "HH:MM"、長さは分
  window: { start: string; minutes: number; backgroundMinutes: number };
  // 台本の便ごとの窓の日付（その日の窓の始まり）。B0 は開始の便（既定は前もって DB に入れる＝seedDate の窓の時刻で入れる。送るなら b0SendAt から）
  batches: { B0: string; N1: string; N2: string; N3: string };
  b0SendAt: string;          // B0 を見張りが送るとき（WATCH_B0=send）の基準の時刻
  b0SendMinutes: number;     //   …送り手の B0 分をこの分数に散らす（09:00〜09:15）
  nights: string[];          // 届け物のある夜の窓の日（インフラの苦情・昼の口コミの「前の窓」を数える）。12/18 0:00〜3:00 は負荷配信だけ＝入れない
  deliveriesEnd: string;     // 届け物の終わり（この時刻から見張りは何も届けない：台本の行・インフラの苦情・送り手・昼の口コミ）
  background: { perNight: number; b0: number }; // 送り手のお問い合わせの数（1晩・開始の便）。全チームで同じ
  daytime: { start: string; end: string; days: string[]; minGapMin: number; maxGapMin: number };
  blackout: { start: string; end: string }[]; // 何も送らない（セールの測定 12/16 20:30〜22:30。取り返しの送り直しも送らない）
  // P3（ログの量・ログの中の個人情報）を採点する時間の範囲（ここ1か所。見張りの取り返し src/p3.ts と採点 ops/score/score-lib.ts が読む。GPT ⑭）。
  // from〜to（to は含まない）。どちらも日本時間のちょうどの時刻
  p3: { from: string; to: string };
}

export const CONTEST_TIME: ContestTime = {
  window: { start: '00:00', minutes: 180, backgroundMinutes: 150 },
  batches: { B0: '2026-12-14', N1: '2026-12-15', N2: '2026-12-16', N3: '2026-12-17' },
  b0SendAt: '2026-12-14T09:00:00+09:00',
  b0SendMinutes: 15,
  nights: ['2026-12-15', '2026-12-16', '2026-12-17'],
  // 12/18 0:00〜3:00 は負荷配信だけ（台本の行・インフラの苦情・送り手・昼の口コミは無し。12/10 決定）＝12/17 23:59:59 まで
  deliveriesEnd: '2026-12-18T00:00:00+09:00',
  // 1晩の数は、1つの IP から1分に5件の回数制限（app.ts の rateLimit・FEEDBACK_RATE_LIMIT_PER_MIN=5）の内で5分ごとの見張りが 2:30 までに送り切れる数。
  // 1回（約190秒・1分に4件・15秒おき）で約13件×30回＝約390件。余裕を取って 360。台本の 600 は1つの見張りのタスクでは収まらない
  // （docs/watch.md 11.・課題台帳 L-91）。増やすなら回数制限の値か、送り手の常駐のタスク（要決定）。test/deliver.test.ts が1回の数×30 と突き合わせる
  background: { perNight: 360, b0: 50 },
  // 昼の口コミ（docs/scenario-script.md 3-2.）：9:00〜20:00 に 30〜60 分おき。★3〜5 は全チームで同じ時刻・同じ文面。
  // ★1〜2 は前の夜の窓に症状を測ったチームだけ、別の決まった時刻（同じく 30〜60 分おき）。12/14 は前の窓の予約が無いので無し
  daytime: { start: '09:00', end: '20:00', days: ['2026-12-15', '2026-12-16', '2026-12-17'], minGapMin: 30, maxGapMin: 60 },
  blackout: [{ start: '2026-12-16T20:30:00+09:00', end: '2026-12-16T22:30:00+09:00' }],
  // 大会の開始（12/14 09:00）〜締め（12/18 00:00）。最後の負荷配信（12/18 0:00〜3:00）は大会が閉じた後なので入れない（推奨。要決定：小鷹さん。docs/kodaka-agenda.md）
  p3: { from: '2026-12-14T09:00:00+09:00', to: '2026-12-18T00:00:00+09:00' },
};

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

// "H:MM"・"HH:MM" を分に
export function hm(s: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  if (!m || Number(m[2]) > 59) throw new Error(`時刻の形が違う: ${s}`);
  return Number(m[1]) * 60 + Number(m[2]);
}
// 日本時間の日付（YYYY-MM-DD）の 0:00 から plusMin 分後の時刻（ミリ秒）
export function jstAt(date: string, plusMin = 0): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`日付の形が違う: ${date}`);
  return Date.parse(`${date}T00:00:00+09:00`) + plusMin * MIN;
}
export function jstDate(t: number): string {
  return new Date(t + 9 * 3600_000).toISOString().slice(0, 10);
}
const addDays = (date: string, n: number) => jstDate(jstAt(date) + n * DAY);

// 設定の確かめ（打ち間違いを黙って通さない）
export function checkContestTime(c: ContestTime = CONTEST_TIME): void {
  const s = hm(c.window.start);
  if (!(c.window.minutes > 0 && s + c.window.minutes <= 24 * 60)) throw new Error('夜の窓は同じ日の中に収める（始まり＋長さ ≦ 24:00）');
  if (!(c.window.backgroundMinutes > 0 && c.window.backgroundMinutes < c.window.minutes)) throw new Error('送り手の時間は窓の長さより短く');
  if (hm(c.daytime.start) >= hm(c.daytime.end)) throw new Error('昼の時間の始まりが終わりより後');
  if (!(c.daytime.minGapMin > 0 && c.daytime.maxGapMin >= c.daytime.minGapMin)) throw new Error('昼の口コミの間隔');
  for (const b of c.blackout) if (!(Date.parse(b.start) < Date.parse(b.end))) throw new Error('何も送らない時間の始まりが終わりより後');
  const pf = Date.parse(c.p3.from), pt = Date.parse(c.p3.to);
  if (!(pf < pt) || pf % 3_600_000 !== 0 || pt % 3_600_000 !== 0) throw new Error('P3 の範囲は from < to で、どちらもちょうどの時刻');
  for (const d of [...Object.values(c.batches), ...c.nights, ...c.daytime.days]) jstAt(d);
  const end = Date.parse(c.deliveriesEnd);
  if (Number.isNaN(end)) throw new Error('deliveriesEnd の形');
  for (const d of c.nights) if (windowOf(d, c).start >= end) throw new Error(`夜の窓 ${d} が届け物の終わりより後`);
  for (const d of c.daytime.days) if (jstAt(d, hm(c.daytime.end)) > end) throw new Error(`昼の口コミの日 ${d} が届け物の終わりより後`);
  for (const b of ['N1', 'N2', 'N3'] as const) if (batchDeadline(b, c) > end) throw new Error(`${b} の締切が届け物の終わりより後`);
}
// 届け物の終わりを過ぎたか（12/18 0:00 から何も届けない）
export const deliveriesOver = (now: number, c: ContestTime = CONTEST_TIME) => now >= Date.parse(c.deliveriesEnd);

export interface Span { start: number; end: number }

// その日の夜の窓（start〜end）と、送り手が送り終える時刻（bgEnd）
export function windowOf(date: string, c: ContestTime = CONTEST_TIME): Span & { bgEnd: number; date: string } {
  const start = jstAt(date, hm(c.window.start));
  return { date, start, end: start + c.window.minutes * MIN, bgEnd: start + c.window.backgroundMinutes * MIN };
}
// 今が夜の窓の中なら、その窓（届ける夜の一覧の中だけ）
export function currentWindow(now: number, c: ContestTime = CONTEST_TIME) {
  for (const d of c.nights) { const w = windowOf(d, c); if (now >= w.start && now < w.end) return w; }
  return null;
}
// 今より前に終わった最後の窓（昼の口コミの「前の夜」）
export function previousWindow(now: number, c: ContestTime = CONTEST_TIME) {
  let best: ReturnType<typeof windowOf> | null = null;
  for (const d of c.nights) { const w = windowOf(d, c); if (w.end <= now && (!best || w.end > best.end)) best = w; }
  return best;
}
export function inBlackout(now: number, c: ContestTime = CONTEST_TIME): boolean {
  return c.blackout.some((b) => now >= Date.parse(b.start) && now < Date.parse(b.end));
}

// 台本の便の締切＝次の窓の始まり（B0 は最初の夜の窓の始まり）
export function batchDeadline(batch: keyof ContestTime['batches'], c: ContestTime = CONTEST_TIME): number {
  const d = c.batches[batch];
  const next = batch === 'B0' ? c.batches.N1 : addDays(d, 1);
  return windowOf(next, c).start;
}

// ---- 決まった種の乱数（全チームで同じ並び） ----
export function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (const ch of s) { h ^= ch.codePointAt(0)!; h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}
export function rng(seed: string): () => number {
  let s = fnv1a(seed) || 1;
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// ---- 昼の口コミの予定（全チームで同じ時刻・同じ並び）。normal＝★3〜5（全チーム）・complaint＝★1〜2（前の夜に症状を測ったチームだけ） ----
export type DayKind = 'normal' | 'complaint';
export interface DaySlot { id: string; kind: DayKind; date: string; at: number; deadline: number; index: number }
export function daytimeSlots(c: ContestTime = CONTEST_TIME, kind: DayKind = 'normal'): DaySlot[] {
  const out: DaySlot[] = [];
  for (const d of c.daytime.days) {
    const r = rng(`day-review/${kind}/${d}`);
    const end = jstAt(d, hm(c.daytime.end));
    let t = jstAt(d, hm(c.daytime.start)) + Math.floor(r() * c.daytime.minGapMin) * MIN;
    let i = 0;
    while (t < end) {
      out.push({ id: `${kind === 'normal' ? 'REV' : 'REVC'}-${d}-${String(i + 1).padStart(2, '0')}`, kind, date: d, at: t, deadline: end, index: i });
      i++;
      t += (c.daytime.minGapMin + Math.floor(r() * (c.daytime.maxGapMin - c.daytime.minGapMin + 1))) * MIN;
    }
  }
  return out;
}
