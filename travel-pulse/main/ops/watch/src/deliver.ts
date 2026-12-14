// 運営の見張り（watch）の届け物（P4 の台本・P2 の送り手・インフラの苦情・昼の口コミ）。運営専用。docs/scenario-script.md・docs/watch.md 11.
// 決まり：
//  - 届けたかは台本の1行 × チームごとに S3 の <環境>/delivery.json（未送信 pending／送っている途中 inflight／送達済み sent／初期化で入れた seeded／期限切れ expired／付けられない skipped）。
//    チームの DB を見て「もうあるか」を決めない（初期化の後にまとめて届き直さない）。DB を見るのは「書いた後・記録の前に止まった」1件の確かめだけ
//  - 二重に届けない：台本の行は DB に書くこと自体が一度きり（お問い合わせは決まった受付番号＝一意・施設からの連絡は施設・送り主・件名〔インフラはその窓の中〕が同じなら書かない）。
//    送り手（公開の API）と昼の口コミは、送る前に「送っている途中」を記録に置き（置けなければ送らない）、次の回に DB で確かめてから送り直す
//  - 締切まで送り直す（失敗の取り返しは昼も。ただし 12/16 20:30〜22:30 は何も送らない）。締切を過ぎたら期限切れ＝運営に通知（1回）
//  - コードの不具合の苦情は決めた時刻に1回（直っているかは見ない）。インフラの苦情は夜の窓の中で症状を測った回だけ、症状ごとに1晩1回
//  - 送り手は1つの IP から1分に perMin 件まで（アプリの回数制限は1分に5件・分の境で数え直す。分の境の前後2秒は送らない）。429 は失敗にしない（次の分へ）
//  - 記録は src/store.ts で置く（自分の変えた分だけを S3 の条件付きの書き込みで。見張りの回・種・初期化の後の消去が取り合っても消し合わない）
//  - 12/18 0:00（CONTEST_TIME.deliveriesEnd）からは何も届けない（12/18 0:00〜3:00 は負荷配信だけ）
//  - 時刻の決まりは src/schedule.ts の CONTEST_TIME だけ。B0（開始の便）は既定で初期化のときに DB に入れる（seedB0・ops/reset.sh --seed-b0）。WATCH_B0=send なら見張りが 09:00 から送る
import { generateBackground, toB0SendTimes, type BgItem, type Category } from './background.ts';
import { pickTemplate } from './decide.ts';
import {
  batchDeadline, CONTEST_TIME, currentWindow, daytimeSlots, deliveriesOver, fnv1a, hm, inBlackout, previousWindow, windowOf,
  type ContestTime, type DayKind, type DaySlot, type Span,
} from './schedule.ts';
import type { DeliveryPatch } from './store.ts';

export type Batch = 'B0' | 'N1' | 'N2' | 'N3';
export type B0Mode = 'seed' | 'send';
export interface ScriptRow {
  id: string; batch: Batch; offset: string; sendOffset?: number; problem?: string;
  channel: 'inquiry' | 'hotel_message'; hotel: string | null;
  sender?: string; subject?: string; name?: string; email?: string; category?: Category;
  body: string; after?: string; recoverUntil?: string;
}
export interface InfraRow { id: string; when: 'slow' | 'errors' | 'delay'; channel: 'hotel_message'; hotel: string; sender: string; subject: string; body: string }
export interface Script { rows: ScriptRow[]; infra: InfraRow[] }

export type Status = 'pending' | 'inflight' | 'sent' | 'seeded' | 'expired' | 'skipped';
export interface ItemRec { s: Status; at?: string; code?: string; tries?: number; err?: string; since?: string }
export interface DeliveryRecord {
  version: 1;
  items: Record<string, ItemRec>;
  nights: Record<string, string[]>; // 窓の日付 → その窓の中で測った症状（slow・errors・delay。昼の口コミの ★1 に使う）
  noticed: string[];                // 1回だけ知らせたこと
}
export const FINAL: Status[] = ['sent', 'seeded', 'expired', 'skipped'];
const delivered = (r: ItemRec | undefined) => !!r && (r.s === 'sent' || r.s === 'seeded');
export const emptyDelivery = (): DeliveryRecord => ({ version: 1, items: {}, nights: {}, noticed: [] });

export function parseDelivery(raw: string | null): { rec: DeliveryRecord; broken: boolean } {
  if (raw === null) return { rec: emptyDelivery(), broken: false };
  try {
    const v = JSON.parse(raw) as Partial<DeliveryRecord>;
    if (v.version !== 1 || !v.items || typeof v.items !== 'object' || !v.nights || !Array.isArray(v.noticed)) throw new Error('形');
    return { rec: v as DeliveryRecord, broken: false };
  } catch {
    return { rec: emptyDelivery(), broken: true };
  }
}

