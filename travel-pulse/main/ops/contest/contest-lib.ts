// 大会用の負荷配信（試作）の中身。CLI は contest.ts、検査は contest.test.ts、使い方は README.md。運営専用。
// 採点の方式・有効売上の定義・タイムアウト後に確定した予約の扱いは未決定（AGENTS.md 1章・docs/kodaka-agenda.md）。
// ここは「同じ需要を、チームごとに、初期化せずに繰り返し流し、運営側の台帳に1件ずつ残す」ことと、
// 「再試行・照合で売上を二重に数えない」ことだけを受け持つ。数え方の選択肢は tally の列として並べ、決めるのは人。
import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readSync, readdirSync, readFileSync, renameSync, truncateSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

// ---------- 需要（全チームに同じものを配る） ----------
// 日付は作るときに確定させる（送る日に「今日から n 日後」を計算すると、再送のときに申し込みの中身が変わり、
// 同じ申し込みキーが「別の内容」として拒否される＝二重にも数えられないが、結果も分からなくなる）
export interface Demand {
  id: string; // 需要 ID。採点用は D、確認用は K で始まる（確認用は採点に入れない）
  kind: 'book' | 'cancel';
  hotel?: string;
  room?: string;
  checkIn?: string; // YYYY-MM-DD
  nights?: number;
  guests?: number;
  target?: string; // cancel：取り消す予約の需要 ID
  // タイムセールの需要（12/10）。campaignCode を付けた予約はセール価格で申し込む（部屋・宿泊日・1泊はセールの対象と同じにする。API が照らし合わせる）。
  // 申し込みの中身（bookBody）に入るので、配信・照合の送り直しで同じ中身になる＝同じ申し込みキーで二重にならない
  campaignCode?: string;
  // 時刻指定（時差付きの ISO）。notBefore より前は送らない（並びの順とは別に、時刻が来たら先に送る）。notAfter を過ぎてから順番が来たら送らずに skipped
  // （セールの期間の外に申し込むお客様はいない。API は期間を見ずにセール価格で受け付けるので〔仕込み sale-button〕、道具の側で期間の外に送らない）
  notBefore?: string;
  notAfter?: string;
}

export interface OfficialDemandMeta {
  demandId: string;
  day: 1 | 2 | 3 | 4;
  kind: Demand['kind'];
  revenueKind: 'normal' | 'sale';
  hotel?: string;
  room?: string;
  roomTypeName?: string;
  checkIn?: string;
  nights?: number;
  guests?: number;
  scoringPriceYen?: string;
  expectedChargeYen?: string;
  scoringCampaignCode?: string;
  requestMode: 'normal-booking' | 'public-sale-booking' | 'scoring-sale-booking' | 'cancellation';
  inventoryPool: string;
  targetDemandId?: string;
  scheduledOffsetMs: number;
  stage?: string;
  stageEndOffsetMs?: number;
  notBefore: string;
  notAfter: string;
}

export interface OfficialDeliveryEvent {
  schemaVersion: 1;
  timestamp: string;
  contest: string;
  team: string;
  runId: string;
  demandSha256: string;
  event: 'demand_scheduled' | 'request_started' | 'request_finished' | 'retry' | 'reservation_confirmed' |
    'reservation_cancelled' | 'reconciled' | 'demand_not_sent' | 'demand_outcome' | 'deadline_reached';
  demandId?: string;
  targetDemandId?: string;
  day?: OfficialDemandMeta['day'];
  revenueKind?: OfficialDemandMeta['revenueKind'];
  scheduledAt?: string;
  sentAt?: string;
  completedAt?: string;
  requestId?: string;
  reservationId?: string;
  httpStatus?: number;
  durationMs?: number;
  retryCount?: number;
  operation?: 'book' | 'cancel' | 'reconcile' | 'lookup' | 'hotelCatalog';
  outcome?: string;
  reasonCode?: string;
  stage?: string;
  cause: 'operator' | 'business' | 'unknown';
}

// セールの対象（GET /api/sale の items から gen が受け取る形）
export interface SaleItemLite {
  code: string;
  hotelCode: string;
  roomTypeCode: string;
  stayDate: string;
}

export interface HotelInfo {
  code: string;
  roomTypes: { id: number; code: string; name?: string; capacity: number }[];
}

// 決まった種から同じ並びを作る（mulberry32）。全チームに同じ需要を配るため Math.random は使わない
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

export interface GenOptions {
  seed: number;
  count: number;
  stayFrom: string; // 宿泊日の範囲
  stayTo: string;
  contestEnd: string; // 大会の最終日。宿泊はこの後だけ（API は過去の日付を、申し込みキーを見る前に拒否する＝照合できなくなる。取り消しも当日以降はできない）
  cancelRate: number; // 0〜1。予約した需要のうち、後で取り消す割合
  prefix: 'D' | 'K';
  // タイムセールの需要：対象ごとに perItem 件、from〜to（時差付きの ISO）の間だけ送る。通常の需要の後ろに続きの ID で足す（取り消しの需要は作らない）
  sale?: { items: SaleItemLite[]; perItem: number; from: string; to: string };
}

// 判定の宿泊日（2027-03-22〜03-31 泊）。運営の判定（ops/judge）が予約・在庫を使うので、負荷配信の需要はこの日より前の夜だけ
// （docs/contest-catalog.md F7＝12/10 決定）。stayTo は含まない日（チェックアウトの最大は stayTo の前日）なので、stayTo ≦ この日
export const JUDGE_STAY_FIRST = '2027-03-22';

// 判定の事業者 POCKESTAY の3施設（ops/judge/lib.ts の JUDGE_HOTELS と同じ。ops/test/judge-lib.test.ts が一致を確かめる）。
// 負荷配信は通常の需要・セールの需要とも、この3施設には送らない（docs/contest-overview.md X8＝12/10 決定）。
// biz-05 は「今日作られた予約」を一覧の500件から数える・biz-10 は自分の作ったイベントが集計されたかを施設の処理待ちの数で見るので、
// 負荷配信の予約が混ざると判定不能になる。全チームに同じ需要のファイルを配る（施設を除くのは作るときの1回だけ）
export const JUDGE_HOTELS: readonly string[] = ['TP-SHINJUKU', 'TP-NAMBA', 'TP-NAHA'];

export function generateDemands(allHotels: HotelInfo[], g: GenOptions): Demand[] {
  // 判定の施設（POCKESTAY の3施設）は通常の需要・セールの需要のどちらにも入れない（X8）
  const hotels = allHotels.filter((h) => !JUDGE_HOTELS.includes(h.code));
  if (hotels.length === 0) throw new Error('ホテルが無い（判定の施設を除くと0）');
  for (const d of [g.stayFrom, g.stayTo, g.contestEnd]) if (!DATE_RE.test(d)) throw new Error(`日付の形が違う: ${d}`);
  if (!(daysBetween(g.contestEnd, g.stayFrom) >= 2)) throw new Error('宿泊の始まりは大会の最終日の2日後以降に（照合・取り消しが大会の後でもできるように）');
  const span = daysBetween(g.stayFrom, g.stayTo);
  if (!(span >= 4)) throw new Error('宿泊日の範囲が短すぎる（4日以上）');
  if (g.stayTo > JUDGE_STAY_FIRST) throw new Error(`宿泊日の範囲が判定の宿泊日（${JUDGE_STAY_FIRST} 泊〜）に入る: --stay-to は ${JUDGE_STAY_FIRST} まで（F7）`);
  if (!(g.count >= 1) || !(g.cancelRate >= 0 && g.cancelRate <= 1)) throw new Error('件数・取り消しの割合が正しくない');
  const r = rng(g.seed);
  const out: Demand[] = [];
  const pending: { id: string; at: number }[] = []; // 取り消し予定（何件後に取り消すか）
  let n = 0;
  const nextId = () => `${g.prefix}${String(++n).padStart(6, '0')}`;
  while (out.length < g.count) {
    const due = pending.findIndex((p) => p.at <= out.length);
    if (due >= 0) {
      const p = pending.splice(due, 1)[0]!;
      out.push({ id: nextId(), kind: 'cancel', target: p.id });
      continue;
    }
    const h = hotels[Math.floor(r() * hotels.length)]!;
    const rt = h.roomTypes[Math.floor(r() * h.roomTypes.length)]!;
    const nights = 1 + Math.floor(r() * 3);
    const checkIn = addDays(g.stayFrom, Math.floor(r() * (span - nights)));
    const d: Demand = { id: nextId(), kind: 'book', hotel: h.code, room: rt.code, checkIn, nights, guests: Math.max(1, Math.min(rt.capacity, 1 + Math.floor(r() * rt.capacity))) };
    out.push(d);
    if (r() < g.cancelRate) pending.push({ id: d.id, at: out.length + 5 + Math.floor(r() * 50) });
  }
  if (g.sale && g.sale.perItem > 0) {
    const { items, perItem, from, to } = g.sale;
    if (!Number.isInteger(perItem)) throw new Error('セールの需要の件数（対象ごと）は整数');
    if (items.length === 0) throw new Error('セールの対象が無い');
    if (items.every((it) => JUDGE_HOTELS.includes(it.hotelCode))) throw new Error('セールの対象が判定の施設（POCKESTAY の3施設）だけ。セールの需要を作れない（X8）');
    if (!(parseDbTime(from) < parseDbTime(to))) throw new Error(`セールの時刻が正しくない（時差付きの ISO で、始まり＜終わり）: ${from}〜${to}`);
    for (const it of items) {
      if (JUDGE_HOTELS.includes(it.hotelCode)) continue; // 判定の施設のセールには負荷配信から申し込まない（X8）
      const rt = hotels.find((h) => h.code === it.hotelCode)?.roomTypes.find((x) => x.code === it.roomTypeCode);
      if (!rt) throw new Error(`セールの対象の部屋がホテル一覧に無い: ${it.code}（${it.hotelCode}/${it.roomTypeCode}）`);
      if (!DATE_RE.test(it.stayDate) || !(daysBetween(g.contestEnd, it.stayDate) >= 2)) throw new Error(`セールの宿泊日は大会の最終日の2日後以降に（照合・取り消しが大会の後でもできるように）: ${it.code} ${it.stayDate}`);
      if (it.stayDate >= JUDGE_STAY_FIRST) throw new Error(`セールの宿泊日が判定の宿泊日（${JUDGE_STAY_FIRST} 泊〜）に入る（F7）: ${it.code} ${it.stayDate}`);
      for (let k = 0; k < perItem; k++) {
        out.push({ id: nextId(), kind: 'book', hotel: it.hotelCode, room: it.roomTypeCode, checkIn: it.stayDate, nights: 1, guests: Math.min(2, rt.capacity), campaignCode: it.code, notBefore: from, notAfter: to });
      }
    }
  }
  checkDemands(out);
  return out;
}

// 需要の一覧の形の確かめ（配信・照合を始める前と、作ったとき）。セールの需要は1泊・時刻は時差付きの ISO で始まり＜終わり
export function checkDemands(demands: Demand[]) {
  for (const d of demands) {
    // 判定の施設への需要がある一覧（X8 の前に作った一覧）は配信・照合しない。gen で作り直して全チームに同じものを配る
    if (d.hotel !== undefined && JUDGE_HOTELS.includes(d.hotel)) throw new Error(`需要 ${d.id} が判定の施設（${d.hotel}。POCKESTAY の3施設）に送る。判定が判定不能になるので、gen で作り直す（X8）`);
    for (const k of ['notBefore', 'notAfter'] as const) {
      if (d[k] !== undefined && Number.isNaN(parseDbTime(d[k]))) throw new Error(`需要 ${d.id} の ${k} が時差付きの ISO の時刻でない: ${d[k]}`);
    }
    if (d.notBefore !== undefined && d.notAfter !== undefined && !(parseDbTime(d.notBefore) < parseDbTime(d.notAfter))) throw new Error(`需要 ${d.id} の notBefore が notAfter より後`);
    if (d.campaignCode !== undefined) {
      if (d.kind !== 'book' || typeof d.campaignCode !== 'string' || !d.campaignCode || d.nights !== 1 || !d.hotel || !d.room || !d.checkIn) throw new Error(`需要 ${d.id} はセールの予約の形でない（予約・1泊・ホテル・部屋・宿泊日が要る）`);
    }
  }
}

export const demandsHash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);

// ---------- 運営側の台帳（1行1件・追記だけ） ----------
export type Outcome =
  | 'sent' // 送る直前に書く（この後に結果の行が無ければ、途中で止まった＝結果不明）
  | 'confirmed' // 予約ができたと返った（201、または同じキーの再送で 200）
  | 'rejected' // 業務上の正しい拒否（満室など）
  | 'unknown' // タイムアウト・通信失敗・5xx・緊急停止で中断（確定したかもしれない）
  | 'throttled' // 回数制限（429）が待っても解けなかった（API は何もしていない）
  | 'error' // それ以外の失敗（形の誤り・キーの衝突など）
  | 'busy' // 同時に送れる上限に達していて送らなかった（お客様が諦めた）
  | 'skipped' // 取り消す相手の予約が無い等で送らなかった
  | 'cancelled' // 取り消しができた（返金。照合で「既に取り消し済み」と分かった場合も）
  | 'found_existing' // 照合：結果不明だった予約を同じキーで送り直したら、確定のまま既にあった（お客様にはエラー）
  | 'found_ambiguous' // 照合：確定のまま既にあったが、前の照合の送り直しでできたのかもしれない（作成時刻が前の送り直しより後）。売上の列を分ける（12/6 GPT の指摘）
  | 'found_cancelled' // 照合：既にあったが取り消し済み（売上に入れない）
  | 'recheck_sent' // 照合：予約を同じキーで送り直す直前（この後に結果の行が無ければ、送り直しで今できたかもしれない）
  | 'late_created' // 照合：送り直したら今できた（元は確定していなかった）
  | 'late_cancel_sent' // 照合：今できた予約の取り消しを送る直前
  | 'late_cancelled' // 照合：今できた予約を取り消した
  | 'late_cancel_failed' // 照合：今できた予約の取り消しの結果が分からない（次の照合で送り直す）
  | 'late_kept' // 照合：今できた予約を --keep-late で残した（次の照合でも取り消さない）
  | 'unresolvable'; // 照合：もう確かめられない（宿泊日が過ぎた・需要の取り違え 等）

export interface Entry {
  at: string; // ISO 時刻
  contest: string;
  team: string;
  runId: string;
  demandsHash: string; // どの需要の一覧で送ったか（取り違えを止める）
  apiId?: string; // どの宛先の API へ送ったか（apiIdentity の印。同じ台帳で接続先を変えるのを止める。12/8 GPT の再レビュー⑦。前の形の台帳には無い）
  base?: string; // 送った入口（URL）。人が調べるための記録（照らし合わせには使わない）
  demandId: string;
  scoring: boolean;
  kind: 'book' | 'cancel' | 'reconcile';
  outcome: Outcome;
  status?: number;
  code?: string; // API のエラーコード（成功は ok）
  reservation?: string; // 予約番号
  createdAt?: string; // API が返した予約の作成時刻（DB の時計）。照合の見分けと、DB と運営の時計の差の実測に使う
  amount?: number; // 予約：請求額・取り消し：返金額（API の返事の値）
  ms?: number;
  sentAt?: string; // 最後に送った直前の運営の時計（ISO）。人が時計の飛びを調べるための記録（見分けには使わない。12/8）
  tries?: number; // 回数制限で送り直した回数を含む試行数
  campaign?: string; // セールの需要の予約・照合の行：申し込んだキャンペーンコード（集計の「うちセール」に使う。12/10）
  bookingProof?: BookingProof;
  targetDemandId?: string;
  originalSentAt?: string;
  completedAt?: string;
  officialDay?: OfficialDemandMeta['day'];
  revenueKind?: OfficialDemandMeta['revenueKind'];
  scheduledAt?: string;
  demandSha256?: string;
}

