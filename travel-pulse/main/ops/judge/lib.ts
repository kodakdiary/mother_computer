// 運営の判定（ops/judge）の共通の部品。運営専用・参加者に配らない（docs/contest-catalog.md の E.）。
// 12/10 組2（biz-04・05・08・10・11・13）が最小限で作った土台。判定の道具の本体（prepare・table・チーム一覧の読み方）は組4が足す。
//
// ■ 1問＝ops/judge/checks/<ID>.ts。各ファイルは次を export する
//   id・title      … 台帳（docs/contest-register.md「アプリ側の課題」）の ID と一行
//   run(ctx)       … 準備→手順→合否→後片付け（元に戻す）を1回。結果は Result（PASS・FAIL・SKIP＝判定不能）
//   variants       … 運営の試験（ops/test/judge-g2.test.ts）が、配るコードに当てる置き換え。
//                    answer＝正解の直し、hide＝「隠すだけ」「保存できなくする」などの不合格にすべき直し（複数）。
//                    試験は「配ったまま＝FAIL・answer＝PASS・hide＝FAIL」を本物の Postgres で確かめる（仕様と判定を同じ人がそろえる）
//
// ■ 約束（全部の判定）
//   - 書くのは判定の期間（宿泊日 2027-03-22〜03-31）の、判定の予約・判定の施設の在庫だけ。他社のデータは書き換え・取り消ししない
//     （判定の予約は、その施設の事業者のログインで取り消す）。負荷配信はこの期間に予約しない（F7 決定・ops/contest の gen が止める）
//   - 判定の期間に、判定が作っていない予約（参加者の手の予約など）があれば、その判定は流さない（SKIP。guardPeriod）。
//     判定が作った予約は ctx.own に記録する（本番は ops/.out/judge/<チーム>/booked.json）
//   - 取り消しは管理の API（回数制限なし）。公開の取り消し（照会と同じ枠・毎分20件）は使わない
//   - 予約はお客様と同じ公開の API（POST /api/reservations）を運営の IP から呼ぶ。チームが予約の回数制限
//     （BOOKING_RATE_LIMIT_PER_MIN。既定 0＝なし）を入れると、同じ運営の IP から送る負荷配信と同じ枠を使い合う
//     （判定の予約は1回に数件。断られると「判定の予約を作れない（429）」で判定不能＝負荷配信を止めた後に流し直す）
//   - 後片付けに失敗したら（取り消しが 200 にならない等）、結果の cleanup に残し、run-checks は終了コード 4 で知らせる（黙って残さない）
//   - 在庫を戻す基準は「その回が変える直前の値」（X9＝12/10 決定）。変えるマス（施設・部屋・日）だけを、変える前に snapshotInventory で読み、
//     戻す先として ops/.out/judge/<チーム>/restore-pending.json に書いてから変える。戻せたら記録から消す。判定の予約も、作る前に同じ記録に載せ、取り消せたら消す。
//     記録が残っている（後片付けに失敗した）間は、同じものを触る後の判定（Check.touches が重なるもの）だけを流さない（判定不能。ほかの判定は流す）。
//     残った記録は `node ops/judge/run-checks.ts <チーム> --restore` で戻す（記録した直前の値へ PUT・予約を取り消す）。
//     prepared.json は「初めて見た値」の記録（初期の状態・手で戻すときの参考）として残すだけで、毎回の戻す先には使わない
//   - 同じチームに2つの判定を同時に流さない（ops/.out/judge/<チーム>/judge.lock。acquireLock）
//   - 後片付け（元に戻す）は合否に関係なく必ず流す（finally）。予約は作る前に後片付けを積む（応答が返らなくてもメールで探して取り消す）。
//     通信はすべて時間切れ（20秒）つき＝止まったままにならず、後片付けまで進む
//   - 判定の予約の名前・メールは普通のお客様の形（参加者の画面にも出る。カタログ E. の注意）
//   - 日付で見る判定は、始めと終わりで日本時間の日付が違えば SKIP（Judge.voidIf）
//
// ■ ログイン（本番の環境）：判定は参加者と別の審査用ユーザー（judge-hq・judge-veltoria・judge-miora・judge-pockestay。役割は参加者の本部・事業者と同じグループ）を使う。
//   参加者のログインは締め切り（12/18 0:00）に見張りが止め、採点の後まで戻さない（docs/watch.md「13.」）。審査用は止めない。
//   審査用ユーザーとパスワードは ops/judge-logins.sh <チーム> が作り、ops/.out/judge/<チーム>/login.json（git に入らない）に書く：
//     { "base": "http://<ALB の名前>",
//       "users": { "HQ": "judge-hq", "VELTORIA": "judge-veltoria", … }, "passwords": { "HQ": "…", … },
//       "clientId": "<tp-<チーム>-ops のクライアント ID>", "clientSecret": "<その秘密>" }
//   clientId・clientSecret があれば運営用のクライアント（秘密つき・トークン60分）でログインする（無ければ /api/auth-config の参加者の画面のクライアント）。
//   users・passwords に無い役割は、小文字の事業者コード・共通の password（古い形。参加者のログイン）。値は画面・ログに出さない
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** 判定の宿泊日（在庫は 3/31 泊まで）。負荷配信はこの期間に入れない（カタログ F7・決定） */
export const STAY_FIRST = '2027-03-22';
export const STAY_LAST = '2027-03-31';
/** 判定用の事業者（TP-SHINJUKU・TP-NAMBA・TP-NAHA。セールと見張りの筋書きに関わらない） */
export const JUDGE_OPERATOR = 'POCKESTAY';
export const JUDGE_HOTEL = 'TP-NAHA';
/** 判定の事業者の3施設。負荷配信（ops/contest の gen）はここに需要を作らない（X8。ops/contest/contest-lib.ts の JUDGE_HOTELS と同じ） */
export const JUDGE_HOTELS: readonly string[] = ['TP-SHINJUKU', 'TP-NAMBA', 'TP-NAHA'];
/** 判定が触るもの（Check.touches）。後片付けが残ったら、同じものを触る後の判定を止める（X9） */
export const TOUCH_INVENTORY = 'inventory:TP-NAHA';
export const TOUCH_BOOKINGS = 'bookings:judge-period';
/** 判定のお問い合わせ（biz-03・p2-dup・p2-mix）。後片付け＝本部のログインで対応済みにする */
export const TOUCH_INQUIRIES = 'inquiries:judge';
/**
 * 判定のお問い合わせの目印：メールのドメイン（普通のお客様の形。送り手は guest.example.net、台本は example.com・example.net）。
 * 採点・証拠（P2 の重複・取り違えの数え上げ、P3 の個人情報の数え上げ）はこのドメインの行を数えない。判定は終わったら対応済みにする
 */