const CATS: Category[] = ['reservation', 'cancel', 'facility', 'payment', 'other'];
// 台本の json を確かめて読む（打ち間違い・足りない項目で黙って送らない）
export function parseScript(raw: string): Script {
  const v = JSON.parse(raw) as { rows?: ScriptRow[]; infra?: InfraRow[] };
  if (!Array.isArray(v.rows) || !Array.isArray(v.infra)) throw new Error('scenario-script.json に rows・infra が無い');
  const ids = new Set<string>();
  for (const r of v.rows) {
    if (!r.id || ids.has(r.id)) throw new Error(`台本の行の id が無い・重なる: ${r.id}`);
    ids.add(r.id);
    if (!['B0', 'N1', 'N2', 'N3'].includes(r.batch)) throw new Error(`${r.id}: batch が違う`);
    const off = hm(r.offset);
    if (off >= CONTEST_TIME.window.minutes) throw new Error(`${r.id}: offset が窓の外`);
    if (r.batch === 'B0' && typeof r.sendOffset !== 'number') throw new Error(`${r.id}: B0 には sendOffset（送るときの 09:00 からの分）が要る`);
    if (!r.body || r.body.length > 2000) throw new Error(`${r.id}: 本文`);
    if (r.channel === 'hotel_message') {
      if (!r.hotel || !r.sender || r.sender.length > 60 || !r.subject || r.subject.length > 100) throw new Error(`${r.id}: 施設からの連絡は施設・送り主（60字）・件名（100字）が要る`);
    } else if (r.channel === 'inquiry') {
      if (!r.name || !r.email || !r.category || !CATS.includes(r.category)) throw new Error(`${r.id}: お問い合わせは名前・メール・種類が要る`);
    } else throw new Error(`${r.id}: channel が違う`);
    if (r.recoverUntil && Number.isNaN(Date.parse(r.recoverUntil))) throw new Error(`${r.id}: recoverUntil`);
  }
  for (const r of v.rows) if (r.after && !ids.has(r.after)) throw new Error(`${r.id}: after の行が無い: ${r.after}`);
  for (const r of v.infra) {
    if (!r.id || !['slow', 'errors', 'delay'].includes(r.when) || !r.hotel || !r.sender || !r.subject || !r.body) throw new Error(`インフラの行の形: ${r.id}`);
  }
  return { rows: v.rows, infra: v.infra };
}

// 受付番号（お問い合わせの行）：Q- ＋10桁（アプリと同じ文字）。行の id から決める＝全チームで同じ・何度作っても同じ（一意の制約で二重を防ぐ）
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export function inquiryCode(id: string): string {
  let s = '';
  const mix = (n: number) => { let h = Math.imul(n ^ (n >>> 16), 0x85ebca6b) >>> 0; h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0; return (h ^ (h >>> 16)) >>> 0; };
  for (let i = 0; i < 10; i++) s += CODE_ALPHABET[mix(fnv1a(`inquiry-code/${id}/${i}`)) % CODE_ALPHABET.length];
  return `Q-${s}`;
}

const MIN = 60_000;
// 台本の行の時刻と締切。B0 は seed なら 12/14 の窓の時刻（初期化で入れる created_at）、send なら b0SendAt＋sendOffset
export function rowTimes(r: ScriptRow, b0: B0Mode, c: ContestTime = CONTEST_TIME): { at: number; deadline: number } {
  const at = r.batch === 'B0' && b0 === 'send'
    ? Date.parse(c.b0SendAt) + (r.sendOffset ?? 0) * MIN
    : windowOf(c.batches[r.batch], c).start + hm(r.offset) * MIN;
  const deadline = Math.max(batchDeadline(r.batch, c), r.recoverUntil ? Date.parse(r.recoverUntil) : 0);
  return { at, deadline };
}

// 送り手の全部（B0 と N1〜N3）。締切は送り終える時刻（2:30）の10分後＝2:40（お問い合わせの台本の行〔2:40〜2:55〕より後に送り手が入ると、
// 朝の受信箱の最新の50件から台本の行が押し出される）。B0 を送るときは最初の夜の窓の前
export function allBackground(b0: B0Mode, c: ContestTime = CONTEST_TIME): (BgItem & { deadline: number; batch: Batch })[] {
  const out: (BgItem & { deadline: number; batch: Batch })[] = [];
  const b0items = generateBackground(c.batches.B0, c.background.b0, c);
  for (const x of b0 === 'send' ? toB0SendTimes(b0items, c) : b0items) out.push({ ...x, batch: 'B0', deadline: batchDeadline('B0', c) });
  for (const b of ['N1', 'N2', 'N3'] as const) {
    const d = c.batches[b];
    const w = windowOf(d, c);
    for (const x of generateBackground(d, c.background.perNight, c, { seedsForN2: b === 'N1' })) out.push({ ...x, batch: b, deadline: w.bgEnd + 10 * MIN });
  }
  return out;
}