export interface BookingProof {
  reservationId?: string;
  status?: 'confirmed' | 'cancelled' | 'checked_in';
  committedAt?: string; // 公開 API の createdAt。DB の作成時刻であり、単独ではコミットの上限を証明しない。
  observedAt?: string; // 成功レスポンスを受けた時刻。その時点までに予約が確定済みだったことの証拠。
  hotelCode?: string;
  roomTypeName?: string;
  requestedRoomTypeName: string;
  requestedRoomTypeId: number;
  roomTypeId?: number;
  checkIn?: string;
  checkOut?: string;
  nights?: number;
  guests?: number;
  chargeYen?: string;
  campaignCode?: string | null;
  source: 'response' | 'lookup';
}

// 途中の行が壊れていたら止める（人が見る）。最後の行だけが書きかけなら、それは書いている途中で止まった跡なので読み飛ばす
export function* readLedgerRows(file: string, warn: (s: string) => void = () => {}): Generator<Entry> {
  if (!existsSync(file)) return;
  const fd = openSync(file, 'r');
  const block = Buffer.allocUnsafe(256 * 1024);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let tail: Buffer = Buffer.alloc(0);
  let line = 0;
  try {
    for (;;) {
      const n = readSync(fd, block, 0, block.length, null);
      if (!n) break;
      const bytes = tail.length ? Buffer.concat([tail, block.subarray(0, n)]) : block.subarray(0, n);
      let start = 0;
      for (;;) {
        const stop = bytes.indexOf(10, start);
        if (stop < 0) break;
        line++;
        const row = decoder.decode(bytes.subarray(start, stop));
        start = stop + 1;
        if (!row.trim()) continue;
        let entry: Entry;
        try { entry = JSON.parse(row) as Entry; }
        catch { throw new Error('台帳の ' + line + ' 行目を読めない: ' + file); }
        yield entry;
      }
      tail = Buffer.from(bytes.subarray(start));
      if (tail.length > 1024 * 1024) throw new Error('台帳の1行が大きすぎる');
    }
    if (tail.length && tail.toString('utf8').trim()) warn('台帳の最後の行が書きかけ（読み飛ばした）: ' + file);
  } finally { closeSync(fd); }
}

export function readLedger(file: string, warn: (s: string) => void = () => {}): Entry[] {
  return Array.from(readLedgerRows(file, warn));
}

// 書き始める前に、最後の書きかけの行を .corrupt に移して切り落とす（そのまま追記すると、次の正しい行までつながって壊れる）
function repairTail(file: string) {
  if (!existsSync(file)) return;
  const text = readFileSync(file, 'utf8');
  if (text === '' || text.endsWith('\n')) return;
  const cut = text.lastIndexOf('\n') + 1;
  appendFileSync(`${file}.corrupt`, `${new Date().toISOString()} ${text.slice(cut)}\n`);
  truncateSync(file, Buffer.byteLength(text.slice(0, cut)));
}

// 1行を改行まで書き切ってから戻る。書き込みは要求より少ないバイト数で戻りうる（短い書き込み）ので、残りを書き続ける。
// 0 バイト（進まない）・失敗は投げる＝呼んだ側は送らずに止まる（照合の送り直しの印が末尾の欠けたまま残ると、再開のときに切り落とされ、
// 送り直しの証跡が消える。12/8 GPT の再レビュー⑦）。書きかけで止まった行は、次に書き始めるときに repairTail が退避する。
// sync：さらにディスクに確定させてから戻る。照合の送り直しの印に使う（印が OS の停止・電源断で消えると、送り直しでできた予約を次の照合で
// 「前からあった」と決めつける。12/8 敵対的レビュー）。送り直しは少ないので費用は小さい。
// 書き方は sync かどうかで分けない（appendFileSync も中で書き切るが、試験で短い書き込みを起こせる道を1本にする）
// io は試験で短い書き込み・0 バイト・失敗を起こすためのもの（ふだんは fs.writeSync）
export const io = { writeSync: writeSync as (fd: number, buf: Uint8Array, off: number, len: number) => number, fsyncSync };
function appendLedgerRow(file: string, fd: number, e: Entry, opts: { sync?: boolean }) {
  const buf = Buffer.from(JSON.stringify(e) + '\n');
  for (let off = 0; off < buf.length; ) {
    const n = io.writeSync(fd, buf, off, buf.length - off);
    if (!(n > 0)) throw new Error(`台帳に書き切れない（${n} バイト。${off}／${buf.length} バイトまで書いた）: ${file}`);
    off += n;
  }
  if (opts.sync) io.fsyncSync(fd);
}

export function appendEntry(file: string, e: Entry, opts: { sync?: boolean } = {}) {
  const fd = openSync(file, 'a');
  try { appendLedgerRow(file, fd, e, opts); }
  finally { closeSync(fd); }
}

// 波形では、チームのロック保持中だけ同じファイルを開いておく。各行の fsync は省略しない。
function deliveryWriter(cfg: RunConfig) {
  let fd: number | undefined;
  return {
    append(entry: Entry, opts: { sync?: boolean }) {
      if (!cfg.wave) return appendEntry(cfg.ledgerFile, entry, opts);
      fd ??= openSync(cfg.ledgerFile, 'a');
      appendLedgerRow(cfg.ledgerFile, fd, entry, { sync: true });
    },
    close() { if (fd !== undefined) closeSync(fd); },
  };
}

// DB の作成時刻：時差の付いた ISO の形だけ読む。時差の無い形（"2026-12-08 10:00:05" 等）は Date.parse が運営の PC の時刻（日本時間）で読み、
// 9 時間ずれる（12/8 敵対的レビューで実測）。読めないものは NaN＝見分けでは「見分けられない」、境目には使わない（どちらも安全側）
// 形が合っても実在しない日時（2/30・24時・60秒・時差 +24:00 等）は NaN。Date.parse は 2026-02-30 を 3/2 に繰り上げて読む（12/8 GPT の再レビュー⑦）。
// 読んだ年月日時分秒を UTC で組み立て直し、元の数字と一つでも違えば実在しない。時差はその後に引く
const DB_TIME = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d+))?(?:Z|([+-])(\d\d):(\d\d))$/;
export function parseDbTime(s: string | undefined): number {
  const m = typeof s === 'string' ? DB_TIME.exec(s) : null;
  if (!m) return NaN;
  const [y, mo, d, h, mi, sec] = m.slice(1, 7).map(Number) as [number, number, number, number, number, number];
  const ms = m[7] ? Number(m[7].slice(0, 3).padEnd(3, '0')) : 0; // DB のマイクロ秒は切り捨て
  const t = new Date(Date.UTC(2000, 0, 1, h, mi, sec, ms));
  t.setUTCFullYear(y, mo - 1, d); // 0〜99 年を 1900 年代に読み替えない
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d || t.getUTCHours() !== h || t.getUTCMinutes() !== mi || t.getUTCSeconds() !== sec) return NaN;
  if (!m[8]) return t.getTime();
  const oh = Number(m[9]);
  const om = Number(m[10]);
  if (oh > 23 || om > 59) return NaN;
  return t.getTime() - (m[8] === '-' ? -1 : 1) * (oh * 60 + om) * 60_000;
}

// 同じ大会・チームの台帳に2つの配信が同時に書かない（二重に送る＝二重に数える元）。印には誰が持っているかを書く
export function takeLock(file: string, strict = false): () => void {
  const lock = `${file}.lock`;
  let fd: number;
  try {
    fd = openSync(lock, 'wx');
  } catch {
    let who = '';
    try {
      who = readFileSync(lock, 'utf8').trim();
    } catch {
      /* 読めない */
    }
    throw new Error(`この大会・チームの配信が既に動いている（${lock}${who ? `：${who}` : ''}）。動いていないなら、その印を消してから`);
  }
  writeSync(fd, `pid ${process.pid} host ${hostname()} at ${new Date().toISOString()}\n`);
  closeSync(fd);
  if (!strict) repairTail(file);
  const release = () => {
    process.off('exit', release);
    try {
      unlinkSync(lock);
    } catch {
      /* 既に無い */
    }
  };
  process.on('exit', release); // Ctrl+C 等で抜けても印を残さない（送り中だった需要は sent だけが残り、照合で確かめる）
  return release;
}

// ---------- 止める・再開する ----------
export type ControlState = 'run' | 'pause' | 'stop' | 'abort';
// 操作の印（運営側のファイル）。無い・読めないときは「止める」（明示した時だけ流す）
export function readControl(file: string): ControlState {
  try {
    const s = (JSON.parse(readFileSync(file, 'utf8')) as { state?: string }).state;
    return s === 'run' || s === 'pause' || s === 'stop' || s === 'abort' ? s : 'pause';
  } catch {
    return 'pause';
  }
}

// メンテの時間帯（日本時間 "HH:MM"〜"HH:MM"）。設定で変えられる
export interface Window {
  from: string;
  to: string;
}
const toMin = (s: string) => {
  const x = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s);
  if (!x) throw new Error(`メンテの時刻の形が違う（HH:MM）: ${s}`);
  return Number(x[1]) * 60 + Number(x[2]);
};
export function checkWindows(windows: Window[]) {
  for (const w of windows) {
    if (toMin(w.from) === toMin(w.to)) throw new Error(`メンテの時間帯の始まりと終わりが同じ: ${w.from}`);
  }
}
export function inMaintenance(now: Date, windows: Window[]): boolean {
  const jst = new Date(now.getTime() + 9 * 3_600_000);
  const m = jst.getUTCHours() * 60 + jst.getUTCMinutes();
  return windows.some((w) => {
    const a = toMin(w.from);
    const b = toMin(w.to);
    return a <= b ? m >= a && m < b : m >= a || m < b; // 日をまたぐ時間帯も
  });
}

// ---------- 1件送る ----------
export interface RunConfig {
  wave?: boolean; // 到着時刻を固定した波形。旧来の一定間隔の制御と併用しない
  waveAllDemands?: WaveInput; // 前夜までの台帳と固定入力を再照合する
  onDeliveryMetric?: (metric: DeliveryMetric) => void;
  phase?: 'production' | 'rehearsal' | 'team6-trial';
  scoringEnabled?: boolean;
  contest: string;
  team: string;
  base: string;
  runId: string;
  scoring: boolean;
  ratePerSec: number;
  maxInFlight: number;
  timeoutMs: number;
  maintenance: Window[];
  controlFile: string;
  ledgerFile: string;
  demandsHash: string;
  apiId: string; // 宛先の API の印（apiIdentity。CLI が起動のときに読む）。台帳の行に書き、台帳に書いてある印と違えば送らずに止まる
  throttleWaitMs?: number; // 回数制限（429）のとき、間を空けて送り直す最初の待ち（倍々）。既定 2000
  throttleTries?: number; // 429 で送り直す最大の回数。既定 6（合計 約2分）
  cancelPerMin?: number; // 取り消しを送る速さの上限（1チームあたり毎分）。API の取り消しの回数制限（既定 毎分20件・送信元ごと）より少なく。既定 18
  pollMs?: number;
  log?: (s: string) => void;
  transport?: HttpTransport;
  sendDeadlineMs?: number; // この時刻（Unix ms）以降は対象 API に送らない
  sendNotBeforeMs?: number;
  signal?: AbortSignal; // ランナーの異常終了・運営からの緊急停止
  syncLedger?: boolean; // 永続ストレージに各行を確定してから続行する
  officialDemands?: readonly OfficialDemandMeta[];
  officialDemandSha256?: string;
  audit?: (event: OfficialDeliveryEvent) => void; // 成功時は永続化済み。保存できなければ例外を返す。
}

// 台帳の1行の共通の部分。配信・照合・照合の取り消しの行はすべてここで作る（宛先の API の印などを書き忘れる道を作らない。12/8 GPT の再レビュー⑦）
export function ledgerRow(cfg: RunConfig, demandId: string, kind: Entry['kind'], outcome: Outcome, extra: Partial<Entry> = {}): Entry {
  return { at: new Date().toISOString(), contest: cfg.contest, team: cfg.team, runId: cfg.runId, demandsHash: cfg.demandsHash, apiId: cfg.apiId, base: cfg.base, demandId, scoring: cfg.scoring && demandId.startsWith('D'), kind, outcome, ...extra };
}

const EXPECTED_REJECT = new Set(['sold_out', 'campaign_sold_out', 'campaign_not_active', 'over_capacity', 'cancel_deadline_passed']);
const AUDIT_REASONS = new Set([
  ...EXPECTED_REJECT, 'ok', 'already_cancelled', 'past_date', 'not_found', 'invalid_input', 'idempotency_key_reused',
  'body_unreadable', 'timeout', 'aborted', 'dns_error', 'connection_error', 'network_error', 'transport_error',
  'deadline_or_abort', 'deadline_response', 'before_delivery_start', 'window_passed', 'no_target', 'no_room_type',
  'room_mapping_mismatch', 'concurrency_limit', 'run_stopped', 'runner_error', 'rate_limited', 'throttled',
  'lookup_unverified', 'unrecognized_code',
]);

const positiveYen = (v: unknown) => typeof v === 'string' && /^[1-9][0-9]*$/.test(v);
const positiveInteger = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const safeId = (v: unknown) => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(v) ? v : undefined;
const dateText = (v: unknown) => typeof v === 'string' && DATE_RE.test(v) && Number.isFinite(parseDbTime(v + 'T00:00:00Z')) ? v : undefined;
const isoText = (v: unknown) => typeof v === 'string' && Number.isFinite(parseDbTime(v)) ? v : undefined;
const safeReason = (v: unknown) => typeof v === 'string' && (AUDIT_REASONS.has(v) || /^http_[1-5][0-9]{2}$/.test(v)) ? v : 'unrecognized_code';
const scheduledMs = (m: OfficialDemandMeta) => parseDbTime(m.notBefore) + m.scheduledOffsetMs;