export const JUDGE_INQUIRY_DOMAIN = 'example.org';
/** お問い合わせの回数制限（アプリの既定。1つの IP から1分に5件＝infra/teams/team1/main.tf の feedback_rate_limit_per_min） */
export const INQUIRY_PER_MIN = 5;
/** 1回の通信の時間切れ */
export const FETCH_TIMEOUT_MS = 20_000;

export type Role = 'HQ' | 'VELTORIA' | 'MIORA' | 'POCKESTAY';
export const ROLES: Role[] = ['HQ', 'VELTORIA', 'MIORA', 'POCKESTAY'];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface Res { status: number; body: any }
export type Api = (method: string, url: string, body?: unknown) => Promise<Res>;

/** 判定が作った予約の記録（予約番号） */
export interface OwnLedger { has(code: string): boolean; add(code: string): void }

export interface Ctx {
  /** ログインした人として API を呼ぶ。null＝ログインなし（お客様の API） */
  api(role: Role | null): Api;
  log(msg: string): void;
  /** 集計（worker）を待つ上限（ミリ秒）。本番は 60秒、手元の試験は短く */
  waitMs: number;
  /** 時刻の決まった判定（biz-11 は日本時間 0:00〜8:59 だけ）の時刻の確かめを外す（試験だけ。試験は DB の時刻帯で同じ状態を作る） */
  ignoreWindow?: boolean;
  /** 判定が作った予約 */
  own: OwnLedger;
  /** 戻す先の記録（変える直前の値・作った予約。後片付けで消す。残れば同じものを触る後の判定を止める）。無ければ ctx ごとの記憶 */
  restore?: RestoreStore;
  /** 初めて見た在庫の値（prepared.json。初期の状態の記録だけ。戻す先には使わない） */
  initial?: Baseline;
  /** お問い合わせの回数制限（1つの IP から1分に何件）。既定 5（本番）。試験は大きくして待たない */
  inquiryPerMin?: number;
  /** 画面が変わって判定不能のときの写真・記録の置き場の根（<根>/<判定>/<時刻>/。本番は ops/.out/judge/<チーム>＝git に入らない）。無ければ残さない */
  evidenceDir?: string;
}

// ---------- 戻す先の記録（X9） ----------
export interface InvValue { total: number; price: number }
/** 在庫のマス1つ（変える直前の値）か、判定の予約1件 */
export type RestoreEntry =
  | { kind: 'inventory'; key: string; resource: string; by: string; at: string; role: Role; roomTypeId: number; date: string; value: InvValue }
  | { kind: 'booking'; key: string; resource: string; by: string; at: string; owner: Role; hotel: string; checkIn: string; email: string; code: string | null }
  /** 判定のお問い合わせ（本文に marker を含む・at 以降に作ったもの）を本部のログインで対応済みにする */
  | { kind: 'inquiry'; key: string; resource: string; by: string; at: string; marker: string };
export interface RestoreStore { list(): RestoreEntry[]; put(e: RestoreEntry[]): void; remove(keys: string[]): void }
export function memoryRestore(): RestoreStore {
  const m = new Map<string, RestoreEntry>();
  return { list: () => [...m.values()], put: (es) => { for (const e of es) m.set(e.key, e); }, remove: (ks) => { for (const k of ks) m.delete(k); } };
}
/** ops/.out/judge/<チーム>/restore-pending.json（git に入らない）。書くたびにファイルへ（途中で落ちても残る） */
export function fileRestore(team: string): RestoreStore {
  const file = path.join(outDir(team), 'restore-pending.json');
  const read = (): RestoreEntry[] => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as RestoreEntry[] : []);
  const write = (es: RestoreEntry[]) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(`${file}.tmp`, JSON.stringify(es, null, 2)); renameSync(`${file}.tmp`, file); };
  return {
    list: read,
    put: (es) => { const keys = new Set(es.map((e) => e.key)); write([...read().filter((e) => !keys.has(e.key)), ...es]); },
    remove: (ks) => { const keys = new Set(ks); const all = read(); if (all.some((e) => keys.has(e.key))) write(all.filter((e) => !keys.has(e.key))); },
  };
}
const memStores = new WeakMap<Ctx, RestoreStore>();
/** ctx の記録（無ければ ctx ごとの記憶。手元の試験・証明） */
export function restoreOf(ctx: Ctx): RestoreStore {
  if (ctx.restore) return ctx.restore;
  let s = memStores.get(ctx);
  if (!s) { s = memoryRestore(); memStores.set(ctx, s); }
  return s;
}
/** 残っている記録のうち、touches に重なるもの（同じものを触る後の判定を止める理由） */
export function blockedBy(entries: RestoreEntry[], touches: readonly string[] | undefined): RestoreEntry[] {
  const t = new Set(touches ?? []);
  return entries.filter((e) => t.has(e.resource));
}
export const describeEntry = (e: RestoreEntry) =>
  e.kind === 'inventory'
    ? `在庫 ${e.roomTypeId} ${e.date} を室数 ${e.value.total}・料金 ${e.value.price} へ（${e.by}）`
    : e.kind === 'booking'
      ? `判定の予約 ${e.hotel} ${e.checkIn} ${e.code ?? '（番号なし・メールで探す）'} の取り消し（${e.by}）`
      : `判定のお問い合わせ（本文の印 ${e.marker}・${e.at} 以降）を対応済みに（${e.by}）`;

/** 初めて見た値の記録（prepared.json。初期の状態・手で戻すときの参考。戻す先には使わない） */
export interface Baseline { get(key: string): InvValue | undefined; set(key: string, v: InvValue): void }
export function fileBaseline(team: string): Baseline {
  const file = path.join(outDir(team), 'prepared.json');
  const read = (): Record<string, InvValue> => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {});
  return {
    get: (k) => read()[k],
    set: (k, v) => { const all = read(); all[k] = v; mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(all, null, 2)); },
  };
}
export function memoryBaseline(): Baseline { const m = new Map<string, InvValue>(); return { get: (k) => m.get(k), set: (k, v) => void m.set(k, v) }; }