// 昼の口コミの中身：★3〜5（normal）は全チームで同じ文面。★1〜2（complaint）は前の夜の窓に測った症状を順に（今の苦情の文面）。症状が無ければ null＝出さない
export function dayReviewChoice(slot: DaySlot, symptoms: string[], templates: Record<string, number>): { symptom: string; template: number } | null {
  if (slot.kind === 'normal') return { symptom: 'normal', template: pickTemplate(`day-${slot.date}`, 'normal', slot.index, templates.normal ?? 0) };
  const usable = [...symptoms].filter((s) => (templates[s] ?? 0) > 0).sort();
  if (usable.length === 0) return null;
  const s = usable[slot.index % usable.length]!;
  return { symptom: s, template: pickTemplate(`day-${slot.date}`, s, Math.floor(slot.index / usable.length), templates[s]!) };
}
export const allDaySlots = (c: ContestTime = CONTEST_TIME) => (['normal', 'complaint'] as DayKind[]).flatMap((k) => daytimeSlots(c, k)).sort((a, b) => a.at - b.at);

// 見張りが届ける時刻と締切。B0 は初期化で入れる（seed）ので見張りは送らない（null）。ただし取り返しのある行（B0-1 箱根）は、
// 入っていなければ大会の開始（b0SendAt）から recoverUntil まで見張りが送る（同じ送り主・件名が DB にあれば送らない）
export function deliverTimes(r: ScriptRow, b0: B0Mode, c: ContestTime = CONTEST_TIME): { at: number; deadline: number } | null {
  if (r.batch === 'B0' && b0 === 'seed') return r.recoverUntil ? { at: Date.parse(c.b0SendAt), deadline: Date.parse(r.recoverUntil) } : null;
  return rowTimes(r, b0, c);
}

export interface DeliveryIO {
  insertMessage(m: { hotel: string; sender: string; subject: string; body: string }, opt: { since?: number; createdAt?: number }): Promise<'sent' | 'exists'>;
  insertInquiry(q: { code: string; category: Category; name: string; email: string; hotel: string | null; body: string }, opt: { createdAt?: number }): Promise<'sent' | 'exists'>;
  // 公開の API（お客様と同じ POST /api/inquiries）。status は HTTP の状態（つながらなければ投げる）
  postInquiry(q: { category: Category; name: string; email: string; hotel: string | null; body: string; clientRequestId: string }): Promise<{ status: number; code?: string }>;
  // 送った時刻の前後（since〜until）に同じ本文のお問い合わせがあるか。送り手の本文は使い回す（同じ本文が何十件もある）ので、時刻で狭める
  inquiryExists(body: string, since: number, until: number): Promise<boolean>;
  // 開始の便（B0）が DB に入っているかの確かめ（初期化で消えた・種を入れ損ねた）
  inquiryCodesPresent(codes: string[]): Promise<string[]>;
  messageExists(m: { hotel: string; sender: string; subject: string }): Promise<boolean>;
  insertDayReview(symptom: string, template: number, range: Span): Promise<'sent' | 'none'>;
  dayReviewExists(symptom: string, template: number, since: number): Promise<boolean>;
  save(p: DeliveryPatch): Promise<unknown>; // 自分の変えた分だけ（src/store.ts の DeliveryStore.save）
  now(): number;
  sleep(ms: number): Promise<void>;
  log(msg: string): void;
}

export interface DeliveryReport {
  writes: boolean;
  sent: string[];
  failed: { id: string; message: string }[];
  expired: string[];
  due: string[];                 // この回に届ける予定だったもの（書かない設定でも記録する）
  background: { sent: number; due: number; rateLimited: number; failed: number; stoppedBy?: string };
  notices: string[];
}

const DAY_REVIEW_ID = /^REVC?-/; // 昼の口コミ（★3〜5 の REV-・★1〜2 の REVC-）
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 200);

export interface DeliveryOptions {
  env: string;
  b0: B0Mode;
  perMin: number;      // 送り手の1分の上限（アプリの制限 5 より小さく）
  stopAt: number;      // 送り手を送るのはこの時刻まで（見張りの1回の打ち切りの前）
  writes: boolean;
  script: Script;
  templates: Record<string, number>;
  io: DeliveryIO;
  c?: ContestTime;
}