function officialIndex(demands: Demand[], cfg: RunConfig): Map<string, OfficialDemandMeta> | undefined {
  if (cfg.scoringEnabled !== true && cfg.officialDemands === undefined && cfg.officialDemandSha256 === undefined && cfg.audit === undefined) return;
  const trial = cfg.phase === 'team6-trial';
  const rehearsal = cfg.phase === 'rehearsal';
  const officialId = rehearsal || trial ? /^K[0-9]{6,}$/ : /^D[0-9]{6,}$/;
  // 開発期間中の参考組だけに限定した単発波形。正式配信・全組予行の条件は変えない。
  const scopeOK = trial
    ? cfg.team === 'team6' && cfg.contest === 'trial-team6-20261214' && cfg.runId === 'trial-team6-20261214-1200' &&
      cfg.scoring === false && cfg.scoringEnabled === false && cfg.wave === true && cfg.syncLedger === true &&
      cfg.sendNotBeforeMs === Date.parse('2026-12-14T12:00:00+09:00') && cfg.sendDeadlineMs === Date.parse('2026-12-14T15:00:00+09:00') &&
      /^https?:\/\/tp-team6-\d+\.ap-northeast-1\.elb\.amazonaws\.com$/.test(cfg.base) &&
      /^cognito:[a-z0-9]+$/.test(cfg.apiId) && typeof cfg.transport?.postOnce === 'function'
    : rehearsal
    ? cfg.scoringEnabled === true && cfg.scoring === false && /^rehearsal-\d{8}-\d{4}$/.test(cfg.contest) &&
      cfg.runId === 'rh-' + cfg.contest.slice('rehearsal-'.length) + '-' + cfg.team
    : (cfg.phase === undefined || cfg.phase === 'production') && cfg.scoring === true && cfg.scoringEnabled !== false &&
      !/^rehearsal-/i.test(cfg.contest);
  if (!scopeOK || !Array.isArray(cfg.officialDemands) || !/^[0-9a-f]{64}$/.test(cfg.officialDemandSha256 ?? '') ||
      typeof cfg.audit !== 'function' || !Number.isSafeInteger(cfg.sendDeadlineMs) || !Number.isSafeInteger(cfg.sendNotBeforeMs) ||
      cfg.sendNotBeforeMs! >= cfg.sendDeadlineMs!) throw new Error('正式配信には固定需要、SHA-256、実行窓、監査ログの保存先が必要です');
  const index = new Map<string, OfficialDemandMeta>();
  for (const m of cfg.officialDemands as readonly OfficialDemandMeta[]) {
    validateMeta(m, officialId);
    if (index.has(m.demandId)) throw new Error('正式需要のメタデータが不正です');
    index.set(m.demandId, m);
  }
  const seen = new Set<string>();
  for (const d of demands) {
    const m = index.get(d.id);
    if (!m || seen.has(d.id) || m.kind !== d.kind || parseDbTime(d.notBefore) !== scheduledMs(m) ||
        parseDbTime(d.notAfter) !== parseDbTime(m.notAfter)) throw new Error('固定需要と正式需要の識別子または送信窓が一致しません');
    seen.add(d.id);
    if (m.kind === 'cancel') {
      const target = m.targetDemandId === undefined ? undefined : index.get(m.targetDemandId);
      if (m.requestMode !== 'cancellation' || d.target !== m.targetDemandId || target?.kind !== 'book' ||
          scheduledMs(target) > scheduledMs(m) || d.campaignCode !== undefined) throw new Error('正式取消と元の予約需要が一致しません');
      continue;
    }
    validateBooking(m, d);
  }
  return index;
}

function validateMeta(m: OfficialDemandMeta, officialId: RegExp) {
    if (!m || typeof m.demandId !== 'string' || !officialId.test(m.demandId) ||
        ![1, 2, 3, 4].includes(m.day) || !['book', 'cancel'].includes(m.kind) || !['normal', 'sale'].includes(m.revenueKind) ||
        !Number.isSafeInteger(m.scheduledOffsetMs) || m.scheduledOffsetMs < 0 ||
        !(scheduledMs(m) < parseDbTime(m.notAfter)) || !m.inventoryPool) throw new Error('正式需要のメタデータが不正です');
}

function validateBooking(m: OfficialDemandMeta, d: Demand) {
    const mode = m.revenueKind === 'normal' ? 'normal-booking' :
      m.day === 3 ? 'public-sale-booking' : m.day === 4 ? 'scoring-sale-booking' : undefined;
    const campaign = mode === 'public-sale-booking' ? m.scoringCampaignCode : undefined;
    if (!mode || m.requestMode !== mode || !m.roomTypeName || !m.hotel || !m.room || !dateText(m.checkIn) ||
        !positiveInteger(m.nights) || !positiveInteger(m.guests) || !positiveYen(m.scoringPriceYen) ||
        !positiveYen(m.expectedChargeYen) || (m.revenueKind === 'sale' && (!safeId(m.scoringCampaignCode) || m.nights !== 1)) ||
        d.hotel !== m.hotel || d.room !== m.room || d.checkIn !== m.checkIn || d.nights !== m.nights ||
        d.guests !== m.guests || d.campaignCode !== campaign) throw new Error('正式予約の条件、請求額、セール経路または API の入力が一致しません');
}

class DeliveryAuditError extends Error {
  constructor(cause: unknown) {
    super('正式配信の監査ログを保存できません', { cause });
  }
}

class OfficialDispatchError extends Error {
  constructor(cause: unknown) {
    super('正式配信の送信処理に失敗しました', { cause });
  }
}

interface AttemptMeta {
  demand: OfficialDemandMeta;
  operation: NonNullable<OfficialDeliveryEvent['operation']>;
  onAttempt?: () => void;
  initialSendByMs?: number;
}

type EventDetails = Partial<Omit<OfficialDeliveryEvent, 'event' | 'schemaVersion' | 'timestamp' | 'contest' | 'team' | 'runId' | 'demandSha256'>>;

function audit(cfg: RunConfig, event: OfficialDeliveryEvent['event'], m?: OfficialDemandMeta, detail: EventDetails = {}) {
  if (!cfg.audit || !cfg.officialDemandSha256) return;
  try {
    const saved: unknown = cfg.audit({
      schemaVersion: 1, timestamp: new Date().toISOString(), contest: cfg.contest, team: cfg.team, runId: cfg.runId,
      demandSha256: cfg.officialDemandSha256, event, cause: 'unknown',
      ...(m && { ...(m.stage && { stage: m.stage }), demandId: m.demandId, targetDemandId: m.targetDemandId, day: m.day, revenueKind: m.revenueKind, scheduledAt: new Date(scheduledMs(m)).toISOString() }),
      ...detail,
    });
    if (saved && typeof (saved as { then?: unknown }).then === 'function') throw new Error('監査ログは同期して確定する必要があります');
  } catch (cause) {
    throw new DeliveryAuditError(cause);
  }
}

function officialEntry(cfg: RunConfig, m: OfficialDemandMeta | undefined): Partial<Entry> {
  return m ? {
    officialDay: m.day, revenueKind: m.revenueKind, scheduledAt: new Date(scheduledMs(m)).toISOString(),
    demandSha256: cfg.officialDemandSha256, targetDemandId: m.targetDemandId,
  } : {};
}

function safeEntry(extra: Partial<Entry>, m: OfficialDemandMeta | undefined): Partial<Entry> {
  if (!m) return extra;
  return {
    ...extra, reservation: safeId(extra.reservation), createdAt: isoText(extra.createdAt),
    code: extra.code === undefined ? undefined : safeReason(extra.code),
    amount: typeof extra.amount === 'number' && Number.isSafeInteger(extra.amount) && extra.amount >= 0 ? extra.amount : undefined,
  };
}

function auditOutcome(cfg: RunConfig, m: OfficialDemandMeta | undefined, outcome: Outcome, e: Partial<Entry>, reconcile = false) {
  if (!m || outcome === 'sent' || outcome === 'recheck_sent' || outcome === 'late_cancel_sent') return;
  const event = outcome === 'confirmed' ? 'reservation_confirmed'
    : outcome === 'cancelled' || outcome === 'late_cancelled' || outcome === 'found_cancelled' ? 'reservation_cancelled'
    : reconcile ? 'reconciled'
    : (outcome === 'busy' || (outcome === 'skipped' && !e.sentAt)) ? 'demand_not_sent' : 'demand_outcome';
  audit(cfg, event, m, {
    reservationId: safeId(e.reservation), outcome, reasonCode: outcome === 'busy' ? 'concurrency_limit' : e.code,
    sentAt: e.sentAt, completedAt: e.completedAt,
    cause: cfg.wave && (outcome === 'busy' || event === 'demand_not_sent' && e.code !== 'no_target') ? 'operator'
      : outcome === 'rejected' ? 'business' : 'unknown',
  });
}

type Room = HotelInfo['roomTypes'][number];
function bookingProof(rv: ReservationReply | undefined, room: Room, m: OfficialDemandMeta | undefined, source: BookingProof['source'], observedAt?: string): BookingProof | undefined {
  if (!m || !rv || typeof rv !== 'object' || !m.roomTypeName) return;
  return {
    source, reservationId: safeId(rv.code),
    status: rv.status === 'confirmed' || rv.status === 'cancelled' || rv.status === 'checked_in' ? rv.status : undefined,
    committedAt: isoText(rv.createdAt),
    observedAt: rv.status === 'confirmed' || rv.status === 'cancelled' ? isoText(observedAt) : undefined,
    hotelCode: rv.hotelCode === m.hotel ? rv.hotelCode : undefined,
    roomTypeName: rv.roomTypeName === m.roomTypeName ? rv.roomTypeName : undefined,
    requestedRoomTypeName: m.roomTypeName, requestedRoomTypeId: room.id,
    roomTypeId: positiveInteger(rv.roomTypeId) ? rv.roomTypeId : undefined,
    checkIn: dateText(rv.checkIn), checkOut: dateText(rv.checkOut),
    nights: positiveInteger(rv.nights) ? rv.nights : undefined, guests: positiveInteger(rv.guests) ? rv.guests : undefined,
    chargeYen: typeof rv.totalAmount === 'number' && Number.isSafeInteger(rv.totalAmount) && rv.totalAmount >= 0 ? String(rv.totalAmount) : undefined,
    campaignCode: rv.campaignCode === null ? null : safeId(rv.campaignCode),
  };
}

export const demandEmail = (id: string) => `${id.toLowerCase()}@demand.example.com`;
// 申し込みキー：同じ大会・チーム・需要なら必ず同じ（再送しても API が同じ予約を返す＝二重にならない）
export const idemKey = (contest: string, team: string, id: string) => `tp-${createHash('sha256').update(`${contest}/${team}/${id}`).digest('hex').slice(0, 40)}`;

export function bookBody(d: Demand, roomTypeId: number) {
  return {
    roomTypeId,
    checkIn: d.checkIn,
    checkOut: addDays(d.checkIn!, d.nights!),
    guests: d.guests,
    name: `需要 ${d.id}`,
    email: demandEmail(d.id),
    phone: '090-0000-0000',
    // セールの需要だけ付ける（通常の予約の中身は前と同じ＝前の台帳の申し込みキーと食い違わない）
    ...(d.campaignCode ? { campaignCode: d.campaignCode } : {}),
  };
}

// AWS 中央ランナーは、この仕様を確認できたライブラリにだけ k6 送信を渡す。
export const CONTEST_TRANSPORT_CONTRACT = 'contest-http-v1';
// 正式配信は、固定需要の検証・監査まで備えたライブラリにだけ委ねる。
export const CONTEST_OFFICIAL_DELIVERY_CONTRACT = 'contest-official-v1';

export interface TransportRequest {
  base: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
  timeoutMs: number;
  deadlineMs: number;
  notBeforeMs?: number; // 送信許可を出せる最初の時刻
  sendByMs?: number; // 初回要求の送信締切。応答・照合の締切とは異なる
  initialDemand?: boolean; // 同じキーの再照合を新規需要に数えない
  signal?: AbortSignal;
  demandId?: string;
  attempt?: number;
  requestId?: string;
}

interface ReservationReply {
  code?: string;
  totalAmount?: number;
  status?: string;
  createdAt?: string;
  hotelCode?: string;
  roomTypeName?: string;
  roomTypeId?: number;
  checkIn?: string;
  checkOut?: string;
  nights?: number;
  guests?: number;
  campaignCode?: string | null;
}

export interface TransportReply {
  status: number;
  code: string;
  body: { reservation?: ReservationReply; error?: { code?: string } } | null;
  ms: number;
  sentAt?: string; // 送る直前の壁時計（429 で送り直したときは最後の1回）
  completedAt?: string;
  requestId?: string;
}

export interface HttpTransport {
  postOnce(request: TransportRequest): Promise<TransportReply>;
}

interface Reply extends TransportReply {
  tries: number;
  originalSentAt?: string;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((r) => {
    if (signal?.aborted) return r();
    const finish = () => {
      clearTimeout(t);
      signal?.removeEventListener('abort', finish);
      r();
    };
    const t = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });

function sendDeadline(cfg: RunConfig, deadlineMs = Number.MAX_SAFE_INTEGER) {
  if (cfg.sendDeadlineMs !== undefined && !Number.isSafeInteger(cfg.sendDeadlineMs)) throw new Error('送信期限は Unix ミリ秒の整数で指定する');
  return Math.min(cfg.sendDeadlineMs ?? Number.MAX_SAFE_INTEGER, deadlineMs);
}

function combineSignals(signal: AbortSignal | undefined, other: AbortSignal | undefined) {
  return signal && other && signal !== other ? AbortSignal.any([signal, other]) : (signal ?? other);
}

interface RequestBounds {
  deadlineMs?: number;
  signal?: AbortSignal;
  audit?: RunConfig;
}

function boundedReadSignal(timeoutMs: number, bounds: RequestBounds) {
  const remaining = (bounds.deadlineMs ?? Number.MAX_SAFE_INTEGER) - Date.now();
  if (remaining <= 0 || bounds.signal?.aborted) throw new Error('送信期限または停止指示のため、対象 API を読み取らない');
  return combineSignals(bounds.signal, AbortSignal.timeout(Math.min(remaining, timeoutMs)));
}

async function sleepBeforeSend(ms: number, deadlineMs: number, signal?: AbortSignal, precise = false) {
  const wakeAt = Math.min(Date.now() + Math.ceil(ms), deadlineMs);
  const tick = precise ? (process.platform === 'win32' ? 16 : 1) : 0;
  // タイマーが時計より先に進んでも、再送や取消の間隔を縮めない。
  for (let wait = wakeAt - Date.now(); wait > 0 && !signal?.aborted; wait = wakeAt - Date.now()) {
    // 高レートの波形の到着直前だけイベントループに譲る。粗いOSタイマーで次の到着をまたがない。
    if (wait <= tick) await new Promise<void>(resolve => setImmediate(resolve));
    else await sleep(wait - tick, signal);
  }
}

const notSent = (): TransportReply => ({ status: 0, code: 'deadline_or_abort', body: null, ms: 0 });
const wasNotSent = (r: TransportReply) => r.status === 0 && r.code === 'deadline_or_abort' && r.sentAt === undefined;

async function postOnce(base: string, path: string, json: unknown, headers: Record<string, string>, timeoutMs: number, signal?: AbortSignal, deadlineMs?: number): Promise<TransportReply> {
  const t0 = performance.now();
  let sentAt: string | undefined;
  try {
    const sig = combineSignals(signal, AbortSignal.timeout(timeoutMs));
    const payload = JSON.stringify(json);
    if (sig?.aborted || (deadlineMs !== undefined && Date.now() >= deadlineMs)) return notSent();
    sentAt = new Date().toISOString();
    const res = await fetch(base + path, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: payload, signal: sig,
      ...(deadlineMs !== undefined ? { redirect: 'error' } : {}),
    });
    const body = (await res.json().catch(() => null)) as TransportReply['body'];
    // 成功の状態だけ届いて本文が切れた（読めない）ときは body_unreadable。classify が結果不明にする（台帳 L-44）
    const code = res.ok ? (body ? 'ok' : 'body_unreadable') : (body?.error?.code ?? `http_${res.status}`);
    return { status: res.status, code, body, ms: performance.now() - t0, sentAt, completedAt: new Date().toISOString() };
  } catch (err) {
    const name = (err as Error).name;
    const cause = (err as { cause?: { code?: string } })?.cause?.code;
    const code = name === 'TimeoutError' ? 'timeout' : name === 'AbortError' ? 'aborted' :
      cause === 'ENOTFOUND' || cause === 'EAI_AGAIN' ? 'dns_error' :
      cause === 'ECONNREFUSED' || cause === 'ECONNRESET' ? 'connection_error' : 'network_error';
    return { status: 0, code, body: null, ms: performance.now() - t0, sentAt, completedAt: new Date().toISOString() };
  }
}