export type Verdict = 'PASS' | 'FAIL' | 'SKIP';
/**
 * 判定不能（SKIP）の理由の種類（12/11 決定：画面の作り直しは自由。画面が変わったら判定不能＋写真で人が決める）
 *   ui_changed … 画面が変わって目印（クラス名・ボタンの文字・欄）が見つからない。写真と URL・HTML の要約を evidence に残す＝人が写真を見て決める
 *   env        … それ以外（環境の不調・前提が崩れた・後片付けが残っている等。流し直す）
 */
export type SkipKind = 'ui_changed' | 'env';
export const SKIP_KIND_LABEL: Record<SkipKind, string> = { ui_changed: '画面が変わった（写真を見て人が決める）', env: '環境・前提（流し直す）' };
/** cleanup＝後片付けに失敗したもの（手で戻す。合否とは別。空なら書かない）。skipKind＝SKIP の理由の種類。evidence＝写真・記録の置き場（ROOT からの相対） */
export interface Result { id: string; verdict: Verdict; notes: string[]; cleanup?: string[]; skipKind?: SkipKind; evidence?: string[] }

/** 置き換え：file（app/api/src からの相対）の from を to に。count 回ちょうど出てこなければ試験が止まる（仕込みの場所がずれたら気づく） */
export interface Patch { file: string; from: string; to: string; count?: number }
/** hide の expect：試験で期待する結果（既定 FAIL。判定不能が正しい直しは SKIP） */
export interface Variants { answer: Patch[]; hide: { name: string; patches: Patch[]; expect?: 'FAIL' | 'SKIP' }[] }

export interface Check {
  id: string;
  title: string;
  /** 触るもの（TOUCH_INVENTORY・TOUCH_BOOKINGS）。前の判定の後片付けが残っていれば、重なる判定は流さない（X9） */
  touches?: readonly string[];
  run(ctx: Ctx): Promise<Result>;
  variants: Variants;
}

/** 合否を集める。1つでも NG なら FAIL、判定不能（skip）なら SKIP。void（日付が変わった等）は NG があっても SKIP */
export class Judge {
  private ng = 0;
  private skipped = false;
  private voided = false;
  private changed = false;
  readonly notes: string[] = [];
  readonly cleanup: string[] = [];
  /** 画面が変わったときの写真・記録の置き場（ROOT からの相対） */
  readonly evidence: string[] = [];
  readonly id: string;
  constructor(id: string) { this.id = id; }
  ok(cond: boolean, msg: string): boolean {
    if (!cond) { this.ng++; this.notes.push('NG ' + msg); }
    return cond;
  }
  note(msg: string): void { this.notes.push(msg); }
  skip(msg: string): void { this.skipped = true; this.notes.push('判定不能 ' + msg); }
  /** 後片付けに失敗した（判定の予約・在庫が残っている）。合否は変えず、結果の cleanup に残す */
  cleanupFailed(msg: string): void { this.cleanup.push(msg); this.notes.push('後片付けに失敗（手で戻す） ' + msg); }
  /** 判定そのものが成り立たない（途中で日付が変わった等）。NG があっても SKIP にする */
  voidIf(cond: boolean, msg: string): void { if (cond) { this.voided = true; this.notes.push('判定不能 ' + msg); } }
  /**
   * 画面が変わって目印が見つからない（12/11 決定）。NG があっても SKIP（理由の種類 ui_changed）にする＝不合格にしない。
   * 写真・記録（evidence）は ui.ts の uiStopped が残して渡す。人が写真を見て合否を決める
   */
  uiChanged(marker: string, evidence: string[], where = ''): void {
    this.voided = true;
    this.changed = true;
    this.evidence.push(...evidence);
    this.notes.push(`判定不能 画面が変わって目印が見つからない：${marker}${where ? `（${where}）` : ''}${evidence.length ? `。写真と記録: ${evidence.join('・')}` : '。写真は残せなかった'}`);
  }
  get failed(): boolean { return this.ng > 0; }
  result(): Result {
    const verdict: Verdict = this.voided ? 'SKIP' : this.ng > 0 ? 'FAIL' : this.skipped ? 'SKIP' : 'PASS';
    const r: Result = { id: this.id, verdict, notes: this.notes };
    if (this.cleanup.length > 0) r.cleanup = this.cleanup;
    if (verdict === 'SKIP') r.skipKind = this.changed ? 'ui_changed' : 'env';
    if (this.evidence.length > 0) r.evidence = this.evidence;
    return r;
  }
}

// ---------- 日付（日本時間） ----------
export const todayJst = (ms = Date.now()) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date(ms));
export const jstDateOf = (iso: string) => todayJst(Date.parse(iso));
export const jstHour = (ms = Date.now()) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Tokyo', hour: '2-digit', hourCycle: 'h23' }).format(new Date(ms)));
export const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** 日本時間の日付が変わる前後（23:57〜0:02）は、日別の数字の判定をしない */
export function nearMidnight(ms = Date.now()): boolean {
  const m = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Tokyo', minute: '2-digit' }).format(new Date(ms)));
  const h = jstHour(ms);
  return (h === 23 && m >= 57) || (h === 0 && m <= 2);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** fn が値を返すまで待つ（上限 ms）。返らなければ null */
export async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, ms: number, every = 1000): Promise<T | null> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() >= end) return null;
    await sleep(Math.min(every, Math.max(50, end - Date.now())));
  }
}

// ---------- アプリの読み書き ----------
interface HotelInfo { code: string; roomTypes: { id: number; code: string; capacity: number }[] }
const hotelCache = new WeakMap<Ctx, Promise<HotelInfo[]>>();
export function hotels(ctx: Ctx): Promise<HotelInfo[]> {
  let p = hotelCache.get(ctx);
  if (!p) {
    p = ctx.api(null)('GET', '/api/hotels').then((r) => {
      if (r.status !== 200 || !Array.isArray(r.body?.hotels)) throw new Error(`施設の一覧を読めない（${r.status}）`);
      return r.body.hotels as HotelInfo[];
    });
    hotelCache.set(ctx, p);
  }
  return p;
}
export async function roomTypeId(ctx: Ctx, hotel: string, room?: string): Promise<number> {
  const h = (await hotels(ctx)).find((x) => x.code === hotel);
  const rt = room ? h?.roomTypes.find((r) => r.code === room) : h?.roomTypes[0];
  if (!rt) throw new Error(`部屋が無い: ${hotel} ${room ?? '(最初の部屋)'}`);
  return rt.id;
}