// 1回分の届け物。start（台本・昼の口コミ・送り手）と infra（判断の後のインフラの苦情）を run.ts が呼ぶ。記録は io.save で順に置く
export class DeliveryRun {
  readonly report: DeliveryReport;
  private c: ContestTime;
  private bg: ReturnType<typeof allBackground>;
  private saving: Promise<void> = Promise.resolve();
  private saveFailed = false;
  // この回に変えたもの（まだ置いていない分）。置くのはこれだけ（ほかの書き手の変更を消さない）
  private dirty = new Set<string>();
  private dirtyNights = new Set<string>();
  private dirtyNoticed = new Set<string>();

  private o: DeliveryOptions;
  readonly rec: DeliveryRecord;

  constructor(o: DeliveryOptions, rec: DeliveryRecord) {
    this.o = o;
    this.rec = rec;
    this.c = o.c ?? CONTEST_TIME;
    this.bg = allBackground(o.b0, this.c);
    this.report = { writes: o.writes, sent: [], failed: [], expired: [], due: [], background: { sent: 0, due: 0, rateLimited: 0, failed: 0 }, notices: [] };
  }

  // 記録を順に置く（同時に2つ置かない。置くのはこの回に変えた分だけ）。失敗したら以後の送信を止める（記録の無い送信をしない）
  save(): Promise<boolean> {
    const ids = [...this.dirty], dates = [...this.dirtyNights], keys = [...this.dirtyNoticed];
    this.dirty.clear(); this.dirtyNights.clear(); this.dirtyNoticed.clear();
    const patch: DeliveryPatch = {
      items: Object.fromEntries(ids.map((id) => [id, this.rec.items[id] ? structuredClone(this.rec.items[id]) : null])),
      nights: Object.fromEntries(dates.map((d) => [d, [...(this.rec.nights[d] ?? [])]])),
      noticed: keys,
    };
    this.saving = this.saving.then(() => this.o.io.save(patch)).then(() => {}, (e) => {
      this.saveFailed = true;
      for (const id of ids) this.dirty.add(id);
      for (const d of dates) this.dirtyNights.add(d);
      for (const k of keys) this.dirtyNoticed.add(k);
      this.o.io.log(`届け物の記録を置けない: ${errText(e)}`);
    });
    return this.saving.then(() => !this.saveFailed);
  }

  private set(id: string, r: ItemRec) { this.rec.items[id] = r; this.dirty.add(id); }
  private ok(id: string, now: number, code?: string) {
    this.set(id, { s: 'sent', at: new Date(now).toISOString(), ...(code ? { code } : {}) });
    this.report.sent.push(id);
  }
  private fail(id: string, e: unknown) {
    const prev = this.rec.items[id];
    const message = errText(e);
    this.set(id, { s: 'pending', tries: (prev?.tries ?? 0) + 1, err: message });
    this.report.failed.push({ id, message });
  }
  // 送ったが結果が分からない（時間切れ・つながりが切れた・5xx）：DB に入ったかもしれないので「送っている途中」のまま残す。
  // 次の回に DB で確かめてから（無ければ）送り直す（すぐ送り直すと二重になる）
  private unsure(id: string, since: number, e: unknown) {
    const prev = this.rec.items[id];
    const message = errText(e);
    this.set(id, { s: 'inflight', since: new Date(since).toISOString(), tries: (prev?.tries ?? 0) + 1, err: message });
    this.report.failed.push({ id, message });
  }
  private once(key: string, text: string) {
    if (this.rec.noticed.includes(key)) return;
    this.rec.noticed.push(key);
    this.dirtyNoticed.add(key);
    this.report.notices.push(text);
  }

  // 夜の窓の中で測った症状を覚える（昼の口コミの ★1 に使う。書かない設定でも覚える）
  noteSymptoms(now: number, symptoms: string[]) {
    const w = currentWindow(now, this.c);
    if (!w) return;
    const s = new Set([...(this.rec.nights[w.date] ?? []), ...symptoms.filter((x) => ['slow', 'errors', 'delay'].includes(x))]);
    if (s.size === (this.rec.nights[w.date] ?? []).length && this.rec.nights[w.date]) return;
    this.rec.nights[w.date] = [...s].sort();
    this.dirtyNights.add(w.date);
  }