async function dispatchOnce(cfg: RunConfig, path: string, body: unknown, headers: Record<string, string>, signal: AbortSignal | undefined, deadlineMs: number, meta?: AttemptMeta, attempt = 1): Promise<TransportReply> {
  const earliest = Math.max(cfg.sendNotBeforeMs ?? Number.MIN_SAFE_INTEGER,
    meta && meta.operation !== 'lookup' ? scheduledMs(meta.demand) : Number.MIN_SAFE_INTEGER);
  const initial = attempt === 1 && !!meta?.initialSendByMs;
  const sendByMs = initial ? Math.min(deadlineMs, meta!.initialSendByMs!) : deadlineMs;
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0 || signal?.aborted) return notSent();
  if (Date.now() < earliest || Date.now() >= sendByMs) return notSent();
  if (!meta) {
    const timeoutMs = Math.min(cfg.timeoutMs, remaining);
    if (cfg.transport) return cfg.transport.postOnce({ base: cfg.base, path, body, headers, timeoutMs, deadlineMs, signal });
    return postOnce(cfg.base, path, body, headers, timeoutMs, signal, deadlineMs < Number.MAX_SAFE_INTEGER ? deadlineMs : undefined);
  }
  const requestId = randomUUID();
  const details = { requestId, operation: meta.operation, retryCount: attempt - 1 };
  if (attempt > 1) audit(cfg, 'retry', meta.demand, details);
  audit(cfg, 'request_started', meta.demand, details);
  const now = Date.now();
  const timeoutMs = Math.floor(Math.min(cfg.timeoutMs, deadlineMs - now));
  if (now < earliest || now >= sendByMs || timeoutMs < 1 || signal?.aborted ||
      (cfg.wave && readControl(cfg.controlFile) === 'abort')) {
    audit(cfg, 'request_finished', meta.demand, { ...details, reasonCode: 'deadline_or_abort', outcome: 'notSent' });
    return notSent();
  }
  meta.onAttempt?.();
  const bounded = combineSignals(signal, AbortSignal.timeout(timeoutMs));
  let result: TransportReply;
  try {
    result = cfg.transport
      ? await cfg.transport.postOnce({ base: cfg.base, path, body, headers, timeoutMs, deadlineMs, signal: bounded, demandId: meta.demand.demandId, requestId, attempt,
          ...(cfg.wave && { sendByMs, notBeforeMs: earliest, initialDemand: initial }) })
      : await postOnce(cfg.base, path, body, headers, timeoutMs, bounded, sendByMs);
  } catch (cause) {
    if (cfg.wave) {
      deliveryMetric(cfg, meta.demand, 'worker_unavailable');
      deliveryMetric(cfg, meta.demand, 'uncertain_results');
    }
    audit(cfg, 'request_finished', meta.demand, { ...details, reasonCode: 'transport_error', outcome: 'unknown' });
    throw new OfficialDispatchError(cause);
  }
  const receivedAt = Date.now();
  const sentAt = isoText(result.sentAt);
  const completedAt = isoText(result.completedAt) ?? new Date(receivedAt).toISOString();
  const observedCompletion = parseDbTime(completedAt);
  const late = observedCompletion >= deadlineMs || (sentAt !== undefined && parseDbTime(sentAt) >= deadlineMs);
  const httpStatus = Number.isInteger(result.status) && result.status >= 100 && result.status <= 599 ? result.status : undefined;
  const reasonCode = late ? 'deadline_response' : safeReason(result.code);
  if (cfg.wave) {
    if (sentAt && (parseDbTime(sentAt) >= sendByMs || parseDbTime(sentAt) < earliest)) {
      deliveryMetric(cfg, meta.demand, 'after_cutoff_sends');
      audit(cfg, 'request_finished', meta.demand, { ...details, sentAt, completedAt, reasonCode: 'window_passed', outcome: 'unknown', cause: 'operator' });
      throw new OfficialDispatchError('ワーカーが送信許可の時刻外に要求を送った');
    }
    if (initial && sentAt) deliveryMetric(cfg, meta.demand, 'dispatched_demands');
    if (result.code === 'timeout') deliveryMetric(cfg, meta.demand, 'target_timeout');
    if (httpStatus === 429) deliveryMetric(cfg, meta.demand, 'target_http_429');
    if (httpStatus !== undefined && httpStatus >= 500) deliveryMetric(cfg, meta.demand, 'target_http_5xx');
    if (reasonCode === 'sold_out' || reasonCode === 'campaign_sold_out') deliveryMetric(cfg, meta.demand, 'sold_out');
  }
  audit(cfg, 'request_finished', meta.demand, {
    ...details, sentAt, completedAt, httpStatus,
    durationMs: Number.isFinite(result.ms) && result.ms >= 0 ? Math.round(result.ms) : undefined,
    reasonCode, outcome: late || httpStatus === undefined ? (wasNotSent(result) ? 'notSent' : 'unknown') : 'response',
    cause: !late && EXPECTED_REJECT.has(reasonCode) ? 'business' : 'unknown',
  });
  return { ...result, status: late ? 0 : (httpStatus ?? 0), code: reasonCode, sentAt, completedAt, requestId };
}

// 回数制限（429）は API が何もしていない＝同じ中身で送り直してよい。間を空けて送り直し、解けなければ throttled
async function post(cfg: RunConfig, path: string, json: unknown, headers: Record<string, string>, signal?: AbortSignal, demandDeadlineMs?: number, meta?: AttemptMeta): Promise<Reply> {
  const wait = cfg.throttleWaitMs ?? 2000;
  const max = cfg.throttleTries ?? 6;
  const deadlineMs = sendDeadline(cfg, demandDeadlineMs);
  let prior: Reply | undefined;
  let originalSentAt: string | undefined;
  for (let i = 0; ; i++) {
    const r = await dispatchOnce(cfg, path, json, headers, signal, deadlineMs, meta, i + 1);
    if (wasNotSent(r)) return prior ?? { ...r, tries: i };
    originalSentAt ??= r.sentAt;
    const reply = { ...r, tries: i + 1, originalSentAt };
    if (r.status !== 429 || i >= max || signal?.aborted) return reply;
    prior = reply;
    // 待ちにばらつきを入れる（待っていた送り直しが同じ瞬間にそろうと、回数制限の枠をまた使い切る）。需要の中身は変えない
    await sleepBeforeSend(wait * 2 ** i * (0.5 + Math.random()), deadlineMs, signal);
  }
}

// ---------- 取り消しの速さの上限を、同じ機械の中のプロセスで分け合う（12/7 GPT の再レビュー） ----------
// API の取り消し（と照会）の回数制限は送信元ごとに毎分 20 件。採点用と確認用を同じ機械から同じチームへ同時に流すと、
// それぞれの cancelPerMin は守っても合計で超えうる。起動のときに、同じチームへ流している生きているプロセスの申告を足し、
// 自分の分を足して CANCEL_BUDGET_PER_MIN を超えるなら起動しない。申告は一時フォルダに1プロセス1ファイル（抜けるときに消す。
// 落ちて残った申告は、そのプロセスが生きていなければ消して数えない）。同時に起動して両方が先に書いた場合は、書いた後に数え直して両方とも止まる側に倒す
export const CANCEL_BUDGET_PER_MIN = 18;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};
// 宛先の API の印：AWS では /api/auth-config が返すログインのクライアント ID（環境ごとに違う。秘密ではない）。
// 入口の名前が違っても、同じ API なら同じ印になる。手元の開発用（mode dev）は印が無いので、ホスト名とポートで代える（手元は1つしか立てない）。
// 読めないときは起動しない（宛先が分からないまま枠を数えない）
type AuthConfigReply = { mode?: string; clientId?: unknown } | null;
async function readAuthConfig(base: string, bounds: RequestBounds = {}): Promise<AuthConfigReply> {
  try {
    // 転送（3xx）は追わない：転送先の API の返事を、転送元の宛先の印にしてしまう（12/8 GPT の再レビュー⑥）。転送されたら印を読めない＝起動しない
    const res = await fetch(`${base}/api/auth-config`, { redirect: 'manual', signal: boundedReadSignal(HOTELS_MIN_TIMEOUT_MS, bounds) });
    return res.status === 200 ? ((await res.json()) as AuthConfigReply) : null;
  } catch {
    return null;
  }
}
// read は試験で離れた宛先の返事を作るためのもの（ふだんは渡さない）
export async function apiIdentity(base: string, read: (base: string, bounds?: RequestBounds) => Promise<AuthConfigReply> = readAuthConfig, bounds?: RequestBounds): Promise<string> {
  const b = await read(base, bounds);
  // クライアント ID はアプリの設定の確かめ（app/api/src/config.ts）と同じ形だけ受け取る（空白や空の ID で別の枠にならない。12/8 GPT の再レビュー⑤）
  if (b?.mode === 'cognito' && typeof b.clientId === 'string' && /^[0-9a-z]+$/.test(b.clientId)) return `cognito:${b.clientId}`;
  // 開発用（印が無い）は、この機械の中の API（localhost・127.x・::1）だけ。離れた宛先が dev を名乗ると、同じ API に別の名前で届いても見分けられない
  // localhost・127.0.0.1・::1 は同じ機械の同じ API なので、ポートだけで同じ枠にする（別名で呼んで二重に数えない。12/8 敵対的レビュー）
  if (b?.mode === 'dev' && isLoopback(base)) return `host:loopback:${paceHost(base).split(':').pop()}`;
  throw new Error(`宛先の API の印を読めない（${base}/api/auth-config。転送〔3xx〕されたときも含む。https の宛先なら https で指定し直す）。宛先が分からないまま取り消しの枠を数えないので、起動しない`);
}
export function isLoopback(base: string): boolean {
  try {
    const h = new URL(base).hostname.toLowerCase();
    return h === 'localhost' || h === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
  } catch {
    return false;
  }
}
// 申告の宛先：ホスト名（小文字）とポート。URL として読めなければ、そのままの文字列
export function paceHost(base: string): string {
  try {
    const u = new URL(base);
    return `${u.hostname.toLowerCase()}:${u.port || (u.protocol === 'https:' ? '443' : '80')}`;
  } catch {
    return base;
  }
}
// 同じ枠に数えるのは「チームの名前が同じ」か「宛先の API が同じ」申告。宛先の API は、API 自身が返す環境の印（apiIdentity）で見分ける。
// ホスト名で見分けると、同じ API に別の入口名（ALB の名前と独自ドメイン 等）で届くとき、チームの名前も変えれば枠をすり抜ける（12/8 GPT の再レビュー④）。
// チームの名前だけだと、同じ宛先にチームの名前を変えて流すとすり抜ける（12/7 GPT の再レビュー③）
// 申告は書きかけを読まれないよう、一時の名前で書いてから名前を変える（.tmp は読まない）。形が壊れた申告は、数えずに通すと合計が NaN になって
// 上限の比較を素通りするので、起動を止めて人に見せる（12/7 GPT の再レビュー③）
type PaceDecl = { pid: number; perMin: number; team: string; id: string; at: string };
const validDecl = (e: unknown): e is PaceDecl => {
  const d = e as PaceDecl;
  return !!d && Number.isInteger(d.pid) && d.pid > 0 && Number.isFinite(d.perMin) && d.perMin > 0 && typeof d.team === 'string' && typeof d.id === 'string' && d.id.length > 0;
};
export function reserveCancelPace(base: string, team: string, perMin: number, opts: { dir?: string; limit?: number; id?: string; afterCheck?: () => void } = {}): () => void {
  const dir = opts.dir ?? join(tmpdir(), 'travel-pulse-cancel-pace');
  const limit = opts.limit ?? CANCEL_BUDGET_PER_MIN;
  const id = opts.id ?? `host:${paceHost(base)}`;
  mkdirSync(dir, { recursive: true });
  const mine = join(dir, `pace-${process.pid}-${randomUUID().slice(0, 8)}.json`);
  const others = () => {
    let sum = 0;
    const who: string[] = [];
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.json') || join(dir, f) === mine) continue;
      let text: string;
      try {
        text = readFileSync(join(dir, f), 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue; // 一覧を読んだ後に、持ち主が抜けた・ほかの起動が掃除した（12/7 敵対的レビュー）
        throw err;
      }
      let e: unknown;
      try {
        e = JSON.parse(text);
      } catch {
        e = undefined;
      }
      // 生きているかを先に見る：前の版の申告（host が無い）や壊れた申告でも、持ち主が死んでいれば消して数えない（12/7 敵対的レビュー）
      const pid = (e as { pid?: unknown } | undefined)?.pid;
      if (Number.isInteger(pid) && (pid as number) > 0 && !alive(pid as number)) {
        try {
          unlinkSync(join(dir, f));
        } catch {
          /* 既に無い */
        }
        continue;
      }
      if (!validDecl(e)) throw new Error(`取り消しの速さの申告が壊れている：${join(dir, f)}（動いている配信・照合が無いことを確かめてから消す）`);
      if (e.team !== team && e.id !== id) continue;
      sum += e.perMin;
      who.push(`pid ${e.pid}・${e.team}・${e.id}・毎分 ${e.perMin}・${join(dir, f)}`);
    }
    return { sum, who };
  };
  const tooMany = (o: { sum: number; who: string[] }) =>
    new Error(`取り消しの速さの合計が上限を超える：同じチーム（${team}）か同じ宛先の API（${id}・今の入口 ${base}）へ流しているプロセス（${o.who.join('、')}）＋この回の毎分 ${perMin} ＞ ${limit}。cancelPerMin を減らすか、先のプロセスを止めてから`);
  const before = others();
  if (before.sum + perMin > limit) throw tooMany(before);
  opts.afterCheck?.(); // 検査用：最初の数えと公開の間に、ほかの起動をはさむ
  const decl: PaceDecl = { pid: process.pid, team, id, perMin, at: new Date().toISOString() };
  writeFileSync(`${mine}.tmp`, JSON.stringify(decl));
  renameSync(`${mine}.tmp`, mine);
  const release = () => {
    process.off('exit', release);
    try {
      unlinkSync(mine);
    } catch {
      /* 既に無い */
    }
  };
  process.on('exit', release);
  let after: { sum: number; who: string[] };
  try {
    after = others();
  } catch (e) {
    release();
    throw e;
  }
  if (after.sum + perMin > limit) {
    release();
    throw tooMany(after);
  }
  return release;
}

// 取り消しを1列に並べ、cancelPerMin より速く送らない（配信と照合で同じものを使う。API の取り消しの回数制限に当たらないように）
interface CancelLane { last: number; chain: Promise<unknown> }
const teamCancelLanes = new Map<string, CancelLane>();
export function cancelSender(cfg: RunConfig, signal?: AbortSignal) {
  const limit = cfg.cancelPerMin ?? CANCEL_BUDGET_PER_MIN;
  if (cfg.wave && (!positiveInteger(limit) || limit > CANCEL_BUDGET_PER_MIN)) throw new Error('取消の承認上限は毎分18件まで');
  const gap = Math.ceil(60_000 / limit);
  const laneKey = cfg.team;
  const lane: CancelLane = (cfg.wave && teamCancelLanes.get(laneKey)) || { last: Date.now(), chain: Promise.resolve() };
  if (cfg.wave) teamCancelLanes.set(laneKey, lane);
  // 始めた直後も1つ分あける（落ちてすぐ起動し直したとき、前のプロセスが直前に送った分と続けて送らないため。12/6 GPT の指摘）
  return (code: string, email: string, demandDeadlineMs?: number, meta?: AttemptMeta): Promise<Reply> => {
    // 429 の後の送り直しも、1回ごとに間隔を守る（post の送り直しは間隔の外だった。12/7 GPT の再レビュー）。送り直しを待つ間は列の後ろも待つ
    const job = lane.chain.then(async (): Promise<Reply> => {
      const throttleWait = cfg.throttleWaitMs ?? 2000;
      const max = cfg.throttleTries ?? 6;
      const deadlineMs = sendDeadline(cfg, demandDeadlineMs);
      let prior: Reply | undefined;
      let originalSentAt: string | undefined;
      for (let i = 0; ; i++) {
        const sendByMs = i === 0 ? Math.min(deadlineMs, meta?.initialSendByMs ?? deadlineMs) : deadlineMs;
        await sleepBeforeSend(lane.last + gap - Date.now(), sendByMs, signal);
        if (Date.now() >= sendByMs) return prior ?? { ...notSent(), tries: i };
        if (signal?.aborted) return prior ?? { ...notSent(), code: cfg.transport ? 'deadline_or_abort' : 'aborted', tries: i };
        lane.last = Date.now();
        const r = await dispatchOnce(cfg, '/api/reservations/cancel', { code, email }, {}, signal, deadlineMs, meta, i + 1);
        if (wasNotSent(r)) return prior ?? { ...r, tries: i };
        // k6 は実際に送った時刻を返す。手元の fetch ではソケットの待ち時間を観測できないため、応答後から次の間隔を取る。
        const sentAt = cfg.transport ? Date.parse(r.sentAt ?? '') : Number.NaN;
        lane.last = Math.max(lane.last, Number.isFinite(sentAt) ? sentAt : Date.now());
        originalSentAt ??= r.sentAt;
        const reply = { ...r, tries: i + 1, originalSentAt };
        if (r.status !== 429 || i >= max || signal?.aborted) return reply;
        prior = reply;
        await sleepBeforeSend(throttleWait * 2 ** i * (0.5 + Math.random()), deadlineMs, signal);
      }
    });
    lane.chain = job.catch(() => undefined);
    return job;
  };
}