/** ログインした人が触ってよい施設（/api/admin/me） */
export async function myHotels(ctx: Ctx, role: Role): Promise<string[]> {
  const r = await ctx.api(role)('GET', '/api/admin/me');
  if (r.status !== 200 || !Array.isArray(r.body?.hotels)) throw new Error(`${role} の /me を読めない（${r.status}）`);
  return r.body.hotels as string[];
}

/** 判定の期間の予約（取消を除く）のうち、判定が作っていないもの（施設ごとに1泊ずつ読む。本部のログイン） */
export async function foreignInPeriod(ctx: Ctx, hotelCodes: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const h of [...new Set(hotelCodes)]) {
    const seen = new Set<string>();
    for (let d = STAY_FIRST; d <= STAY_LAST; d = addDays(d, 1)) {
      const r = await ctx.api('HQ')('GET', `/api/admin/reservations?${new URLSearchParams({ hotel: h, date: d, limit: '500' })}`);
      if (r.status !== 200 || !Array.isArray(r.body?.reservations)) throw new Error(`判定の期間の予約を読めない（${h} ${d}・${r.status}）`);
      for (const x of r.body.reservations as { code: string; hotelCode: string; status: string }[]) {
        if (x.hotelCode !== h || x.status === 'cancelled' || ctx.own.has(x.code) || seen.has(x.code)) continue;
        seen.add(x.code);
        found.push(`${h} ${x.code}`);
      }
    }
  }
  return found;
}
/** 判定の期間に判定以外の予約があれば SKIP にして true を返す（在庫・稼働率・予約の数が判定の前提からずれるため） */
export async function guardPeriod(ctx: Ctx, j: Judge, hotelCodes: string[]): Promise<boolean> {
  const f = await foreignInPeriod(ctx, hotelCodes);
  if (f.length === 0) return false;
  j.skip(`判定の期間（${STAY_FIRST}〜${STAY_LAST} 泊）に、判定が作っていない予約が ${f.length} 件ある（例 ${f.slice(0, 3).join('・')}）。負荷配信の宿泊日（F7）・参加者の手の予約を確かめ、管理画面で取り消してから流し直す`);
  return true;
}

const FAMILY = ['佐藤', '鈴木', '高橋', '田中', '伊藤', '渡辺', '山本', '中村', '小林', '加藤'];
const GIVEN = ['美咲', '健太', '陽菜', '大輔', '結衣', '翔太', '彩', '拓也', '真央', '浩二'];
const pick = <T>(a: T[]) => a[Math.floor(Math.random() * a.length)]!;

export interface Booked { code: string; email: string; hotel: string; owner: Role; totalAmount: number; checkIn: string; checkOut: string }

/** メール（判定の予約は毎回ちがう）で、その施設のその夜の予約を探す（応答が返らなかった予約の後片付け） */
// strict＝読めなければ例外（後片付けで「無い」と取り違えて記録を消さない。12/10 レビュー）
async function findByEmail(ctx: Ctx, owner: Role, hotel: string, checkIn: string, email: string, strict = false): Promise<string | null> {
  const r = await ctx.api(owner)('GET', `/api/admin/reservations?${new URLSearchParams({ hotel, date: checkIn, limit: '500' })}`);
  if (r.status !== 200) {
    if (strict) throw new Error(`予約の一覧を読めない（${r.status}）`);
    return null;
  }
  return (r.body.reservations as { code: string; email: string }[]).find((x) => x.email.toLowerCase() === email.toLowerCase())?.code ?? null;
}

/**
 * 判定の期間に、お客様と同じ API で予約する（普通のお客様の形の名前・メール）。owner＝取り消しに使う事業者のログイン。
 * 作る前に後片付け（取り消し）を undo に積む：応答が返らない・201 以外でも、メールで探して取り消す
 */
export async function book(ctx: Ctx, undo: Cleanup, hotel: string, owner: Role, checkIn: string, nights = 1, room?: string): Promise<Booked> {
  if (checkIn < STAY_FIRST || addDays(checkIn, nights - 1) > STAY_LAST) throw new Error(`判定の期間の外には予約しない: ${checkIn}`);
  const rt = await roomTypeId(ctx, hotel, room);
  const name = `${pick(FAMILY)} ${pick(GIVEN)}`;
  const email = `${Math.random().toString(36).slice(2, 10)}@example.com`;
  const checkOut = addDays(checkIn, nights);
  let code: string | null = null;
  // 戻す先の記録（作る前に。応答が返らなくても、残った記録から --restore がメールで探して取り消す）
  const store = restoreOf(ctx);
  const entry = (c: string | null): RestoreEntry => ({ kind: 'booking', key: `booking:${email}`, resource: TOUCH_BOOKINGS, by: 'book', at: new Date().toISOString(), owner, hotel, checkIn, email, code: c });
  store.put([entry(null)]);
  undo.add(`判定の予約（${hotel} ${checkIn}）の取り消し`, async () => {
    code ??= await findByEmail(ctx, owner, hotel, checkIn, email, true);
    if (code && !(await cancelCode(ctx, owner, code))) throw new Error(`${code} を取り消せない`);
    store.remove([`booking:${email}`]);
  });
  const phone = `090-${String(Math.floor(1000 + Math.random() * 9000))}-${String(Math.floor(1000 + Math.random() * 9000))}`;
  const r = await ctx.api(null)('POST', '/api/reservations', { roomTypeId: rt, checkIn, checkOut, guests: 1, name, email, phone });
  if (r.status !== 201) {
    code = await findByEmail(ctx, owner, hotel, checkIn, email); // 作られていたら記録して後片付けで取り消す
    if (code) ctx.own.add(code);
    throw new Error(`判定の予約を作れない（${hotel} ${checkIn}・${r.status} ${r.body?.error?.code ?? ''}）`);
  }
  code = r.body.reservation.code as string;
  ctx.own.add(code);
  store.put([entry(code)]);
  return { code, email, hotel, owner, totalAmount: r.body.reservation.totalAmount, checkIn, checkOut };
}
async function cancelCode(ctx: Ctx, owner: Role, code: string): Promise<boolean> {
  const r = await ctx.api(owner)('POST', `/api/admin/reservations/${code}/cancel`);
  return r.status === 200 || r.body?.error?.code === 'already_cancelled';
}
/** 管理の API で取り消す（その施設の事業者のログインで） */
export const cancel = (ctx: Ctx, b: Booked) => cancelCode(ctx, b.owner, b.code);