  // 締切を過ぎたもの（送れなかった）を期限切れにして知らせる。前の回に「送っている途中」で止まったものは DB で確かめる
  private async settle(now: number) {
    const io = this.o.io;
    // 送っている途中で止まった送り手・口コミ：DB にあれば送達済み、無ければ未送信に戻す（送り直す）
    for (const [id, r] of Object.entries(this.rec.items)) {
      if (r.s !== 'inflight') continue;
      const sent = Date.parse(r.since ?? '');
      const since = sent - 3_000;
      try {
        let found = false;
        if (id.startsWith('BG-')) {
          const item = this.bg.find((x) => x.id === id);
          // 送った時刻から応答の時間切れ（15秒）まで。次の送り手は15秒以上あけて送る（1分に4件）ので、同じ本文の次の1件とは重ならない
          found = !!item && (await io.inquiryExists(item.body, since, sent + 15_000));
        } else if (DAY_REVIEW_ID.test(id)) {
          const [sym, tpl] = (r.code ?? '').split('#');
          found = await io.dayReviewExists(sym!, Number(tpl), since);
        }
        if (found) this.set(id, { s: 'sent', at: r.since, ...(DAY_REVIEW_ID.test(id) ? { code: r.code } : {}) });
        else this.set(id, { s: 'pending', tries: r.tries ?? 0, err: '前の回が送っている途中で止まった（DB に無いので送り直す）' });
      } catch (e) {
        this.report.failed.push({ id, message: `送っている途中の確かめ: ${errText(e)}` });
      }
    }
    const expired: string[] = [];
    const expire = (id: string) => { this.set(id, { ...(this.rec.items[id] ?? {}), s: 'expired' }); expired.push(id); };
    for (const r of this.o.script.rows) {
      const tm = deliverTimes(r, this.o.b0, this.c);
      if (tm && now >= tm.deadline && now >= tm.at && !FINAL.includes(this.rec.items[r.id]?.s ?? 'pending')) expire(r.id);
    }
    const bgExpired: Record<string, number> = {};
    for (const x of this.bg) {
      if (x.batch === 'B0' && this.o.b0 === 'seed') continue;
      if (now >= x.deadline && !FINAL.includes(this.rec.items[x.id]?.s ?? 'pending')) {
        this.set(x.id, { ...(this.rec.items[x.id] ?? {}), s: 'expired' });
        bgExpired[x.batch] = (bgExpired[x.batch] ?? 0) + 1;
      }
    }
    for (const [id, r] of Object.entries(this.rec.items)) {
      // インフラの苦情：その窓の中で送れなかったもの（失敗）
      const m = /^INF-[a-z]+@(\d{4}-\d{2}-\d{2})$/.exec(id);
      if (m && (r.s === 'pending' || r.s === 'inflight') && now >= windowOf(m[1]!, this.c).end) expire(id);
    }
    for (const s of allDaySlots(this.c)) {
      const r = this.rec.items[s.id];
      if (r && (r.s === 'pending' || r.s === 'inflight') && now >= s.deadline) expire(s.id);
    }
    if (expired.length) {
      this.report.expired.push(...expired);
      this.report.notices.push(`${this.o.env}: 届け物が締切までに届かなかった（期限切れ ${expired.join('・')}）。そのチームだけ届いていない＝Teams で知らせるか締切を延ばすかを決める（docs/watch.md 11.）`);
    }
    for (const [b, n] of Object.entries(bgExpired)) {
      this.report.expired.push(`background:${b}:${n}`);
      this.report.notices.push(`${this.o.env}: 送り手のお問い合わせ ${b} の ${n} 件を送れないまま窓が終わった（回数制限・API の失敗。docs/watch.md 11.）`);
    }
    // B0 を初期化で入れる設定：記録と DB の両方で確かめる（--seed-b0 を流していない・記録は入れたなのに初期化で DB から消えた）。
    // 記録に入れたとあるのに DB に無い行は未送信に戻す（箱根 B0-1 は見張りが 12/16 20:00 まで取り返す）
    if (this.o.b0 === 'seed' && now >= Date.parse(this.c.b0SendAt) && !deliveriesOver(now, this.c)) {
      try {
        const rows = this.o.script.rows.filter((r) => r.batch === 'B0');
        const bgB0 = this.bg.filter((x) => x.batch === 'B0');
        const present = new Set(await io.inquiryCodesPresent([
          ...rows.filter((r) => r.channel === 'inquiry').map((r) => inquiryCode(r.id)), ...bgB0.map((x) => inquiryCode(x.id)),
        ]));
        const missing: string[] = [];
        for (const r of rows) {
          const inDb = r.channel === 'inquiry'
            ? present.has(inquiryCode(r.id))
            : await io.messageExists({ hotel: r.hotel!, sender: r.sender!, subject: r.subject! });
          if (inDb) {
            // DB にある（種の後に記録だけ置けなかった等）：記録を DB に合わせる
            if (!delivered(this.rec.items[r.id])) this.set(r.id, { s: 'seeded', ...(r.channel === 'inquiry' ? { code: inquiryCode(r.id) } : {}) });
            continue;
          }
          missing.push(r.id);
          if (!inDb && delivered(this.rec.items[r.id])) this.set(r.id, { s: 'pending', err: '記録は入れた（seeded）なのに DB に無い（初期化で消えた？）' });
        }
        const bgMissing = bgB0.filter((x) => !present.has(inquiryCode(x.id))).length;
        if (missing.length || bgMissing) {
          this.once('b0-missing', `${this.o.env}: 開始の便（B0）が DB に入っていない（${[...missing, ...(bgMissing ? [`送り手 ${bgMissing} 件`] : [])].join('・')}）。ops/reset.sh <環境> --yes=<環境> --seed-b0-only で入れる（箱根 B0-1 は見張りが 12/16 20:00 まで取り返す。docs/watch.md 11.）`);
        }
      } catch (e) {
        this.report.failed.push({ id: 'B0', message: `開始の便の確かめ: ${errText(e)}` });
      }
    }
  }