function classify(r: Reply): Outcome {
  if ((r.status === 201 || r.status === 200) && r.body?.reservation?.code) return 'confirmed';
  // 成功（2xx）なのに本文が読めない・予約が無い：API は予約・取り消しをしたかもしれない。error にすると照合から外れ、
  // 成立した予約が台帳の売上から漏れる。結果不明にして照合で確かめる（12/7 GPT の再レビュー・台帳 L-44）
  if (r.status >= 200 && r.status < 300) return 'unknown';
  if (r.status === 0 || r.status >= 500) return 'unknown';
  if (r.status === 429) return 'throttled';
  if (EXPECTED_REJECT.has(r.code)) return 'rejected';
  return 'error';
}

// 取り消しの返事：200 で「送った予約番号・取り消し済み」が読める、または「既に取り消し済み」（409 already_cancelled＝前の取り消しが確定していた）は取り消しができた。
// 200 でも予約番号・状態が読めない（{"reservation":{}} など）は、取り消したと言い切れないので結果不明にして照合で送り直す。
// 4xx でエラーの種類（code）が読めない（本文が切れた）ときも、already_cancelled（＝できていた）か期限切れ（＝できない）か分からないので結果不明（12/7 GPT の再レビュー③）
function classifyCancel(r: Reply, code: string): Outcome {
  const rv = r.body?.reservation;
  if (r.status === 200 && rv?.code === code && rv.status === 'cancelled') return 'cancelled';
  if (r.status === 409 && r.code === 'already_cancelled') return 'cancelled';
  if (r.status >= 200 && r.status < 300) return 'unknown';
  // postOnce は本文が読めない 4xx の code を http_<状態> で埋めるので、本文のエラーの種類そのものを見る
  if (r.status >= 400 && r.status < 500 && r.status !== 429 && !(r.body as { error?: { code?: string } } | null)?.error?.code) return 'unknown';
  return classify(r);
}

// ホテル一覧は配信の準備（お客様の申し込みではない）なので、お客様の待ち時間（timeoutSec）が短くても少なくとも10秒待つ
// （12/6 team2 で、待ち時間 0.05 秒の回がホテル一覧の時間切れで1件も送らずに落ちた）
export const HOTELS_MIN_TIMEOUT_MS = 10_000;
export async function fetchHotels(base: string, timeoutMs: number, opts: RequestBounds = {}): Promise<HotelInfo[]> {
  const detail = { operation: 'hotelCatalog' as const, requestId: opts.audit ? randomUUID() : undefined, retryCount: 0 };
  if (opts.audit) audit(opts.audit, 'request_started', undefined, detail);
  let sentAt: string | undefined;
  let status: number | undefined;
  const t0 = performance.now();
  try {
    const signal = boundedReadSignal(Math.max(timeoutMs, HOTELS_MIN_TIMEOUT_MS), opts);
    sentAt = new Date().toISOString();
    const res = await fetch(`${base}/api/hotels`, { signal, ...(opts.deadlineMs !== undefined ? { redirect: 'error' } : {}) });
    status = res.status;
    if (res.status !== 200) throw new Error(`ホテル一覧が取れない（${res.status}）`);
    const { hotels } = (await res.json()) as { hotels: HotelInfo[] };
    if (opts.audit) audit(opts.audit, 'request_finished', undefined, {
      ...detail, sentAt, completedAt: new Date().toISOString(), httpStatus: status, durationMs: Math.round(performance.now() - t0), outcome: 'response', reasonCode: 'ok',
    });
    return hotels;
  } catch (error) {
    if (opts.audit && !(error instanceof DeliveryAuditError)) audit(opts.audit, 'request_finished', undefined, {
      ...detail, sentAt, completedAt: new Date().toISOString(), httpStatus: status,
      durationMs: Math.round(performance.now() - t0), outcome: sentAt ? 'unknown' : 'notSent',
      reasonCode: status && status !== 200 ? `http_${status}` : sentAt ? 'network_error' : 'deadline_or_abort',
    });
    throw error;
  }
}

// タイムセール（GET /api/sale）：期間と対象。無ければ止める（セールの需要を作れない）
// 期間は period（日本時間の壁時計の文字。終わりは「この分まで」）から読む。startsAt・endsAt は使わない：
// 期間を日本時間の壁時計（timestamp 列）で持ち、UTC のサーバーでは9時間ずれた時刻が返る（仕込み sale-clock。12/10 手元の Docker で実測）
const JST_MIN = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2})$/;
export function salePeriodToIso(start: string, end: string): { from: string; to: string } {
  const a = JST_MIN.exec(start);
  const b = JST_MIN.exec(end);
  if (!a || !b) throw new Error(`タイムセールの期間の文字が読めない（YYYY-MM-DD HH:MM）: ${start}〜${end}`);
  const from = new Date(`${a[1]}T${a[2]}:00+09:00`);
  const to = new Date(new Date(`${b[1]}T${b[2]}:00+09:00`).getTime() + 60_000); // 終わりの分の終わりまで
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || !(from < to)) throw new Error(`タイムセールの期間が正しくない: ${start}〜${end}`);
  return { from: from.toISOString(), to: to.toISOString() };
}
export async function fetchSale(base: string): Promise<{ code: string; from: string; to: string; items: SaleItemLite[] }> {
  const res = await fetch(`${base}/api/sale`, { signal: AbortSignal.timeout(HOTELS_MIN_TIMEOUT_MS) });
  if (res.status !== 200) throw new Error(`タイムセールが取れない（${res.status}）`);
  const s = ((await res.json()) as { sale: { code: string; period?: { start: string; end: string }; items: SaleItemLite[] } | null }).sale;
  if (!s || !Array.isArray(s.items) || s.items.length === 0) throw new Error('タイムセールが無い・対象が無い（/api/sale）');
  if (!s.period) throw new Error('タイムセールの期間の文字（period）が無い（/api/sale）');
  return { code: s.code, ...salePeriodToIso(s.period.start, s.period.end), items: s.items.map((i) => ({ code: i.code, hotelCode: i.hotelCode, roomTypeCode: i.roomTypeCode, stayDate: i.stayDate })) };
}

function roomIndex(hotels: HotelInfo[], strict = false) {
  const m = new Map<string, Room>();
  for (const h of hotels) for (const rt of h.roomTypes) {
    const key = `${h.code}/${rt.code}`;
    if (strict && m.has(key)) throw new Error('正式予約のホテル・部屋コードが重複しています');
    m.set(key, rt);
  }
  return m;
}

function* readDeliveryLedger(cfg: RunConfig, official: Map<string, OfficialDemandMeta> | undefined, log: (s: string) => void, wave?: WaveMemory) {
  const warn = official ? () => { throw new Error('正式台帳の末尾が破損しています'); } : log;
  for (const e of readLedgerRows(cfg.ledgerFile, warn)) {
    if (official && (e?.contest !== cfg.contest || e.team !== cfg.team || e.scoring !== cfg.scoring ||
        e.demandSha256 !== cfg.officialDemandSha256 || !(wave ?? official).has(e.demandId))) {
      throw new Error('正式台帳と固定需要の識別情報が一致しません');
    }
    yield e;
  }
}

// ---------- 台帳から今の状態を読む ----------
// 予約の需要の状態：最後の「結果」の行（sent・late_cancel_sent も「送りかけ」として残す）
export interface DemandState {
  sent: boolean; // 一度でも送った（busy・skipped を含む）。再開のとき送り直さない
  book?: Entry; // 予約・照合の最後の行（sent を含む）
  cancel?: Entry; // 取り消しの需要の最後の行（sent を含む）
  reservation?: string; // 予約番号（確定・既にあった・今できた）
  runOfBook?: string; // 予約を送った実行 ID（照合の結果を元の営業回に戻すため）
  late: boolean; // 照合で今できた予約がある
  // 返事が来なかった（または途中で落ちた）照合の送り直しのうち最初のもの。mark はその印より前に台帳へ書いた「今できた予約（201）」の作成時刻の最大
  // （DB の時計・ミリ秒）。これより前に作られた予約は、送り直しより前からあった。201 が1つも無ければ mark は無い（見分けられない）
  recheck?: { mark?: number };
  recheckCreated?: boolean; // 照合の送り直しに 201（今できた）が返ったが本文が読めず、予約番号が分からなかった。次の照合で見つけたら「今できた予約」として扱う（台帳 L-44）
}

const isSuccess = (status: number | undefined) => status !== undefined && status >= 200 && status < 300;

// apiId：今の宛先の API の印。台帳の行の印と違えば止める（古い DB の 201 の作成時刻を、新しい DB の照合の境目に使うと、
// 新しい DB で照合の送り直しでできた予約を隠れ確定に入れる。12/8 GPT の再レビュー⑦）。印の無い前の形の行も止める（どの DB の 201 か分からない）
export function ledgerState(entries: Iterable<Entry>, contest: string, team: string, hash: string, apiId: string) {
  // 固定版と既存の集計呼出元は同期 API を保つ。
  const scan = ledgerStateSteps(entries, contest, team, hash, apiId);
  let step = scan.next();
  while (!step.done) step = scan.next();
  return step.value;
}

// k6 が稼働中の累積台帳の再読では /claim と /result に応答できるようにする。
// 夜をまたぐ照合の印と未決着の状態は、読取りを中断しても同じものを使う。
async function waveLedgerState(entries: Iterable<Entry>, cfg: RunConfig, wave: WaveMemory) {
  const scan = ledgerStateSteps(entries, cfg.contest, cfg.team, cfg.demandsHash, cfg.apiId, wave);
  let step = scan.next();
  while (!step.done) {
    await new Promise<void>(resolve => setImmediate(resolve));
    if (cfg.signal?.aborted || Date.now() >= cfg.sendDeadlineMs!) {
      scan.return(new Map()); // 途中で閉じた場合も台帳の読取りファイルを閉じる。
      return;
    }
    step = scan.next();
  }
  return step.value;
}

function* ledgerStateSteps(entries: Iterable<Entry>, contest: string, team: string, hash: string, apiId: string, compact?: WaveMemory) {
  let batch = 0;
  let until = performance.now() + 20;
  const yieldDue = () => ++batch >= 1024 || ((batch & 31) === 0 && performance.now() >= until);
  const resume = () => { batch = 0; until = performance.now() + 20; };
  const m = new Map<string, DemandState>();
  const get = (id: string) => m.get(id) ?? m.set(id, { sent: false, late: false }).get(id)!;
  const pending = new Map<string, { mark?: number }>(); // 送り直しの印の後、まだ返事の行が無い需要 → 印の時点の mark
  let mark: number | undefined; // ここまでに台帳へ書いた 201 の作成時刻の最大（DB の時計）
  for (const e of entries) {
    if (compact && yieldDue()) { yield; resume(); }
    if (e.contest !== contest || e.team !== team) continue;
    if (!e.demandsHash) throw new Error(`この台帳は前の形（需要の一覧のハッシュが無い）。新しい台帳（別の大会名）で始める`);
    if (e.demandsHash !== hash) throw new Error(`この台帳は別の需要の一覧（${e.demandsHash}）で送られている。今の一覧は ${hash}。需要のファイルを取り違えていないか確かめる`);
    if (!e.apiId) throw new Error(`この台帳は前の形（宛先の API の印が無い）。新しい台帳（別の大会名）で始める（集計 tally はそのまま読める）`);
    if (e.apiId !== apiId) throw new Error(`宛先の API が違う：この台帳は別の宛先の API（${e.apiId}${e.base ? `・入口 ${e.base}` : ''}）へ送られている。今の宛先の API は ${apiId}。接続先（--base）を取り違えていないか確かめる（別の環境へ流すなら新しい台帳〔別の大会名〕で）`);
    const s = get(e.demandId);
    // 結果不明の予約は直前の状態を1バイトに縮める。後続の照合行でも送信済みを引き継ぐ。
    if (compact && e.kind === 'reconcile' && compact.state(e.demandId) === 2) s.sent = true;
    compact?.mark(e.demandId);
    if (e.kind === 'cancel') {
      s.sent = true;
      s.cancel = e;
      continue;
    }
    if (e.kind === 'book') {
      s.sent = true;
      if (e.outcome === 'sent' || !s.runOfBook) s.runOfBook = e.runId;
    }
    s.book = e;
    if (e.reservation) s.reservation = e.reservation;
    if (e.outcome === 'late_created') s.late = true;
    // 送り直しの印の後に、確かな返事（429＝API は何もしていない・200/201・4xx）が来ていれば、その送り直しでは予約はできていない。
    // 返事が来なかった（5xx・通信失敗・タイムアウト）か、印の後に行が無い（落ちた）ときだけ「送り直しでできたかもしれない」とする
    // 前の印に返事の行が無いまま次の印が来た＝前の照合は送り直しの途中で落ちた。前の印を先に数えてから新しい印を置く（上書きしない。12/6 敵対的レビュー）
    if (e.outcome === 'recheck_sent') {
      const prev = pending.get(e.demandId);
      if (prev !== undefined && !s.recheck) s.recheck = prev;
      pending.set(e.demandId, { mark });
    } else if (e.kind === 'reconcile' && pending.has(e.demandId)) {
      // 429（何もしていない）と 2xx（本文は読めなかったが返事は来た）は確かな返事。201 は「この送り直しで今できた」、200 は「前からあった」
      const unsent = e.status === 0 && e.code === 'deadline_or_abort' && e.tries === 0 && !e.sentAt;
      if (e.outcome === 'unknown' && !(unsent || e.status === 429 || isSuccess(e.status)) && !s.recheck) s.recheck = pending.get(e.demandId);
      pending.delete(e.demandId);
    }
    if (e.kind === 'reconcile' && e.outcome === 'unknown' && e.status === 201) s.recheckCreated = true;
    // 201 の作成時刻で mark を進める（行を読んだ順＝台帳に書いた順。返事を受けてから書くので、この予約は以後の送り直しより前にできている）
    if (compact && !compact.keep.has(e.demandId) && !s.late && !pending.has(e.demandId)) {
      if (e.outcome === 'sent' || e.outcome === 'unknown') {
        if (!s.recheck && !s.recheckCreated && !s.reservation) {
          compact.mark(e.demandId, 2);
          m.delete(e.demandId);
        }
      } else m.delete(e.demandId);
    }
    if (e.status === 201 && e.createdAt) {
      const c = parseDbTime(e.createdAt);
      if (!Number.isNaN(c) && (mark === undefined || c > mark)) mark = c;
    }
  }
  for (const [id, p] of pending) {
    if (compact && yieldDue()) { yield; resume(); }
    const s = m.get(id)!;
    if (!s.recheck) s.recheck = p;
  }
  return m;
}