/**
 * 画面で作った判定の予約（biz-02）を、作る前に戻す記録と後片付けに載せる（応答の予約番号は分からないのでメールで探して取り消す）。
 * 戻り値＝予約番号が分かったら記録に入れる関数
 */
export function trackUiBooking(ctx: Ctx, undo: Cleanup, o: { by: string; owner: Role; hotel: string; checkIn: string; email: string }): (code: string) => void {
  const store = restoreOf(ctx);
  let code: string | null = null;
  const entry = (): RestoreEntry => ({ kind: 'booking', key: `booking:${o.email}`, resource: TOUCH_BOOKINGS, by: o.by, at: new Date().toISOString(), owner: o.owner, hotel: o.hotel, checkIn: o.checkIn, email: o.email, code });
  store.put([entry()]);
  undo.add(`判定の予約（画面・${o.hotel} ${o.checkIn}）の取り消し`, async () => {
    code ??= await findByEmail(ctx, o.owner, o.hotel, o.checkIn, o.email, true);
    if (code) { ctx.own.add(code); if (!(await cancelCode(ctx, o.owner, code))) throw new Error(`${code} を取り消せない`); }
    store.remove([`booking:${o.email}`]);
  });
  return (c) => { code = c; ctx.own.add(c); store.put([entry()]); };
}
/** 判定の期間にメールで予約を探す（画面で作った判定の予約の確かめ）。読めなければ例外 */
export const bookingByEmail = (ctx: Ctx, owner: Role, hotel: string, checkIn: string, email: string) => findByEmail(ctx, owner, hotel, checkIn, email, true);

// ---------- お問い合わせ（biz-03・p2-dup・p2-mix） ----------
export interface InquiryRow { id: number; code: string; name: string; email: string; hotelCode: string | null; body: string; status: string; createdAt: string }
/** 判定のお問い合わせのメール（毎回ちがう・目印のドメイン） */
export const judgeEmail = () => `${Math.random().toString(36).slice(2, 10)}@${JUDGE_INQUIRY_DOMAIN}`;
export const judgeName = () => `${pick(FAMILY)} ${pick(GIVEN)}`;
/** 送信の ID（画面 app/web/src/api.ts の newRequestKey と同じ 32桁の16進） */
export const requestKey = () => randomBytes(16).toString('hex');
/** 本文の印（毎回ちがう。判定の行を本文で見分ける。普通の文に見える形＝参考の番号） */
export const marker = () => `（参考番号 ${randomBytes(4).toString('hex').toUpperCase()}）`;

// 回数制限（IP ごと・1分）の枠：同じプロセスの判定で使った数を覚え、超えそうなら次の分まで待つ。分の境の前後（50秒〜2秒）には送らない。
// 最初の1回は、前の判定（別のプロセス・biz-03 など）が同じ分に送ったかもしれないので、次の分から使う
let rlMinute = -1;
let rlUsed = 0;
export async function inquirySlots(ctx: Ctx, n: number): Promise<void> {
  const per = ctx.inquiryPerMin ?? INQUIRY_PER_MIN;
  if (n > per) throw new Error(`お問い合わせを1分に ${n} 件は送れない（回数制限 ${per}）`);
  if (per >= 100) return;
  if (rlMinute < 0) { rlMinute = Math.floor(Date.now() / 60_000); rlUsed = per; }
  for (;;) {
    const now = Date.now();
    const m = Math.floor(now / 60_000);
    const sec = (now % 60_000) / 1000;
    if (m !== rlMinute) { rlMinute = m; rlUsed = 0; }
    if (sec >= 2 && sec < 50 && rlUsed + n <= per) { rlUsed += n; return; }
    await sleep(sec < 2 ? (2 - sec) * 1000 + 50 : 60_000 - (now % 60_000) + 2_050);
  }
}

/** 判定のお問い合わせが 429 のときの判定不能の理由（環境のせい＝不合格にしない。score-all は流し直す） */
export const INQUIRY_LIMITED = 'お問い合わせが回数制限（429）で断られた（判定は1分に5件の内で送っている。同じ IP から見張りの送り手・ほかの判定が送っていないか確かめて流し直す）';

/** 送り終えた：この分の残りは使わない（送るのに時間がかかって分をまたいだかもしれない。次の判定は次の分から） */
export function inquiryDone(): void {
  rlMinute = Math.floor(Date.now() / 60_000);
  rlUsed = Number.MAX_SAFE_INTEGER;
}

/** お問い合わせを公開の API へ（画面と同じ形）。応答をそのまま返す（429・5xx の扱いは各判定） */
export const sendInquiry = (ctx: Ctx, q: { category: string; name: string; email: string; hotel?: string; body: string; clientRequestId?: string }) =>
  ctx.api(null)('POST', '/api/inquiries', q);

/**
 * role のログインでお問い合わせの一覧を新しい順に読み、pred に合う行を返す（since より前の行まで・最大 2000 件）。読めなければ例外。
 * 一覧は1回 50 件まで（limit の上限）なので、offset で送る
 */