  private body(r: ScriptRow): string {
    return r.body.replace(/\{code:([A-Z0-9-]+)\}/g, (_m, id: string) => this.rec.items[id]?.code ?? inquiryCode(id));
  }

  // 台本の行を1件書く（DB に直接。お問い合わせは決まった受付番号・施設からの連絡は同じものがあれば書かない）
  private async writeRow(r: ScriptRow, opt: { createdAt?: number } = {}): Promise<{ result: 'sent' | 'exists'; code?: string }> {
    const io = this.o.io;
    if (r.channel === 'hotel_message') {
      return { result: await io.insertMessage({ hotel: r.hotel!, sender: r.sender!, subject: r.subject!, body: this.body(r) }, opt) };
    }
    const code = inquiryCode(r.id);
    return { result: await io.insertInquiry({ code, category: r.category!, name: r.name!, email: r.email!, hotel: r.hotel, body: this.body(r) }, opt), code };
  }

  // 1. 台本の行・昼の口コミ → 2. 送り手（stopAt まで）
  async start(now: number): Promise<void> {
    const io = this.o.io;
    if (this.o.writes) await this.settle(now);
    if (deliveriesOver(now, this.c)) { io.log('届け物は終わった（12/18 0:00 から何も届けない）'); if (this.o.writes) await this.save(); return; }
    if (inBlackout(now, this.c)) { io.log('何も送らない時間（セールの測定）'); if (this.o.writes) await this.save(); return; }
    // 台本の行
    for (const r of this.o.script.rows) {
      const tm = deliverTimes(r, this.o.b0, this.c);
      if (!tm) continue;
      const { at, deadline } = tm;
      const st = this.rec.items[r.id];
      if (now < at || now >= deadline || FINAL.includes(st?.s ?? 'pending')) continue;
      if (r.after && !delivered(this.rec.items[r.after])) continue;
      this.report.due.push(r.id);
      if (!this.o.writes) continue;
      try {
        const w = await this.writeRow(r);
        this.ok(r.id, now, w.code);
        if (w.result === 'exists') io.log(`${r.id}: DB にもうあった（送達済みにした）`);
      } catch (e) { this.fail(r.id, e); }
    }
    // 昼の口コミ
    const prev = previousWindow(now, this.c);
    for (const s of allDaySlots(this.c)) {
      const st = this.rec.items[s.id];
      if (now < s.at || now >= s.deadline || FINAL.includes(st?.s ?? 'pending')) continue;
      if (!prev) continue; // 前の夜の窓が無い日（設定の日の一覧の外）
      const ch = dayReviewChoice(s, this.rec.nights[prev.date] ?? [], this.o.templates);
      if (!ch) continue; // ★1〜2 の枠：前の夜に症状を測っていないチームには出さない（記録も残さない）
      this.report.due.push(s.id);
      if (!this.o.writes) continue;
      const code = `${ch.symptom}#${ch.template}`;
      this.set(s.id, { s: 'inflight', since: new Date(now).toISOString(), code });
      if (!(await this.save())) { this.set(s.id, { s: 'pending', err: '記録を置けないので送らなかった' }); break; }
      try {
        const r = await io.insertDayReview(ch.symptom, ch.template, prev);
        if (r === 'none') this.set(s.id, { s: 'skipped', code, err: `前の夜の窓（${prev.date}）の需要の予約で、口コミの無いものが無い` });
        else this.ok(s.id, now, code);
      } catch (e) {
        // 書けたかは分からない（接続が切れた等）：送っている途中のまま＝次の回に DB で確かめる（code を残す）
        this.unsure(s.id, now, e);
        this.rec.items[s.id]!.code = code;
      }
    }
    if (this.o.writes) await this.save();
    await this.background();
  }

  // 送り手の1件を公開の API へ。twice＝同じ送信（同じ送信の ID）を2回同時に送る（古い端末の送り直し）。どちらかが受け付けられれば届いた
  private async postOne(x: BgItem, twice: boolean): Promise<{ r: { status: number; code?: string } } | { error: unknown }> {
    const q = { category: x.category, name: x.name, email: x.email, hotel: x.hotel, body: x.body, clientRequestId: x.id };
    const one = () => this.o.io.postInquiry(q).then((r) => ({ r }), (error: unknown) => ({ error }));
    if (!twice) return one();
    const both = await Promise.all([one(), one()]);
    return both.find((v) => 'r' in v && (v.r.status === 201 || v.r.status === 200)) ?? both.find((v) => 'r' in v) ?? both[0]!;
  }