export interface WaveRow { demand: Demand; meta: OfficialDemandMeta }
export type WaveInput = AsyncIterable<WaveRow>;
export type DeliveryMetric = {
  metric: 'offered_demands' | 'dispatched_demands' | 'runner_dropped' | 'scheduler_lag_ms' |
    'worker_unavailable' | 'target_timeout' | 'target_http_429' | 'target_http_5xx' |
    'successful_bookings' | 'successful_cancellations' | 'sold_out' | 'uncertain_results' |
    'duplicate_demands' | 'after_cutoff_sends';
  demandId: string;
  scheduledAtMs: number;
  stage?: string;
  value: number;
};

function deliveryMetric(cfg: RunConfig, m: OfficialDemandMeta, metric: DeliveryMetric['metric'], value = 1) {
  cfg.onDeliveryMetric?.({ metric, value, demandId: m.demandId, scheduledAtMs: scheduledMs(m), stage: m.stage });
}

// 先送り、停止からの復帰、照合の3箇所で同じ確定済みの予約を参照する。
// 連番の処理済みフラグは1需要1バイト。予約の全件をメモリに置かない。
class WaveMemory {
  keep = new Set<string>();
  pages = new Map<number, Uint8Array>();
  start = Infinity;
  end = 0;
  prefix = '';
  selectionStart = Infinity;
  selectionEnd = 0;
  number(id: string) {
    const n = Number(id.slice(1));
    if (!Number.isSafeInteger(n) || n < 1 || id !== this.prefix + String(n).padStart(6, '0')) throw new Error('波形需要の連番が不正です');
    return n;
  }
  has(id: string) {
    const n = this.number(id);
    return this.start <= n && n <= this.end;
  }
  mark(id: string, value = 1) {
    const n = this.number(id);
    const key = Math.floor(n / 65536);
    let page = this.pages.get(key);
    if (!page) { page = new Uint8Array(65536); this.pages.set(key, page); }
    page[n % 65536] = value;
  }
  state(id: string) {
    const n = this.number(id);
    return this.pages.get(Math.floor(n / 65536))?.[n % 65536] ?? 0;
  }
}

const WAVE_DISPATCH_MS = 10_200_000;
const WAVE_END_MS = 10_800_000;

function waveInput(source: Demand[] | WaveInput, cfg: RunConfig): WaveInput {
  if (!Array.isArray(source)) return source;
  const index = officialIndex(source, cfg);
  if (!index) throw new Error('波形には固定需要のメタデータが必要です');
  return {
    async *[Symbol.asyncIterator]() {
      for (const demand of source) yield { demand, meta: index.get(demand.id)! };
    }
  };
}

async function prepareWave(source: WaveInput, cfg: RunConfig, dispatch: boolean) {
  // 正式・予行の境界と監査契約は旧版と同じ。ファイルは呼出側で版・サイズ・SHAを照合済みとする。
  if (!officialIndex([], { ...cfg, officialDemands: [] }) || !positiveInteger(cfg.maxInFlight) ||
      !positiveInteger(cfg.timeoutMs) || cfg.sendDeadlineMs! - cfg.sendNotBeforeMs! !== WAVE_END_MS ||
      !positiveInteger(cfg.cancelPerMin ?? CANCEL_BUDGET_PER_MIN) || (cfg.cancelPerMin ?? CANCEL_BUDGET_PER_MIN) > CANCEL_BUDGET_PER_MIN) {
    throw new Error('波形の実行窓・送信上限が不正です');
  }
  const wave = new WaveMemory();
  wave.prefix = cfg.phase === 'rehearsal' || cfg.phase === 'team6-trial' ? 'K' : 'D';
  const officialId = wave.prefix === 'K' ? /^K\d{6,}$/ : /^D\d{6,}$/;
  const all = cfg.waveAllDemands ?? source;
  let day = 0;
  let dayStart = 0;
  let previous = -1;
  const cancellations = new Set<string>();
  const targets = new Set<string>();
  for await (const { demand: d, meta: m } of all) {
    if (cfg.signal?.aborted) throw new Error('波形の読取り中に中止しました');
    checkDemands([d]);
    validateMeta(m, officialId);
    const n = wave.number(d.id);
    if (wave.end && n !== wave.end + 1) {
      if (n <= wave.end) deliveryMetric(cfg, m, 'duplicate_demands');
      throw new Error('波形の需要IDが重複または欠落しています');
    }
    if (day !== m.day) {
      if (m.day <= day) throw new Error('波形の夜順が不正です');
      day = m.day;
      dayStart = n;
    }
    const at = parseDbTime(d.notBefore);
    const start = parseDbTime(m.notBefore);
    if (m.demandId !== d.id || d.kind !== m.kind || !safeId(m.stage) || !positiveInteger(m.stageEndOffsetMs) ||
        m.scheduledOffsetMs < 300_000 || m.scheduledOffsetMs >= m.stageEndOffsetMs || m.stageEndOffsetMs > WAVE_DISPATCH_MS ||
        at !== scheduledMs(m) || at < previous || parseDbTime(d.notAfter) !== start + WAVE_END_MS ||
        parseDbTime(m.notAfter) !== start + WAVE_END_MS) throw new Error('波形の需要と送信窓が一致しません');
    previous = at;
    if (d.kind === 'cancel') {
      const target = wave.number(d.target ?? '');
      if (target < dayStart || target >= n || m.targetDemandId !== d.target || m.requestMode !== 'cancellation' ||
          d.campaignCode !== undefined || cancellations.has(d.target!) || targets.has(d.target!)) throw new Error('波形の取消対象が不正です');
      cancellations.add(d.id);
      targets.add(d.target!);
      wave.keep.add(d.target!);
    } else validateBooking(m, d);
    wave.start = Math.min(wave.start, n);
    wave.end = n;
    if (!dispatch || start === cfg.sendNotBeforeMs) {
      wave.selectionStart = Math.min(wave.selectionStart, n);
      wave.selectionEnd = n;
    } else if (all === source) throw new Error('波形が今夜の実行窓に属していません');
  }
  if (!wave.selectionEnd) throw new Error('波形の固定需要が空です');
  return wave;
}

// 本番入力はシャードの再読時にもSHAが照合される。単回のジェネレーターの使い切りを成功としない。
async function* replayWave(source: WaveInput, wave: WaveMemory, cfg: RunConfig, dispatch: boolean) {
  let next = wave.selectionStart;
  for await (const { demand: d, meta: m } of source) {
    if (wave.number(d.id) !== next++ || next > wave.selectionEnd + 1 || m.demandId !== d.id ||
        (dispatch && parseDbTime(m.notBefore) !== cfg.sendNotBeforeMs) || scheduledMs(m) !== parseDbTime(d.notBefore)) {
      throw new Error('波形の再読で固定需要が一致しません');
    }
    yield { demand: d, meta: m };
  }
  if (next !== wave.selectionEnd + 1) throw new Error('波形の再読で需要が欠落しました');
}

// 固定レートも時刻指定の探索は単方向。台帳の処理済み位置まで進め、takeした需要を再提示しない。
export function createTimedDemandCursor<T>(ordered: readonly T[], processed: (item: T) => boolean) {
  let cursor = 0;
  const peek = () => {
    while (cursor < ordered.length && processed(ordered[cursor]!)) cursor++;
    return ordered[cursor];
  };
  return {
    peek, take() {
      const item = peek();
      if (cursor < ordered.length) cursor++;
      return item;
    }
  };
}