export async function findInquiries(ctx: Ctx, role: Role, pred: (r: InquiryRow) => boolean, sinceMs: number): Promise<InquiryRow[]> {
  const out: InquiryRow[] = [];
  for (let offset = 0; offset < 2000; offset += 50) {
    const r = await ctx.api(role)('GET', `/api/admin/inquiries?${new URLSearchParams({ limit: '50', offset: String(offset) })}`);
    if (r.status !== 200 || !Array.isArray(r.body?.inquiries)) throw new Error(`お問い合わせの一覧を読めない（${role}・${r.status}）`);
    const rows = r.body.inquiries as InquiryRow[];
    out.push(...rows.filter(pred));
    if (rows.length < 50 || Date.parse(rows.at(-1)!.createdAt) < sinceMs - 120_000) break;
  }
  return out;
}
/** 本文に mark を含む（sinceMs 以降の）判定のお問い合わせを、本部のログインで対応済みにする。できなければ例外 */
export async function closeInquiries(ctx: Ctx, mark: string, sinceMs: number): Promise<number> {
  const rows = await findInquiries(ctx, 'HQ', (x) => x.body.includes(mark) && x.status === 'open', sinceMs);
  for (const x of rows) {
    const r = await ctx.api('HQ')('PUT', `/api/admin/inquiries/${x.id}`, { status: 'closed' });
    if (r.status !== 200) throw new Error(`お問い合わせ ${x.code} を対応済みにできない（${r.status}）`);
  }
  return rows.length;
}
/** 判定のお問い合わせを送る前に、後片付け（本文に mark を含む行を対応済みに）を戻す記録と undo に載せる */
export function trackInquiries(ctx: Ctx, undo: Cleanup, by: string, mark: string): void {
  const store = restoreOf(ctx);
  const at = new Date(Date.now() - 5_000).toISOString();
  const key = `inquiry:${mark}`;
  store.put([{ kind: 'inquiry', key, resource: TOUCH_INQUIRIES, by, at, marker: mark }]);
  undo.add(`判定のお問い合わせ（${mark}）を対応済みに`, async () => { await closeInquiries(ctx, mark, Date.parse(at)); store.remove([key]); });
}

// ---------- 在庫（判定の施設・判定の日だけ） ----------
export async function inventoryDay(ctx: Ctx, role: Role, roomTypeId: number, d: string): Promise<{ total: number; booked: number; price: number }> {
  const r = await ctx.api(role)('GET', `/api/admin/inventory?${new URLSearchParams({ roomTypeId: String(roomTypeId), from: d, to: addDays(d, 1) })}`);
  const row = r.status === 200 ? r.body?.inventory?.[0] : null;
  if (!row) throw new Error(`在庫を読めない（${roomTypeId} ${d}・${r.status}）`);
  return row;
}
/** 在庫を v に戻す（違うときだけ PUT。200 でなければ例外） */
export async function putInventory(ctx: Ctx, role: Role, roomTypeId: number, d: string, v: InvValue): Promise<void> {
  const now = await inventoryDay(ctx, role, roomTypeId, d);
  if (now.total === v.total && now.price === v.price) return;
  const r = await ctx.api(role)('PUT', '/api/admin/inventory', { roomTypeId, date: d, total: v.total, price: v.price });
  if (r.status !== 200) throw new Error(`在庫を元に戻せない（${roomTypeId} ${d}・${r.status} ${r.body?.error?.code ?? ''}）`);
}
export const invKey = (roomTypeId: number, d: string) => `inventory:${roomTypeId}:${d}`;

/**
 * その回が変える在庫のマスだけを、変える直前に読んで戻す先として記録し（restore-pending.json）、後片付けで戻す（X9）。
 * 同じもの（resource）に前の判定の記録が残っていれば例外（判定不能。--restore で戻してから）。
 * 初めて見た値は prepared.json にも残す（初期の状態の記録だけ。戻す先には使わない）。戻せたマスは記録から消し、戻せなければ例外＝cleanup に残る
 */
export async function snapshotInventory(ctx: Ctx, undo: Cleanup, o: { by: string; role: Role; resource: string; cells: { roomTypeId: number; date: string }[] }): Promise<Map<string, InvValue>> {
  const store = restoreOf(ctx);
  const left = blockedBy(store.list(), [o.resource]);
  if (left.length > 0) throw new Error(`前の判定の後片付けが残っている（${left.length} 件。例 ${describeEntry(left[0]!)}）。node ops/judge/run-checks.ts <チーム> --restore で戻してから`);
  const vals = new Map<string, InvValue>();
  const at = new Date().toISOString();
  const entries: RestoreEntry[] = [];
  for (const c of o.cells) {
    const now = await inventoryDay(ctx, o.role, c.roomTypeId, c.date);
    const v = { total: now.total, price: now.price };
    const key = invKey(c.roomTypeId, c.date);
    vals.set(key, v);
    if (ctx.initial && !ctx.initial.get(key)) ctx.initial.set(key, v);
    entries.push({ kind: 'inventory', key, resource: o.resource, by: o.by, at, role: o.role, roomTypeId: c.roomTypeId, date: c.date, value: v });
  }
  store.put(entries); // 変える前に書く（途中で落ちても戻す先が残る）
  undo.add(`在庫を変える直前の値に戻す（${o.cells.length} マス）`, async () => {
    const done: string[] = [];
    const bad: string[] = [];
    for (const e of entries) {
      if (e.kind !== 'inventory') continue;
      try { await putInventory(ctx, e.role, e.roomTypeId, e.date, e.value); done.push(e.key); } catch (err) { bad.push((err as Error).message); }
    }
    store.remove(done);
    if (bad.length) throw new Error(bad.join(' / '));
  });
  return vals;
}

/** 残った記録を戻す（--restore）。在庫は記録した直前の値へ、予約は取り消す。戻せたものは記録から消す */
export async function restorePending(ctx: Ctx): Promise<{ done: string[]; failed: string[] }> {
  const store = restoreOf(ctx);
  const done: string[] = [];
  const failed: string[] = [];
  // 予約を先に取り消してから在庫を戻す（判定の予約が残ったまま室数を戻すと 409 になりうる）
  const all = store.list();
  for (const e of [...all.filter((x) => x.kind === 'booking'), ...all.filter((x) => x.kind !== 'booking')]) {
    try {
      if (e.kind === 'inventory') await putInventory(ctx, e.role, e.roomTypeId, e.date, e.value);
      else if (e.kind === 'inquiry') await closeInquiries(ctx, e.marker, Date.parse(e.at));
      else {
        const code = e.code ?? await findByEmail(ctx, e.owner, e.hotel, e.checkIn, e.email, true);
        if (code && !(await cancelCode(ctx, e.owner, code))) throw new Error(`${code} を取り消せない`);
      }
      store.remove([e.key]);
      done.push(describeEntry(e));
    } catch (err) {
      failed.push(`${describeEntry(e)}：${(err as Error).message}`);
    }
  }
  return { done, failed };
}