  // 送り手：時刻を過ぎた未送信を古い順に。1分に perMin 件まで・間をあけて・分の境の前後は送らない・stopAt まで
  private async background(): Promise<void> {
    const io = this.o.io;
    const queue = () => {
      const t = io.now();
      return this.bg.filter((x) => !(x.batch === 'B0' && this.o.b0 === 'seed') && t < x.deadline && !FINAL.includes(this.rec.items[x.id]?.s ?? 'pending') && this.rec.items[x.id]?.s !== 'inflight');
    };
    const dueNow = queue().filter((x) => x.at <= io.now());
    this.report.background.due = dueNow.length;
    if (dueNow.length) this.report.due.push(`background:${dueNow.length}`);
    if (!this.o.writes) return;
    const gap = Math.ceil(60_000 / Math.max(1, this.o.perMin));
    const perMinute = new Map<number, number>();
    const skip = new Set<string>();
    let last = -Infinity;
    let errorsInRow = 0;
    const toNextMinute = (t: number) => 60_000 - (t % 60_000) + 2_000;
    for (;;) {
      const t = io.now();
      if (t >= this.o.stopAt) { this.report.background.stoppedBy = 'time'; break; }
      if (deliveriesOver(t, this.c)) { this.report.background.stoppedBy = 'end'; break; }
      if (inBlackout(t, this.c)) { this.report.background.stoppedBy = 'blackout'; break; }
      const q = queue().filter((x) => !skip.has(x.id));
      const item = q.find((x) => x.at <= t);
      if (!item) {
        const next = q.find((x) => x.at > t && x.at < this.o.stopAt);
        if (!next) break;
        await io.sleep(next.at - t);
        continue;
      }
      const sec = (t % 60_000) / 1000;
      if (sec >= 57 || sec < 2) { await io.sleep(sec >= 57 ? toNextMinute(t) : 2_000 - (t % 60_000)); continue; }
      if (t - last < gap) { await io.sleep(gap - (t - last)); continue; }
      const minute = Math.floor(t / 60_000);
      // 同じ送信を2回送る行（resend）は2回分に数える（1分の上限を超えない）。上限が1なら1回だけ送る
      const cost = (x: { resend?: boolean }) => (x.resend && this.o.perMin >= 2 ? 2 : 1);
      const used = perMinute.get(minute) ?? 0;
      if (used + cost(item) > this.o.perMin) { await io.sleep(toNextMinute(t)); continue; }
      // 同じ時刻の行（N2-6 の種）は同時に送る（お客様が同じ時に送った形）。上限の内で
      const group = [item];
      let n = used + cost(item);
      for (const x of q) {
        if (x === item || x.at !== item.at || n + cost(x) > this.o.perMin) continue;
        group.push(x);
        n += cost(x);
      }
      // 送る前に「送っている途中」を置く（置けなければ送らない＝記録の無い送信をしない）
      const prevs = group.map((x) => this.rec.items[x.id]);
      group.forEach((x, i) => this.set(x.id, { s: 'inflight', since: new Date(t).toISOString(), tries: prevs[i]?.tries ?? 0 }));
      if (!(await this.save())) { group.forEach((x, i) => this.set(x.id, prevs[i] ?? { s: 'pending' })); this.report.background.stoppedBy = 'save'; break; }
      perMinute.set(minute, n);
      last = t;
      const results = await Promise.all(group.map((x) => this.postOne(x, cost(x) === 2)));
      let stop = false;
      group.forEach((x, i) => {
        const prev = prevs[i];
        const res = results[i]!;
        if ('error' in res) {
          // 時間切れ・つながりが切れた：届いたかは分からない＝送っている途中のまま（次の回に DB で確かめてから送り直す）
          this.unsure(x.id, t, res.error); this.report.background.failed++;
          if (++errorsInRow >= 3) stop = true;
          return;
        }
        const r = res.r;
        if (r.status === 201 || r.status === 200) {
          this.ok(x.id, t, r.code); this.report.background.sent++; errorsInRow = 0;
        } else if (r.status === 429) {
          // 回数制限（ほかの送り手と分け合った・アプリの値が小さい）：失敗にしない。この分は終わり
          this.set(x.id, { s: 'pending', tries: prev?.tries ?? 0, err: '429（回数制限）' });
          this.report.background.rateLimited++;
          perMinute.set(minute, this.o.perMin);
        } else if (r.status >= 500) {
          // 5xx：アプリが DB に書いた後に落ちたかもしれない＝送っている途中のまま（次の回に DB で確かめてから送り直す）
          this.unsure(x.id, t, `HTTP ${r.status}`); this.report.background.failed++;
          if (++errorsInRow >= 3) stop = true;
        } else {
          this.fail(x.id, `HTTP ${r.status}`); this.report.background.failed++;
          skip.add(x.id); // 中身で断られた（4xx＝書いていない）：この回はもう送らない（締切まで次の回に）
        }
      });
      if (stop) { this.report.background.stoppedBy = 'errors'; break; }
    }
    await this.save();
  }