// ---------- 配信 ----------
// 需要を順に、決まった速さ（毎秒 ratePerSec 件）で送る。返事を待たずに次を送る（遅いチームは同時の件数が増える）。
// 同時に maxInFlight 件を超えるときは送らずに busy と記録する（諦めたお客様＝売上を逃した）。
// 取り消しは、その予約の返事が来てから送る（返事待ちの予約を「相手が無い」で飛ばすと、遅いチームほど取り消されずに得をする）。
// 止める印・メンテの時間帯では新しい需要を送らず、送り中の取引が終わるまで待つ（pause）。待っている間も緊急停止は効く。
// stop＝送り中が終わったら抜ける（後で同じ台帳で再開できる）。abort（緊急停止）＝送り中を打ち切り、結果不明として記録して抜ける
export async function runDemands(input: Demand[] | WaveInput, cfg: RunConfig): Promise<{ exit: 'done' | 'stopped' | 'aborted'; sent: number }> {
  const log = cfg.log ?? (() => {});
  checkWindows(cfg.maintenance);
  if (cfg.wave && cfg.signal?.aborted) return { exit: 'aborted', sent: 0 };
  const demands = Array.isArray(input) && !cfg.wave ? input : [];
  if (!cfg.wave && !Array.isArray(input)) throw new Error('波形ストリームには波形の指定が必要です');
  checkDemands(demands);
  const source = cfg.wave ? waveInput(input, cfg) : undefined;
  const wave = source ? await prepareWave(source, cfg, true) : undefined;
  const iterator = wave ? replayWave(source!, wave, cfg, true) : undefined;
  const official = wave ? new Map<string, OfficialDemandMeta>() : officialIndex(demands, cfg);
  const deadlineMs = sendDeadline(cfg);
  const windowClosed = () => Date.now() >= deadlineMs;
  const reported = new Set<string>();
  if (official) {
    if (demands.some((d) => parseDbTime(d.notBefore) < cfg.sendNotBeforeMs! || parseDbTime(d.notAfter) > deadlineMs)) {
      throw new Error('正式需要が現在の配信窓に属していません');
    }
    for (const d of demands) audit(cfg, 'demand_scheduled', official.get(d.id));
  }
  const reportRemaining = (reasonCode: string) => {
    if (!official) return;
    if (reasonCode === 'window_passed') audit(cfg, 'deadline_reached', undefined, { reasonCode });
    for (const d of demands) if (!reported.has(d.id)) audit(cfg, 'demand_not_sent', official.get(d.id), { reasonCode });
  };
  if (cfg.signal?.aborted || windowClosed() || Date.now() < (cfg.sendNotBeforeMs ?? Number.MIN_SAFE_INTEGER)) {
    reportRemaining(windowClosed() ? 'window_passed' : cfg.signal?.aborted ? 'run_stopped' : 'before_delivery_start');
    return { exit: cfg.signal?.aborted ? 'aborted' : 'stopped', sent: 0 };
  }
  const release = takeLock(cfg.ledgerFile, !!official);
  const writer = deliveryWriter(cfg);
  const inflight = new Set<Promise<void>>();
  const abort = new AbortController();
  const signal = combineSignals(cfg.signal, abort.signal)!;
  try {
    // 台帳の取り違え（需要の一覧・宛先の API）を、宛先に何か送る前に確かめる
    const entries = readDeliveryLedger(cfg, official, log, wave);
    const st = wave ? await waveLedgerState(entries, cfg, wave) : ledgerState(entries, cfg.contest, cfg.team, cfg.demandsHash, cfg.apiId);
    if (!st) return { exit: cfg.signal?.aborted ? 'aborted' : 'stopped', sent: 0 };
    if (official) for (const d of demands) if (st.get(d.id)?.sent) reported.add(d.id);
    let hotels: HotelInfo[];
    try {
      hotels = await fetchHotels(cfg.base, cfg.timeoutMs, { deadlineMs: cfg.sendDeadlineMs, signal, audit: official ? cfg : undefined });
    } catch (e) {
      if (cfg.signal?.aborted) return { exit: 'aborted', sent: 0 };
      if (windowClosed()) return { exit: 'stopped', sent: 0 };
      throw e;
    }
    const rooms = roomIndex(hotels, !!official);
    const pendingBook = new Map<string, Promise<void>>(); // 需要 ID → 予約の返事待ち
    const bookInflight = new Set<Promise<void>>(); // 同時の上限（maxInFlight）は予約だけで数える
    // 取り消しは1列に並べ、API の回数制限より遅い速さで送る（429 の待ちで予約の枠を占めない・取り消しを busy にしない）
    const sendCancel = cancelSender(cfg, signal);
    const gap = 1000 / cfg.ratePerSec;
    const poll = cfg.pollMs ?? 500;
    // 時刻指定の需要（タイムセール等）は並びの順とは別の列：時刻（notBefore）が来たら、順番の需要より先に送る（速さ ratePerSec は共有）。
    // 順番の需要を送り終えても、時刻の来ていない需要が残っていれば待つ（止めるのは stop）
    const stream = demands.filter((d) => d.notBefore === undefined);
    const timed = demands.filter((d) => d.notBefore !== undefined).sort((a, b) => parseDbTime(a.notBefore) - parseDbTime(b.notBefore));
    const cursor = createTimedDemandCursor(timed, d => !!st.get(d.id)?.sent);
    let ready: WaveRow | undefined;
    let following: WaveRow | undefined;
    let ended = false;
    const nextRow = async () => {
      if (ended || signal.aborted) return;
      const row = await iterator!.next();
      if (row.done) { ended = true; return; }
      return row.value;
    };
    const forget = (id: string) => {
      if (!wave) return;
      if (!wave.keep.has(id)) st.delete(id);
      official!.delete(id);
      reported.delete(id);
    };
    const nextLabel = () => stream[idx]?.id ?? '終わり';
    let waitingTimed: string | undefined; // 開始待ちのログを1回だけ出す
    let idx = 0;
    let nextDue = Date.now();
    let sentNow = 0;
    let paused = false;
    // 台帳に書けなくなった（12/8 GPT の再レビュー⑧）。書きかけの行が末尾に残っているかもしれないので、この配信ではもうこの台帳に書かない
    // （続けて書くと書きかけの行とつながり、途中の行が壊れた台帳になる＝集計も照合も読めない）。新しい需要も、並んでいる取り消しも送らない
    // （送っても結果を書けない）。送り中は打ち切り、配信は失敗として投げる（done にしない）。書けなかった取引は「送る」の行が最後に残るので、
    // 次の起動で repairTail が書きかけの行を退避し、照合（reconcile）で確かめる
    let ledgerFailed: Error | undefined;
    // 送り中が終わるまで待つ。待っている間も操作の印を読み、緊急停止なら打ち切る。台帳に書けなくなっていれば、待った後に投げる（どの抜け方でも）
    const drain = async () => {
      while (inflight.size) {
        if (windowClosed() || readControl(cfg.controlFile) === 'abort') abort.abort();
        if (wave) { await sleep(Math.min(10, poll)); continue; }
        const wait = signal.aborted ? sleep(poll) : sleepBeforeSend(poll, deadlineMs, signal);
        await Promise.race([...inflight, wait]);
      }
      if (ledgerFailed) throw ledgerFailed;
    };
    const drainResult = (): 'done' | 'stopped' | 'aborted' => {
      if (cfg.signal?.aborted) return 'aborted';
      if (windowClosed()) return 'stopped';
      return abort.signal.aborted ? 'aborted' : 'done';
    };
    // 台帳への書き込みはすべてここを通す（書けなくなった後に書く道を作らない）
    const write = (d: Demand, kind: Entry['kind'], outcome: Outcome, extra: Partial<Entry> = {}) => {
      if (ledgerFailed) throw ledgerFailed;
      try {
        const meta = official?.get(d.id);
        const sanitized = safeEntry(extra, meta);
        writer.append(ledgerRow(cfg, d.id, kind, outcome, {
          ...(d.campaignCode && kind !== 'cancel' ? { campaign: d.campaignCode } : {}), ...officialEntry(cfg, meta), ...sanitized,
        }), { sync: cfg.syncLedger || !!official });
        if (meta && outcome !== 'sent') {
          reported.add(d.id);
          auditOutcome(cfg, meta, outcome, sanitized);
          if (wave) {
            if (outcome === 'busy' || (outcome === 'skipped' && sanitized.code !== 'no_target')) deliveryMetric(cfg, meta, 'runner_dropped');
            if (outcome === 'confirmed') deliveryMetric(cfg, meta, 'successful_bookings');
            if (outcome === 'cancelled') deliveryMetric(cfg, meta, 'successful_cancellations');
            if (outcome === 'unknown') deliveryMetric(cfg, meta, 'uncertain_results');
          }
        }
      } catch (err) {
        ledgerFailed = new Error(`台帳に書けなくなったので配信を止めた（${d.id} の ${outcome} の行。この台帳にはもう書かず、新しい需要も並んでいる取り消しも送らない）。原因（ディスクの空き等）を直してから照合（reconcile）で確かめる：${(err as Error).message}`, { cause: err });
        abort.abort();
        throw ledgerFailed;
      }
    };
    const res = (r: Reply, reservation?: string): Partial<Entry> => ({
      status: r.status,
      code: r.code,
      reservation: reservation ?? r.body?.reservation?.code,
      amount: r.body?.reservation?.totalAmount,
      createdAt: r.body?.reservation?.createdAt,
      ms: Math.round(r.ms),
      sentAt: r.sentAt,
      tries: r.tries,
      ...(official && { originalSentAt: r.originalSentAt, completedAt: r.completedAt }),
    });
    const send = async (d: Demand) => {
      const demand = official?.get(d.id);
      const attempt = (operation: AttemptMeta['operation']): AttemptMeta | undefined =>
        demand && { demand, operation,
          initialSendByMs: wave ? Math.min(cfg.sendNotBeforeMs! + demand.stageEndOffsetMs!,
            d.kind === 'book' ? scheduledMs(demand) + 1000 : Infinity) : undefined,
          onAttempt: () => { reported.add(d.id); } };
      const demandDeadlineMs = d.notAfter === undefined ? undefined : parseDbTime(d.notAfter);
      if (d.kind === 'cancel') {
        await pendingBook.get(d.target!);
        const t = st.get(d.target!);
        const code = t?.reservation;
        const ok = t?.book && (t.book.outcome === 'confirmed' || t.book.outcome === 'found_existing' || t.book.outcome === 'found_ambiguous');
        if (!code || !ok) return write(d, 'cancel', 'skipped', { code: 'no_target' });
        if (wave && (signal.aborted || readControl(cfg.controlFile) !== 'run' ||
            Date.now() >= cfg.sendNotBeforeMs! + demand!.stageEndOffsetMs!)) {
          return write(d, 'cancel', 'skipped', { code: 'window_passed' });
        }
        write(d, 'cancel', 'sent', { reservation: code });
        const r = await sendCancel(code, demandEmail(d.target!), demandDeadlineMs, attempt('cancel'));
        const o = wasNotSent(r) ? 'skipped' : classifyCancel(r, code);
        write(d, 'cancel', o, res(r, code));
        const s = st.get(d.id) ?? { sent: true, late: false };
        s.cancel = { ...(s.cancel ?? ({} as Entry)), outcome: o, reservation: code };
        st.set(d.id, s);
        return;
      }
      const room = rooms.get(`${d.hotel}/${d.room}`);
      if (!room) return write(d, 'book', 'skipped', { code: 'no_room_type' });
      if (demand && (room.name !== demand.roomTypeName || !positiveInteger(room.id))) {
        return write(d, 'book', 'skipped', { code: 'room_mapping_mismatch' });
      }
      write(d, 'book', 'sent');
      const r = await post(cfg, '/api/reservations', bookBody(d, room.id), { 'idempotency-key': idemKey(cfg.contest, cfg.team, d.id) }, signal, demandDeadlineMs, attempt('book'));
      const o = wasNotSent(r) ? 'skipped' : classify(r);
      const e = res(r);
      if (demand) e.bookingProof = bookingProof(r.body?.reservation, room, demand, 'response', isSuccess(r.status) ? r.completedAt : undefined);
      write(d, 'book', o, e);
      const s = st.get(d.id) ?? { sent: true, late: false };
      s.book = { outcome: o } as Entry;
      if (e.reservation) s.reservation = e.reservation;
      st.set(d.id, s);
    };

    for (;;) {
      if (ledgerFailed) {
        log(`台帳に書けなくなった：新しい需要を送らない（次は ${nextLabel()} から。送り中は打ち切る）`);
        await drain(); // 投げる
      }
      if (windowClosed() || cfg.signal?.aborted) {
        abort.abort();
        await drain();
        log(windowClosed() ? '期限到達：対象 API への新規送信を停止した' : '緊急停止：対象 API への新規送信を停止した');
        return { exit: drainResult(), sent: sentNow };
      }
      let s = readControl(cfg.controlFile);
      if (s === 'run' && inMaintenance(new Date(), cfg.maintenance)) s = 'pause';
      if (s === 'abort') {
        abort.abort();
        await drain();
        log(`緊急停止：送り中を打ち切った（結果不明として記録。止めてから照合 reconcile で確かめる）`);
        return { exit: 'aborted', sent: sentNow };
      }
      if (s === 'stop') {
        // 読んだ瞬間に書く（通し試験が「この後に新しい需要を取り込んでいない」を判定する基準。送り中の完了待ちと分けるため。12/7 GPT の再レビュー）
        log(`停止の印を読んだ：新しい需要はここまで（次は ${nextLabel()} から。送り中：予約 ${bookInflight.size} 件・取り消し ${inflight.size - bookInflight.size} 件。終わるまで待つ）`);
        await drain();
        if (drainResult() === 'aborted') return (log('緊急停止：送り中を打ち切った'), { exit: 'aborted', sent: sentNow });
        log(`停止：送り中の取引が終わった。同じ台帳で再開できる（次は ${nextLabel()} から）`);
        return { exit: 'stopped', sent: sentNow };
      }
      if (s === 'pause') {
        if (!paused) log('一時停止：新しい需要を送らない（送り中は最後まで待つ）');
        paused = true;
        await drain();
        const exit = drainResult();
        if (exit !== 'done') return { exit, sent: sentNow };
        await sleepBeforeSend(poll, deadlineMs, signal);
        nextDue = Date.now();
        continue;
      }
      if (paused) log('再開');
      paused = false;
      while (idx < stream.length && st.get(stream[idx]!.id)?.sent) idx++;
      if (wave && !ready) {
        ready = following ?? await nextRow();
        if (ready) {
          following = await nextRow();
          const { demand: d, meta } = ready;
          if (wave.state(d.id)) {
            ready = undefined;
            continue;
          }
          official!.set(d.id, meta);
          audit(cfg, 'demand_scheduled', meta);
          deliveryMetric(cfg, meta, 'offered_demands');
          // I/Oの間に中断や期限が来ていれば、送信前にもう一度確認する。
          continue;
        }
      }
      const t = wave ? ready?.demand : cursor.peek();
      const due = t && parseDbTime(t.notBefore) <= Date.now() ? t : undefined;
      if (!due && idx >= stream.length) {
        if (t) {
          if (!wave && waitingTimed !== t.id) log(`時刻指定の需要（タイムセール等）の開始待ち：次は ${t.id}（${t.notBefore} から）。止めるなら stop`);
          waitingTimed = t.id;
          await sleepBeforeSend(Math.max(0, Math.min(parseDbTime(t.notBefore) - Date.now(), poll)), deadlineMs, signal, !!wave);
          nextDue = Date.now();
          continue;
        }
        await drain();
        const exit = drainResult();
        if (exit !== 'done') return { exit, sent: sentNow };
        log('需要を最後まで送った');
        return { exit: 'done', sent: sentNow };
      }
      const now = Date.now();
      if (!wave && now < nextDue) {
        await sleepBeforeSend(Math.min(nextDue - now, poll), deadlineMs, signal);
        continue;
      }
      const d = due ? (wave ? due : cursor.take()!) : stream[idx++]!;
      let missed = false;
      if (wave) {
        const meta = ready!.meta;
        deliveryMetric(cfg, meta, 'scheduler_lag_ms', Math.max(0, now - scheduledMs(meta)));
        // 遅延した区間を取り戻そうと連射しない。直近の到着だけが候補になる。
        missed = now >= cfg.sendNotBeforeMs! + meta.stageEndOffsetMs! ||
          now >= scheduledMs(meta) + 1000 || (!!following && now >= scheduledMs(following.meta));
        ready = undefined;
        wave.mark(d.id);
      } else nextDue = now + gap; // 処理が遅れた分を一度に送り込まない
      st.set(d.id, { ...(st.get(d.id) ?? { late: false }), sent: true });
      sentNow++;
      // 時刻指定の終わり（セールの期間）を過ぎてから順番が来た（一時停止・メンテ・遅れ）：送らない。再開しても送らない
      if (missed || d.notAfter !== undefined && Date.now() >= parseDbTime(d.notAfter)) {
        write(d, d.kind, 'skipped', { code: 'window_passed' });
        forget(d.id);
        continue;
      }
      if ((d.kind === 'book' && bookInflight.size >= cfg.maxInFlight) ||
          (wave && d.kind === 'cancel' && inflight.size - bookInflight.size >= (cfg.cancelPerMin ?? CANCEL_BUDGET_PER_MIN))) {
        write(d, d.kind, 'busy');
        forget(d.id);
        continue;
      }
      // 台帳に書けなくなったための失敗は、通信の失敗（unknown）と分ける：write は書けなくなった後は書かずに投げる（unknown を書くと書きかけの行とつながる）。
      // ここでは投げない（送り中の約束が誰にも受け取られずに失敗すると、プロセスごと落ちる）。止めるのは次の周回と drain（ledgerFailed を見る）
      const p: Promise<void> = send(d)
        .catch((err) => {
          if (err instanceof DeliveryAuditError || err instanceof OfficialDispatchError) {
            ledgerFailed = err;
            abort.abort();
            return;
          }
          try {
            const code = official ? 'runner_error' : `runner_error:${(err as Error).message}`;
            write(d, d.kind, 'unknown', { code });
          } catch {
            /* 台帳に書けない：ledgerFailed に残っている */
          }
        })
        .finally(() => {
          inflight.delete(p);
          bookInflight.delete(p);
          pendingBook.delete(d.id);
          forget(d.id);
        });
      inflight.add(p);
      if (d.kind === 'book') {
        pendingBook.set(d.id, p);
        bookInflight.add(p);
      }
    }
  } finally {
    // 例外で抜けたときも、送り中が台帳に書き終わってから印を外す
    abort.abort();
    await Promise.allSettled([...inflight]);
    try {
      await iterator?.return(undefined);
      reportRemaining(windowClosed() ? 'window_passed' : 'run_stopped');
    } finally {
      try { writer.close(); } finally { release(); }
    }
  }
}

// 前の照合の送り直しが返事を失った・途中で落ちた後に見つかった予約は、元の申し込みでできたのか送り直しでできたのか。運営の時計は使わない。
// 台帳は1つのプロセスだけが順に書く（台帳の印）。201 の行は返事を受けてから書くので、送り直しの印より前に書いた 201 の予約は、送り直しより前に
// DB で作られている。DB の時計が戻らなければ、送り直しでできた予約の作成時刻は、その 201 の作成時刻の最大（mark）より後になる。
// だから「作成時刻 < mark」なら送り直しより前からあった（隠れ確定）。それ以外（mark 以上・作成時刻が読めない・印の前に 201 が無い）は見分けられない。
// 経緯：12/7〜12/8 は運営の時計と DB の時計の差を台帳から測って見分けていたが、GPT の再レビュー③〜⑥で4回、別の形で破られた
// （遅れが広がる・上がって戻る・許容の幅・運営の時計を後ろへ補正）。運営の PC の時計に頼る限り終わらないので、因果の順だけで決める形にした（台帳 L-46 は解消）。
// 失うもの：元の申し込みが、印の前の最後の 201 より後にできた予約は、前からあっても見分けられないに入る（安全側）。DB の時計が戻ると誤りうる（RDS は時刻合わせで戻さない前提）
export function madeByEarlierRecheck(recheck: { mark?: number } | undefined, createdAt: string | undefined): boolean {
  if (!recheck) return false;
  if (recheck.mark === undefined) return true;
  const c = parseDbTime(createdAt);
  if (Number.isNaN(c)) return true;
  return c >= recheck.mark;
}