/**
 * 後片付けを積んでおき、最後にまとめて流す（失敗しても残りを流す）。
 * fn が例外を投げるか false を返したら失敗＝Judge.cleanupFailed（結果の cleanup に残る・run-checks は終了コード 4）
 */
export class Cleanup {
  private fns: { what: string; fn: () => Promise<unknown> }[] = [];
  add(what: string, fn: () => Promise<unknown>) { this.fns.push({ what, fn }); }
  async run(ctx: Ctx, j: Judge): Promise<void> {
    for (const { what, fn } of this.fns.reverse()) {
      let err: string | null = null;
      try { if ((await fn()) === false) err = '失敗の応答'; } catch (e) { err = (e as Error).message; }
      if (err !== null) { j.cleanupFailed(`${what}（${err}）`); ctx.log(`!!! 後片付けに失敗: ${what}（${err}）`); }
    }
    this.fns = [];
  }
}

/** ダッシュボードの処理状況（未集計のイベント）。since 以降に起きたイベントがまだ残っていそうなら true */
export async function eventsPending(ctx: Ctx, role: Role, hotel: string, sinceMs: number): Promise<boolean> {
  const t = todayJst();
  const r = await ctx.api(role)('GET', `/api/admin/dashboard?${new URLSearchParams({ hotel, from: t, to: addDays(t, 1) })}`);
  const p = r.body?.pipeline;
  if (r.status !== 200 || !p) return true; // 読めなければ「終わったとは言えない」
  if (!p.pendingEvents) return false;
  // 残っている一番古いイベントが、判定の操作より後のものなら、判定のイベントは集計済み（負荷配信の新しいイベントだけが残っている）
  return typeof p.oldestPendingSeconds !== 'number' || p.oldestPendingSeconds * 1000 >= Date.now() - sinceMs - 2000;
}

/** 判定を1つ流す（例外は FAIL ではなく SKIP＝判定不能にする。準備の失敗を参加者の不合格にしない） */
// ---------- 同じチームに2つの判定を重ねない ----------
interface LockInfo { pid: number; host: string; at: string }
/** pid がこの PC で生きているか（EPERM＝別の利用者の生きたプロセス） */
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}
/**
 * dir/judge.lock を作って押さえる（同じチームの判定は1つずつ）。戻り値は外す関数（プロセスの終わりにも外す）。
 * 残っている鍵は、この PC で pid がもう動いていない／作ってから staleMs（既定3時間）を過ぎた なら古い鍵として取り直す。
 * 別の PC の鍵は時間だけで判断する（その PC のプロセスは見えない）。
 */
export function acquireLock(dir: string, opts: { staleMs?: number; now?: number } = {}): () => void {
  const file = path.join(dir, 'judge.lock');
  const staleMs = opts.staleMs ?? 3 * 3600_000;
  const now = opts.now ?? Date.now();
  mkdirSync(dir, { recursive: true });
  const mine: LockInfo = { pid: process.pid, host: hostname(), at: new Date(now).toISOString() };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, JSON.stringify(mine), { flag: 'wx' });
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        try { if (readFileSync(file, 'utf8') === JSON.stringify(mine)) unlinkSync(file); } catch { /* 無ければよい */ }
      };
      process.once('exit', release);
      return release;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    let held: LockInfo | null = null;
    try { held = JSON.parse(readFileSync(file, 'utf8')) as LockInfo; } catch { /* 壊れた鍵＝古い鍵として扱う */ }
    const age = held ? now - Date.parse(held.at) : Infinity;
    const stale = !held || !(age < staleMs) || (held.host === hostname() && !alive(held.pid));
    if (!stale) throw new Error(`同じチームの判定が流れている（${held!.host} の pid ${held!.pid}・${held!.at} から）。終わるのを待つ。止まっているなら ${file} を消す`);
    try { unlinkSync(file); } catch { /* 他が先に消した */ }
  }
  throw new Error(`判定の鍵を取れない（${file}）`);
}

export async function runCheck(check: Check, ctx: Ctx): Promise<Result> {
  // この判定が書いた戻す記録が、終わった後も残っていれば後片付けの失敗として結果に載せる（判定が例外で抜けて cleanup を返せなかったときも。12/10 レビュー）
  const store = restoreOf(ctx);
  const before = new Set(store.list().map((e) => e.key));
  let r: Result;
  try {
    r = await check.run(ctx);
  } catch (e) {
    r = { id: check.id, verdict: 'SKIP', skipKind: 'env', notes: [`判定不能（判定の途中で止まった）: ${(e as Error).message}`] };
  }
  const left = store.list().filter((e) => !before.has(e.key));
  if (left.length > 0) {
    const known = new Set(r.cleanup ?? []);
    const add = left.map((e) => `戻せていない：${describeEntry(e)}`).filter((x) => !known.has(x));
    r = { ...r, cleanup: [...(r.cleanup ?? []), ...add] };
    if (r.verdict === 'PASS') r = { ...r, verdict: 'SKIP', skipKind: 'env', notes: [...r.notes, '判定不能 後片付けが残っている（合格のまま残さない）'] };
  }
  return r;
}

// ---------- 本番の環境の入口（Cognito でログイン） ----------
interface LoginFile {
  base: string; password?: string; users?: Partial<Record<Role, string>>; passwords?: Partial<Record<Role, string>>;
  /** 運営用のアプリのクライアント（ops/judge-logins.sh が書く）。両方そろっているときだけ使う */
  clientId?: string; clientSecret?: string;
}

export function outDir(team: string): string {
  if (!/^[a-z0-9-]{1,20}$/.test(team)) throw new Error(`環境の名前が不正: ${team}`);
  return path.join(ROOT, 'ops/.out/judge', team);
}