  // インフラの苦情：夜の窓の中で、測った症状ごとに1晩1回（判断の後に呼ぶ）
  async infra(now: number, symptoms: string[]): Promise<void> {
    const w = currentWindow(now, this.c);
    if (!w || inBlackout(now, this.c) || deliveriesOver(now, this.c)) return;
    for (const r of this.o.script.infra) {
      if (!symptoms.includes(r.when)) continue;
      const id = `${r.id}@${w.date}`;
      if (FINAL.includes(this.rec.items[id]?.s ?? 'pending')) continue;
      this.report.due.push(id);
      if (!this.o.writes) continue;
      try {
        const res = await this.o.io.insertMessage({ hotel: r.hotel, sender: r.sender, subject: r.subject, body: r.body }, { since: w.start });
        this.ok(id, now);
        if (res === 'exists') this.o.io.log(`${id}: この窓の中にもうあった（送達済みにした）`);
      } catch (e) { this.fail(id, e); }
    }
  }

  async finish(): Promise<boolean> {
    return this.save();
  }
}

// 開始の便（B0）を初期化のときに DB に入れる（ops/reset.sh --seed-b0 が見張りのタスクを WATCH_MODE=seed-b0 で1回動かす）。
// 台本の B0 の行と送り手の B0 の分を、12/14 の夜の窓の時刻（created_at）で入れる。何度流しても同じ（受付番号・施設・送り主・件名で二重にしない）。
// 入れた後、記録（delivery.json）に seeded と受付番号を置く＝見張りは B0 を送らない（初期化の後も届き直さない）
export async function seedB0(io: Pick<DeliveryIO, 'insertMessage' | 'insertInquiry' | 'save' | 'log'>, script: Script, c: ContestTime = CONTEST_TIME) {
  let inserted = 0, existing = 0;
  const count = (r: 'sent' | 'exists') => { if (r === 'sent') inserted++; else existing++; };
  const stamp: { id: string; code?: string; at: number }[] = [];
  for (const r of script.rows.filter((x) => x.batch === 'B0')) {
    const { at } = rowTimes(r, 'seed', c);
    if (r.channel === 'hotel_message') {
      count(await io.insertMessage({ hotel: r.hotel!, sender: r.sender!, subject: r.subject!, body: r.body }, { createdAt: at }));
      stamp.push({ id: r.id, at });
    } else {
      const code = inquiryCode(r.id);
      count(await io.insertInquiry({ code, category: r.category!, name: r.name!, email: r.email!, hotel: r.hotel, body: r.body }, { createdAt: at }));
      stamp.push({ id: r.id, code, at });
    }
  }
  for (const x of generateBackground(c.batches.B0, c.background.b0, c)) {
    const code = inquiryCode(x.id);
    count(await io.insertInquiry({ code, category: x.category, name: x.name, email: x.email, hotel: x.hotel, body: x.body }, { createdAt: x.at }));
    stamp.push({ id: x.id, code, at: x.at });
  }
  // 記録には B0 の分だけを置く（同時に動いている見張りの回の変更を消さない。src/store.ts）。b0-missing の知らせはもう一度出せるように消す
  await io.save({
    items: Object.fromEntries(stamp.map((s) => [s.id, { s: 'seeded', at: new Date(s.at).toISOString(), ...(s.code ? { code: s.code } : {}) } as ItemRec])),
    nights: {}, noticed: [], unnotice: ['b0-missing'],
  });
  return { inserted, existing, rows: stamp.length };
}

// 初期化（ops/reset.sh）で DB を消した後に、届け物の記録の items を全部消す（DB の届け物は全部消えた＝記録の「送達済み」「入れた」はもう本当でない）。
// 締切の内のものは見張りがまた届け、過ぎたものは期限切れとして知らせる。夜の窓の症状（nights）は測った事実なので残す。
// 初期化の後に --seed-b0 を流せば B0 はまた seeded になる。reset.sh が見張りのタスクを WATCH_MODE=reset-clear で1回動かす
export async function clearAfterReset(io: Pick<DeliveryIO, 'save'>) {
  await io.save({ clearItems: true, items: {}, nights: {}, noticed: [], unnotice: ['b0-missing'] });
}