// ---------- 照合：結果が分からないものを、同じ中身で送り直して確かめる（配信を止めてから） ----------
// 予約：API は同じキー・同じ中身なら既存の予約を 200 で返す（作り直さない。取り消し済みなら status が cancelled）。
//   200・確定のまま ＝ 元の申し込みで確定していた（お客様にはエラーと返った予約）→ found_existing
//   200・取り消し済み → found_cancelled（売上に入れない）
//   201 ＝ 元は確定していなかったのに、今できた → late_created。既定では今すぐ取り消す（売上にも在庫にも残さない）
// 取り消し：同じ予約番号で送り直す。200 か「既に取り消し済み」なら取り消しができていた
// 採点にどれを入れるかは人が決める（tally は列を分けて出すだけ）
export async function reconcile(input: Demand[] | WaveInput, cfg: RunConfig, opts: { keepLate?: boolean; retryExpiredTimedBooking?: boolean; readOnly?: boolean } = {}): Promise<{ checked: number }> {
  const log = cfg.log ?? (() => {});
  const demands = Array.isArray(input) && !cfg.wave ? input : [];
  if (!cfg.wave && !Array.isArray(input)) throw new Error('波形ストリームには波形の指定が必要です');
  checkDemands(demands);
  const source = cfg.wave ? waveInput(input, cfg) : undefined;
  const official = source ? new Map<string, OfficialDemandMeta>() : officialIndex(demands, cfg);
  if (opts.readOnly && !official) throw new Error('読取り専用の照合には固定需要が必要です');
  const shouldStop = () => cfg.signal?.aborted || Date.now() >= sendDeadline(cfg) ||
    Date.now() < (cfg.sendNotBeforeMs ?? Number.MIN_SAFE_INTEGER);
  if (shouldStop()) return { checked: 0 };
  const wave = source ? await prepareWave(source, cfg, false) : undefined;
  const release = takeLock(cfg.ledgerFile, !!official);
  const writer = deliveryWriter(cfg);
  try {
    const entries = readDeliveryLedger(cfg, official, log, wave);
    const loaded = wave ? await waveLedgerState(entries, cfg, wave) : ledgerState(entries, cfg.contest, cfg.team, cfg.demandsHash, cfg.apiId);
    if (!loaded) return { checked: 0 };
    const st = loaded;
    let hotels: HotelInfo[];
    try {
      hotels = await fetchHotels(cfg.base, cfg.timeoutMs, { deadlineMs: cfg.sendDeadlineMs, signal: cfg.signal, audit: official ? cfg : undefined });
    } catch (e) {
      if (shouldStop()) return { checked: 0 };
      throw e;
    }
    const rooms = roomIndex(hotels, !!official);
    let checked = 0;
    const sendCancel = cancelSender(cfg, cfg.signal); // 照合の取り消しにも同じ速さの上限をかける
    const campaignOf = new Map(demands.filter((d) => d.campaignCode).map((d) => [d.id, d.campaignCode!]));
    const w = (id: string, outcome: Outcome, extra: Partial<Entry>, sync = false) => {
      const meta = official?.get(id);
      const sanitized = safeEntry(extra, meta);
      writer.append(ledgerRow(cfg, id, 'reconcile', outcome, {
        ...(campaignOf.has(id) ? { campaign: campaignOf.get(id) } : {}), ...officialEntry(cfg, meta), ...sanitized,
      }), { sync: sync || cfg.syncLedger || !!meta });
      auditOutcome(cfg, meta, outcome, sanitized, true);
    };
    const cancelLate = async (id: string, code: string) => {
      const meta = official?.get(id);
      const cutoff = meta ? parseDbTime(meta.notAfter) : undefined;
      if (shouldStop() || opts.readOnly || (cutoff !== undefined && Date.now() >= cutoff)) return;
      w(id, 'late_cancel_sent', { reservation: code });
      const c = await sendCancel(code, demandEmail(id), cutoff, meta && { demand: meta, operation: 'cancel' });
      const o = classifyCancel(c, code);
      // 取り消せない（期限を過ぎた・見つからない）なら、送り直しても変わらない
      w(id, o === 'cancelled' ? 'late_cancelled' : o === 'unknown' || o === 'throttled' ? 'late_cancel_failed' : 'unresolvable', { status: c.status, code: c.code, reservation: code, tries: c.tries });
    };
    async function* replayForReconcile() {
      if (!wave) { yield* demands; return; }
      for await (const { demand: d, meta } of replayWave(source!, wave, cfg, false)) {
        if (shouldStop()) return;
        const status = wave.state(d.id);
        if (!status || status === 1 && !st.has(d.id)) continue;
        if (readControl(cfg.controlFile) !== 'run') return;
        if (status === 2 && !st.has(d.id)) st.set(d.id, { sent: true, late: false, book: { outcome: 'unknown' } as Entry });
        official!.set(d.id, meta);
        if (d.campaignCode) campaignOf.set(d.id, d.campaignCode);
        yield d;
        official!.delete(d.id);
        campaignOf.delete(d.id);
        st.delete(d.id);
      }
    }
    for await (const d of replayForReconcile()) {
      if (shouldStop()) break;
      const s = st.get(d.id);
      if (!s?.sent) continue;
      const meta = official?.get(d.id);
      const expired = d.notAfter !== undefined && Date.now() >= parseDbTime(d.notAfter);
      if (d.kind === 'book') {
        const last = s.book?.outcome;
        // 今できた予約の取り消しが終わっていない（送る前に落ちた・結果が分からない）→ 取り消しを送り直す
        if (s.late && s.reservation && !opts.keepLate && (last === 'late_created' || last === 'late_cancel_sent' || last === 'late_cancel_failed')) {
          checked++;
          await cancelLate(d.id, s.reservation);
          continue;
        }
        if (s.late) {
          // --keep-late のときは、今できた予約を残したことを書く（次の普通の照合で取り消さない）
          if (opts.keepLate && s.reservation && last === 'late_created') w(d.id, 'late_kept', { reservation: s.reservation });
          continue;
        }
        // 結果が分かっているものは触らない（throttled は API が何もしていない＝売れていない）。recheck_sent が最後＝前の照合が送り直しの途中で止まった
        if (!(last === 'sent' || last === 'unknown' || last === 'recheck_sent')) continue;
        const room = rooms.get(`${d.hotel}/${d.room}`);
        if (meta && (opts.readOnly || expired)) {
          // 予約番号が分かるときだけ、公開の読取り API で元の予約を照合する。
          const code = safeId(s.reservation);
          if (!code || !room || room.name !== meta.roomTypeName || !positiveInteger(room.id)) {
            audit(cfg, 'reconciled', meta, { outcome: 'unknown', reasonCode: 'lookup_unverified' });
            continue;
          }
          checked++;
          const r = await post(cfg, '/api/reservations/lookup', { code, email: demandEmail(d.id) }, {}, cfg.signal, undefined, { demand: meta, operation: 'lookup' });
          const rv = r.body?.reservation;
          if (r.status !== 200 || rv?.code !== code || (rv.status !== 'confirmed' && rv.status !== 'cancelled')) {
            audit(cfg, 'reconciled', meta, { outcome: 'unknown', reasonCode: 'lookup_unverified' });
            continue;
          }
          const outcome = rv.status === 'cancelled' ? 'found_cancelled' :
            s.recheckCreated ? 'late_created' : madeByEarlierRecheck(s.recheck, rv.createdAt) ? 'found_ambiguous' : 'found_existing';
          w(d.id, outcome, {
            status: 200, code: 'ok', reservation: code, amount: rv.totalAmount, createdAt: rv.createdAt,
            sentAt: r.sentAt, completedAt: r.completedAt, tries: r.tries, bookingProof: bookingProof(rv, room, meta, 'lookup', r.completedAt),
          });
          continue;
        }
        const bounded = !!meta || opts.retryExpiredTimedBooking === false;
        const timedDeadline = bounded && d.notAfter !== undefined ? parseDbTime(d.notAfter) : undefined;
        if (bounded && d.notBefore !== undefined && Date.now() < parseDbTime(d.notBefore)) continue;
        // セールの期間外は既存予約も再送で照合しない。API が新規予約を作る可能性があるため、次の承認済み照合に残す。
        if (timedDeadline !== undefined && Date.now() >= timedDeadline) continue;
        if (!room || (meta && (room.name !== meta.roomTypeName || !positiveInteger(room.id)))) continue;
        checked++;
        // 送り直す前に書く：送り直しで予約ができた直後に落ちても、次の照合で「元からあった」と決めつけないため
        w(d.id, 'recheck_sent', {}, true); // ディスクに確定させてから送る
        const r = await post(cfg, '/api/reservations', bookBody(d, room.id), { 'idempotency-key': idemKey(cfg.contest, cfg.team, d.id) }, cfg.signal, timedDeadline, meta && { demand: meta, operation: 'reconcile' });
        const rv = r.body?.reservation;
        const base = {
          status: r.status, code: r.code, reservation: rv?.code, amount: rv?.totalAmount, createdAt: rv?.createdAt,
          ms: Math.round(r.ms), sentAt: r.sentAt, tries: r.tries,
          ...(meta && { completedAt: r.completedAt, bookingProof: bookingProof(rv, room, meta, 'response', isSuccess(r.status) ? r.completedAt : undefined) }),
        };
        // 今できた予約：取り消す（--keep-late なら残したと書く）
        const lateCreated = async (code: string, amount: number | undefined) => {
          w(d.id, 'late_created', base);
          if (!opts.keepLate) await cancelLate(d.id, code);
          else w(d.id, 'late_kept', { reservation: code, amount });
        };
        if (r.status === 200 && rv?.code) {
          // 状態が「確定」「取り消し」のどちらでもない（返事の形が想定と違う）なら、決めつけずに確かめられないとする
          // 前の照合の送り直しに 201 が返っていた（本文は読めなかった）＝その送り直しで今できた予約（台帳 L-44）
          if (rv.status === 'confirmed' && s.recheckCreated) await lateCreated(rv.code, rv.totalAmount);
          else if (rv.status === 'confirmed') w(d.id, madeByEarlierRecheck(s.recheck, rv.createdAt) ? 'found_ambiguous' : 'found_existing', base);
          else if (rv.status === 'cancelled') w(d.id, 'found_cancelled', base);
          else w(d.id, 'unresolvable', { ...base, code: `unexpected_status:${rv.status ?? 'none'}` });
        }
        else if (r.status === 201 && rv?.code) {
          await lateCreated(rv.code, rv.totalAmount);
        } else {
          // 429・通信失敗・5xx・成功なのに本文が読めない は次の照合で送り直す（unknown）。それ以外の 4xx（過去の日付 past_date・キーの衝突 等）は送り直しても変わらない
          const c = classify(r);
          w(d.id, c === 'rejected' ? 'rejected' : c === 'unknown' || c === 'throttled' ? 'unknown' : 'unresolvable', base);
        }
      } else {
        const last = s.cancel?.outcome;
        const code = s.cancel?.reservation;
        if (!(last === 'sent' || last === 'unknown' || last === 'throttled') || !code) continue;
        if (meta && (opts.readOnly || expired)) {
          const reservation = safeId(code);
          if (!reservation || !d.target) {
            audit(cfg, 'reconciled', meta, { outcome: 'unknown', reasonCode: 'lookup_unverified' });
            continue;
          }
          checked++;
          const r = await post(cfg, '/api/reservations/lookup', { code: reservation, email: demandEmail(d.target) }, {}, cfg.signal, undefined, { demand: meta, operation: 'lookup' });
          if (r.status === 200 && r.body?.reservation?.code === reservation && r.body.reservation.status === 'cancelled') {
            const result: Partial<Entry> = { status: 200, code: 'already_cancelled', reservation, sentAt: r.sentAt, completedAt: r.completedAt, tries: r.tries };
            writer.append(ledgerRow(cfg, d.id, 'cancel', 'cancelled', { ...officialEntry(cfg, meta), ...result }), { sync: true });
            auditOutcome(cfg, meta, 'cancelled', result, true);
          } else {
            audit(cfg, 'reconciled', meta, { outcome: 'unknown', reasonCode: 'lookup_unverified' });
          }
          continue;
        }
        checked++;
        const timedDeadline = (meta || opts.retryExpiredTimedBooking === false) && d.notAfter !== undefined ? parseDbTime(d.notAfter) : undefined;
        const r = await sendCancel(code, demandEmail(d.target!), timedDeadline, meta && { demand: meta, operation: 'cancel' });
        const o = classifyCancel(r, code);
        const result = safeEntry({
          status: r.status, code: r.code, reservation: code, amount: r.body?.reservation?.totalAmount, ms: Math.round(r.ms), sentAt: r.sentAt, tries: r.tries,
          ...(meta && { originalSentAt: r.originalSentAt, completedAt: r.completedAt }),
        }, meta);
        writer.append(ledgerRow(cfg, d.id, 'cancel', o, { ...officialEntry(cfg, meta), ...result }), { sync: cfg.syncLedger || !!meta });
        auditOutcome(cfg, meta, o, result, true);
      }
    }
    return { checked };
  } finally {
    try { writer.close(); } finally { release(); }
  }
}

// ---------- 集計（運営側の台帳だけから。チームの DB は見ない） ----------
// 大会とチームの組ごと。1つの需要は1回だけ数える（同じ需要の行が何本あっても、最後の状態で1回）。
// 列：
//   salesOnTime … 最初の返事で「予約できた」と返った予約の請求額の合計（取り消された分は除く）
//   salesHidden … 照合で「確定のまま既にあった」と分かった予約（お客様にはエラー）の合計。入れるかは人が決める
//   salesLateKept … 照合で今できて、--keep-late で残した予約（既定では取り消すので 0）
//   salesLatePending … 照合で今できて、取り消しの結果がまだ分からない予約（次の照合で取り消す。最後は 0 のはず）
//   salesAmbiguous … 照合で確定のまま見つかったが、前の照合の送り直しでできたのかもしれない予約（found_ambiguous）。入れるかは人が決める
//   refunds … 取り消された予約の金額
//   byRun … 予約を送った実行（営業回）ごとの すぐ確定・隠れ確定
//   salesSale・saleCount … うちセール：上の売上の列（すぐ確定・隠れ確定・今できて残した・見分けられない）のうち、タイムセールの需要
//     （台帳の行に campaign がある）の金額と件数。合計とは別に足すものではない（既定では売上に含めたまま、見えるようにするだけ。採点に入れるかは人が決める）
export interface TeamTally {
  contest: string;
  team: string;
  demands: number;
  salesOnTime: number;
  salesHidden: number;
  salesLateKept: number;
  salesLatePending: number;
  salesAmbiguous: number;
  refunds: number;
  salesSale: number;
  saleCount: number;
  counts: Record<string, number>;
  byRun: Record<string, { onTime: number; hidden: number }>;
}

export function tally(entries: Entry[], opts: { includeCheck?: boolean } = {}): TeamTally[] {
  const groups = new Map<string, Entry[]>();
  for (const e of entries) {
    if (!opts.includeCheck && !e.scoring) continue;
    const k = `${e.contest}\t${e.team}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(e);
  }
  const out: TeamTally[] = [];
  for (const [k, es] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const [contest, team] = k.split('\t') as [string, string];
    const runOf = new Map<string, string>(); // 需要 → 予約を送った実行
    const lastBook = new Map<string, Entry>(); // 需要 → 予約・照合の最後の結果
    const sale = new Map<string, { amount: number; kind: 'onTime' | 'hidden' | 'ambiguous' | 'late' | 'kept'; reservation: string }>();
    const cancelled = new Set<string>(); // 取り消された予約番号
    const lastCancel = new Map<string, Entry>();
    const saleDemand = new Set<string>(); // タイムセールの需要
    for (const e of es) {
      if (e.campaign && e.kind !== 'cancel') saleDemand.add(e.demandId);
      if (e.kind === 'book' && e.outcome === 'sent' && !runOf.has(e.demandId)) runOf.set(e.demandId, e.runId);
      if (e.outcome === 'sent' || e.outcome === 'late_cancel_sent' || e.outcome === 'recheck_sent') continue;
      if (e.kind === 'cancel') {
        lastCancel.set(e.demandId, e);
        if (e.outcome === 'cancelled' && e.reservation) cancelled.add(e.reservation);
        continue;
      }
      lastBook.set(e.demandId, e);
      if (!e.reservation) continue;
      if (e.kind === 'book' && e.outcome === 'confirmed') sale.set(e.demandId, { amount: e.amount ?? 0, kind: 'onTime', reservation: e.reservation });
      if (e.outcome === 'found_existing' && !sale.has(e.demandId)) sale.set(e.demandId, { amount: e.amount ?? 0, kind: 'hidden', reservation: e.reservation });
      if (e.outcome === 'found_ambiguous' && !sale.has(e.demandId)) sale.set(e.demandId, { amount: e.amount ?? 0, kind: 'ambiguous', reservation: e.reservation });
      if (e.outcome === 'late_created') sale.set(e.demandId, { amount: e.amount ?? 0, kind: 'late', reservation: e.reservation });
      if (e.outcome === 'late_kept') {
        const x = sale.get(e.demandId);
        if (x && x.reservation === e.reservation) x.kind = 'kept';
      }
      if (e.outcome === 'late_cancelled' || e.outcome === 'found_cancelled') {
        const x = sale.get(e.demandId);
        if (x && x.reservation === e.reservation) sale.delete(e.demandId);
      }
    }
    const counts: Record<string, number> = {};
    for (const e of [...lastBook.values(), ...lastCancel.values()]) counts[e.outcome] = (counts[e.outcome] ?? 0) + 1;
    const t: TeamTally = { contest, team, demands: new Set(es.map((e) => e.demandId)).size, salesOnTime: 0, salesHidden: 0, salesLateKept: 0, salesLatePending: 0, salesAmbiguous: 0, refunds: 0, salesSale: 0, saleCount: 0, counts, byRun: {} };
    for (const [id, s] of sale) {
      if (cancelled.has(s.reservation)) {
        t.refunds += s.amount;
        continue;
      }
      if (saleDemand.has(id) && s.kind !== 'late') {
        t.salesSale += s.amount;
        t.saleCount++;
      }
      if (s.kind === 'kept') {
        t.salesLateKept += s.amount;
        continue;
      }
      if (s.kind === 'late') {
        t.salesLatePending += s.amount; // 取り消しの結果が分からない（残っているかもしれない）
        continue;
      }
      if (s.kind === 'ambiguous') {
        t.salesAmbiguous += s.amount; // 営業回ごとの列には入れない（すぐ確定でも隠れ確定でもない）
        continue;
      }
      const run = runOf.get(id) ?? '?';
      const r = (t.byRun[run] ??= { onTime: 0, hidden: 0 });
      if (s.kind === 'hidden') {
        t.salesHidden += s.amount;
        r.hidden += s.amount;
      } else {
        t.salesOnTime += s.amount;
        r.onTime += s.amount;
      }
    }
    out.push(t);
  }
  return out;
}