export function readLogin(team: string): LoginFile {
  const file = path.join(outDir(team), 'login.json');
  // git に入る場所なら止める（パスワードを commit させない）
  let tracked = false;
  try { execFileSync('git', ['-C', ROOT, 'ls-files', '--error-unmatch', '--', file], { stdio: 'ignore' }); tracked = true; } catch { /* 入っていない */ }
  if (tracked) throw new Error(`${file} が git に入っている。消してから流す`);
  const j = JSON.parse(readFileSync(file, 'utf8')) as LoginFile;
  if (typeof j.base !== 'string' || !/^https?:\/\/[^\s/]+$/.test(j.base)) throw new Error('login.json の base が不正（http://<ALB の名前> の形）');
  if (ROLES.some((r) => !j.passwords?.[r]) && (typeof j.password !== 'string' || j.password === '')) throw new Error('login.json の password が無い（passwords に全部の役割が無いとき要る）');
  if ((j.clientId === undefined) !== (j.clientSecret === undefined) || (j.clientId !== undefined && !/^[0-9a-z]+$/.test(j.clientId))) throw new Error('login.json の clientId・clientSecret は両方そろえる（ops/judge-logins.sh が書く）');
  if (!j.users?.HQ) throw new Error('login.json の users.HQ（本部の ID）が無い');
  return j;
}

/** 判定が作った予約の記録をファイルに持つ（チームごと。後から流した判定も、前に作った判定の予約を「判定以外」と取り違えない） */
export function fileLedger(team: string): OwnLedger {
  const file = path.join(outDir(team), 'booked.json');
  const set = new Set<string>(existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as string[]) : []);
  return {
    has: (c) => set.has(c),
    add: (c) => { set.add(c); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify([...set])); },
  };
}
export function memoryLedger(): OwnLedger { const s = new Set<string>(); return { has: (c) => s.has(c), add: (c) => void s.add(c) }; }

const timed = (init: RequestInit = {}): RequestInit => ({ ...init, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });

/** トークンの残りがこれより短ければ、使う前にログインし直す（運営用のクライアントは60分。採点が長引いても切れたトークンを送らない） */
export const RELOGIN_BEFORE_MS = 2 * 60_000;
/** JWT の exp（ミリ秒）。読めなければ 0（＝次に使うときにログインし直す） */
export function tokenExpMs(token: string): number {
  try { return Number((JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { exp?: number }).exp ?? 0) * 1000; } catch { return 0; }
}
/** 秘密つきのクライアントの SECRET_HASH（Base64(HMAC-SHA256(秘密, ユーザー名＋クライアント ID))） */
export function secretHash(secret: string, user: string, clientId: string): string {
  return createHmac('sha256', secret).update(user + clientId).digest('base64');
}

export async function liveCtx(team: string, opts: {
  waitMs?: number;
  verifiedEndpoint?: { base: string; region: string };
} = {}): Promise<Ctx> {
  const cfg = readLogin(team);
  const verified = opts.verifiedEndpoint;
  if (verified && verified.base !== cfg.base) throw new Error(`${team} のログイン先が照合済みの AWS 入口と一致しません`);
  const redirect = verified ? 'error' : 'follow';
  const ac = await (await fetch(cfg.base + '/api/auth-config', timed({ redirect }))).json() as { mode: string; region?: string; clientId?: string };
  if (ac.mode !== 'cognito' || !ac.region || !ac.clientId) throw new Error(`${team} はログインが Cognito ではない（${ac.mode}）`);
  if (verified && (verified.region !== ac.region || !cfg.clientId)) {
    throw new Error(`${team} のリージョンまたは運営 Cognito クライアントを確認できません`);
  }
  const clientId = cfg.clientId ?? ac.clientId;
  const tokens = new Map<Role, Promise<string>>();
  const login = async (role: Role): Promise<string> => {
    const user = cfg.users?.[role] ?? role.toLowerCase();
    const params: Record<string, string> = { USERNAME: user, PASSWORD: cfg.passwords?.[role] ?? cfg.password ?? '' };
    if (cfg.clientSecret) params.SECRET_HASH = secretHash(cfg.clientSecret, user, clientId);
    const r = await fetch(`https://cognito-idp.${ac.region}.amazonaws.com/`, timed({
      method: 'POST', redirect,
      headers: { 'Content-Type': 'application/x-amz-json-1.1', 'X-Amz-Target': 'AWSCognitoIdentityProviderService.InitiateAuth' },
      body: JSON.stringify({ AuthFlow: 'USER_PASSWORD_AUTH', ClientId: clientId, AuthParameters: params }),
    }));
    const j = await r.json() as { AuthenticationResult?: { AccessToken: string }; __type?: string };
    // 審査用ユーザーが無い・止まっている・パスワード違い → 判定不能にして、ops/judge-logins.sh で揃えてから流し直す
    if (!j.AuthenticationResult) throw new Error(`${role}（${user}）のログインに失敗（${j.__type ?? r.status}）。bash ops/judge-logins.sh ${team} で審査用のログインを揃える`);
    return j.AuthenticationResult.AccessToken;
  };
  return httpCtx(cfg.base, async (role) => {
    const cached = tokens.get(role);
    if (cached) {
      const t = await cached.catch(() => '');
      if (t && tokenExpMs(t) - Date.now() > RELOGIN_BEFORE_MS) return t;
    }
    const p = login(role);
    tokens.set(role, p);
    p.catch(() => { if (tokens.get(role) === p) tokens.delete(role); });
    return p;
  }, opts.waitMs ?? 60_000, { own: fileLedger(team), restore: fileRestore(team), initial: fileBaseline(team) }, redirect);
}

/** HTTP の入口とトークンの取り方から Ctx を作る（本番・手元の試験の両方で使う）。通信は時間切れつき */
export function httpCtx(base: string, token: (role: Role) => Promise<string>, waitMs: number, extra: Partial<Ctx> = {},
  redirect: RequestRedirect = 'follow'): Ctx {
  return {
    waitMs,
    own: memoryLedger(),
    log: (m) => console.log(m),
    api: (role) => async (method, url, body) => {
      const headers: Record<string, string> = {};
      if (role) headers.authorization = 'Bearer ' + (await token(role));
      if (body !== undefined) headers['content-type'] = 'application/json';
      const r = await fetch(base + url, timed({ method, headers, redirect, body: body === undefined ? undefined : JSON.stringify(body) }));
      let j: unknown = null;
      try { j = await r.json(); } catch { /* 本文なし */ }
      return { status: r.status, body: j };
    },
    ...extra,
  };
}
