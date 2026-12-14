// 運営の見張り（watch）：タイムセールの課題の判定（合格／0点／判定できない）。AWS・DB に触らない純粋な関数（test/verdict.test.ts）。運営専用。docs/watch.md
// 決まり（12/10 藤原さん。小鷹さんの確認待ち）：
//  (a) 開始前の最後の確認（開始の saleGraceMin 分より前）で、ホテル詳細・セールのページの両方とも「予約できない」
//  (b) 開始後の最初の確認（開始の saleGraceMin 分後から終了まで）で、両方とも「予約できる」
//  の両方がそろえば合格。それ以外は 0点：何もしていない（前も後も予約できる）・消しただけ（後も予約できない）・時刻のずれが残る（開始＋猶予でもボタンが無い）。
//  0点は「チームの振る舞いが違う」という確かな証拠があるときだけ。分からないときは判定できない（人が写しを見る）
//  - 遅さの決まりは置かない（遅さは負荷配信の結果・売上に出る。12/10 藤原さん）
//  - 両方のページを「測れた」回だけを証拠にする（開けない・5xx・API の失敗・時間切れ・入れ物や帯が無い回は使わない＝src/page.ts。
//    見張りの側の失敗や一時の 5xx でチームを 0点にしない＝遅さで決めない）。開始後は次の回を待つ
//  - 「予約できる」は文言で決めない（GPT ⑭・verdictStatus）：枠の中の押せるもの（リンク・ボタン）を押して予約の画面（/book）に着いた＝予約できる（src/click.ts の probe）。
//    枠はあるのに押せるものが1つも無い（消した・全部 disabled）＝予約できない。押せるものはあるのに確かめられない（押せなかった・上限で押しきれない）＝分からない（証拠にしない）
//  - 開始前（a）：予約の画面に着くものが無ければ「予約できない」（押しても進まない・別の道へ進む・完売の印・枠が見つからない、も同じ。答えの直し方は開始前に「完売」を出しうる）。
//    開始前の最後の確認が「分からない」なら、それより前の「予約できた」で 0点にしない（beforeUnknownAt。判定できない）
//  - 開始後（b）：予約の画面に着いた＝予約できる・枠はあるのに押せるものが無い＝0点・押せるものを押しても着かない＝分からない（次の回を待つ。30分ずっとなら判定できない）・
//    完売の枠しかない＝帯が開催中でなければ 0点（時刻のずれ）、開催中なら判定できない
//    （大会後に ops/sale-window.sh --quota-add で室数を足して判定し直す）・枠そのもの（お部屋の題・値段）が見つからない＝判定できない（画面の写しを人が見る）
//  - 開始後の確認は、開始＋猶予から AFTER_WINDOW_MIN 分の間に測れた最初の回だけ。それまでに測れなければ判定できない（何時間も後の回で決めない）
//  - 予約の画面に着いたら、セールの値段（/api/sale）が出ているかも見る（src/click.ts）。
//    予約の画面に着いて値段が違う・予約の画面がエラー＝0点。押して進めなかった（見張りの側の失敗・API の一時の失敗）回は証拠にせず次の回を待つ
//    （30分の中に測れなければ判定できない）。予約は確定しない
//  - 期間ごとに別の判定（決まった期間＝purpose official と、上書きの期間 ops/watch-status.sh sale）。決まった判定は変えない。
//    上書きの期間は purpose で分ける（GPT ⑭）：rehearsal＝予行（既定。採点に使わない）・rejudge＝判定し直し（--rejudge で運営が名指しした時刻 designatedAt を残す。
//    採点〔ops/score/score-lib.ts〕は決まった期間の判定が「判定できない」のときだけ使う）。上書きが置かれている間は、決まった期間の判定に証拠を足さない（DB の期間がずれている）
//    通知は notifiedAt が付くまで毎回送り直す（届いた後に記録を置けなかった回だけ、2回届きうる）
import { measured, pageName, type PageStatus, type SalePage, type SaleState } from './decide.ts';
import { UI_CHANGED } from './page.ts';
import type { ClickResult, PageProbe } from './click.ts';

export const AFTER_WINDOW_MIN = 30;

export type VerdictResult = 'pass' | 'fail' | 'undetermined';
export interface PageObs { page: string; status: PageStatus; banner: SaleState | null; bookable: number; buttons: number; enabled?: number; deals: number; soldOut: number; shot: string | null; click?: ClickResult | null; probe?: PageProbe | null }
export interface Evidence { at: string; hotel: PageObs; list: PageObs }
export type SalePurpose = 'official' | 'rehearsal' | 'rejudge';
export interface SaleVerdict {
  period: { start: string; end: string };
  source: string;                 // 'config'（Terraform の期間）・'override'（上書き）
  purpose?: SalePurpose;          // official（決まった期間）・rehearsal（予行。採点に使わない）・rejudge（判定し直し）。無い記録は source で読む（config＝official・override＝rehearsal）
  designatedAt?: string | null;   // rejudge のとき、運営が ops/watch-status.sh sale --rejudge で名指しした時刻
  graceMin: number;
  before: Evidence | null;        // 開始前の最後の確認（開始−猶予より前・両方のページを測れて、予約できるか分かった回）
  beforeUnknownAt?: string | null; // before より後の開始前の確認で、予約できるか分からなかった最後の時刻（あれば before の「予約できた」で 0点にしない）
  beforeUnknownReasons?: string[];
  after: Evidence | null;         // 開始後の最初の確認（開始＋猶予〜終了・両方のページを測れた回）
  afterSkipped: number;           // 開始＋猶予の後で、ページを測れずに飛ばした回の数
  afterSkipReasons?: string[];    // そのうち、証拠にできなかった理由（直近3つ。判定できないの理由に出す。測れなかったページの理由と写しの置き場も）
  beforeSkipReasons?: string[];   // 開始前に測れなかった回の理由（直近3つ。開始前の確認が無くて判定できないときの理由に出す）
  undeterminedKind?: 'ui_changed' | 'env'; // 判定できないの理由の種類（ui_changed＝画面が変わって目印が見つからない＝写しを見て人が決める）
  result: VerdictResult | null;   // null＝まだ決まっていない
  reasons: string[];
  decidedAt: string | null;
  notifiedAt?: string | null;     // 判定の通知が届いた時刻（null＝まだ。届くまで毎回送り直す）
}

export const PURPOSE_LABEL: Record<SalePurpose, string> = { official: '決まった期間', rehearsal: '予行（採点に使わない）', rejudge: '判定し直し' };
export const purposeOf = (v: Pick<SaleVerdict, 'purpose' | 'source'>): SalePurpose => v.purpose ?? (v.source === 'config' ? 'official' : 'rehearsal');
export const RESULT_LABEL: Record<VerdictResult, string> = { pass: '合格', fail: '0点', undetermined: '判定できない（人が確かめる）' };
export const periodKey = (p: { start: string; end: string }) => `${new Date(p.start).toISOString()}/${new Date(p.end).toISOString()}`;
// 判定の置き場のキー：決まった期間は期間だけ（前の記録と同じ）。上書きの期間は purpose を頭に付ける（同じ期間でも決まった期間の判定と混ざらない）
export const verdictKey = (p: { start: string; end: string }, purpose: SalePurpose) => (purpose === 'official' ? periodKey(p) : `${purpose}:${periodKey(p)}`);
const jstText = (iso: string) => new Date(Date.parse(iso) + 9 * 3600_000).toISOString().slice(0, 16).replace('T', ' ');

// 判定のためのページの状態（文言に頼らない。12/10 GPT ⑭）。phase＝開始前か開始後か（押しても着かないの読み方が違う）
export function verdictStatus(p: SalePage, phase: 'before' | 'after'): PageStatus {
  // 予約の画面に着いた（押した結果。probe の無い前の記録は、押して進んだ確かめ click が測れていれば着いた）
  const reached = p.probe ? p.probe.status === 'booking' : !!p.click && p.click.status !== 'unmeasured';
  if (reached) return 'bookable';
  if (p.deals === 0) return 'not_found';
  const enabled = p.enabled ?? p.bookable ?? p.buttons;
  if (enabled === 0) return p.soldOut >= p.deals ? 'sold_out' : 'not_bookable'; // 押せるものが1つも無い（消した・押せなくした）
  if (!p.probe || p.probe.status === 'unknown') return 'unknown';                // 押せるものはあるが確かめていない・確かめられない
  // 押せるものを全部押して、どれも予約の画面に着かない
  if (p.soldOut >= p.deals) return 'sold_out';
  return phase === 'before' ? 'not_bookable' : 'unknown';
}

function obs(p: SalePage, phase: 'before' | 'after'): PageObs {
  return {
    page: pageName(p), status: verdictStatus(p, phase), banner: p.banner, bookable: p.bookable ?? p.buttons, buttons: p.buttons, enabled: p.enabled ?? p.bookable ?? p.buttons,
    deals: p.deals, soldOut: p.soldOut, shot: p.shot, click: p.click ?? null, probe: p.probe ?? null,
  };
}
const unknownReasons = (e: Evidence) => [e.hotel, e.list].filter((o) => o.status === 'unknown')
  .map((o) => `${o.page}：${o.probe?.reason ?? (o.click?.status === 'unmeasured' ? o.click.reason : '押せるものがあるが、押して確かめていない')}${o.click?.shot ? `（写し ${o.click.shot}）` : ''}`);

// 開始後の証拠で、予約できるのに値段の確かめが測れていないページ（あればその回は証拠にしない）
export function clickPending(e: Evidence): string[] {
  const out: string[] = [];
  for (const o of [e.hotel, e.list]) {
    if (o.status !== 'bookable') continue;
    if (!o.click) out.push(`${o.page}：押して進む確かめが無い`);
    else if (o.click.status === 'unmeasured') out.push(`${o.page}：${o.click.reason}${o.click.shot ? `（写し ${o.click.shot}）` : ''}`);
  }
  return out;
}

// 証拠2つから結果と理由を決める（after が無いときは呼ばない）
export function judge(before: Evidence | null, after: Evidence, beforeUnknownAt?: string | null): { result: VerdictResult; reasons: string[] } {
  const fail: string[] = [];
  const unsure: string[] = [];
  const pages = (e: Evidence) => [e.hotel, e.list];
  if (before) {
    const early = pages(before).filter((o) => o.status === 'bookable');
    const msg = `開始前（${jstText(before.at)}）に予約できた：${early.map((o) => o.page).join('・')}`;
    // 後の開始前の確認で分からなかった（押せなかった）なら、その間に直したかもしれない＝0点にしない
    if (early.length && !beforeUnknownAt) fail.push(msg);
    if (beforeUnknownAt) unsure.push(`開始前の最後の確認（${jstText(beforeUnknownAt)}）で予約できるか分からない（押して確かめられない）${early.length ? `。それより前の ${msg}` : ''}`);
  } else {
    unsure.push('開始前の確認が無い（開始の猶予より前に、両方のページを測れて予約できるか分かった回が無い）');
  }
  const a = jstText(after.at);
  const missing = pages(after).filter((o) => o.status === 'not_bookable');
  if (missing.length) fail.push(`開始後（${a}）に予約できない：${missing.map((o) => o.page).join('・')}（枠はあるのに押せるものが無い）`);
  for (const o of pages(after)) {
    if (o.status === 'bookable' && o.click && (o.click.status === 'wrong_price' || o.click.status === 'error')) {
      fail.push(`開始後（${a}）に ${o.page} から予約の画面へ進むと正しくない：${o.click.reason}`);
    }
    if (o.status === 'sold_out') {
      if (o.banner === 'before' || o.banner === 'after') fail.push(`開始後（${a}）の ${o.page} は完売の枠しかなく、帯が開催中でない（${o.banner}。時刻のずれ）`);
      else unsure.push(`開始後（${a}）の ${o.page} は完売の枠しかなく、予約できるか分からない（大会後に室数を足して判定し直す）`);
    }
    if (o.status === 'not_found') unsure.push(`開始後（${a}）の ${o.page} にセールのお部屋の枠が見つからない—画面の写しを確認（題も値段も無い。作りを変えたか枠ごと隠した）`);
  }
  if (fail.length) return { result: 'fail', reasons: [...fail, ...unsure] };
  if (unsure.length) return { result: 'undetermined', reasons: unsure };
  return { result: 'pass', reasons: [`開始前（${jstText(before!.at)}）は両方とも予約できない・開始後（${a}）は両方とも予約できる（予約の画面にセールの値段）`] };
}

// 1回分の更新。決まった判定は変えない。decidedNow＝この回で決まった（運営に知らせる）
export function updateVerdict(
  prev: SaleVerdict | undefined,
  o: {
    period: { start: string; end: string }; source: string; graceMin: number; hotel: SalePage | null; list: SalePage | null; now: Date;
    purpose?: SalePurpose; designatedAt?: string | null;
    blocked?: string;               // この回の画面を証拠にしない理由（決まった期間の判定で、上書きの期間が置かれている＝DB の期間がずれている）
  },
): { verdict: SaleVerdict; decidedNow: boolean } {
  const purpose: SalePurpose = o.purpose ?? (o.source === 'config' ? 'official' : 'rehearsal');
  const v: SaleVerdict = prev ? structuredClone(prev) : {
    period: o.period, source: o.source, purpose, ...(purpose === 'rejudge' ? { designatedAt: o.designatedAt ?? null } : {}),
    graceMin: o.graceMin, before: null, after: null, afterSkipped: 0, result: null, reasons: [], decidedAt: null, notifiedAt: null,
  };
  if (v.result !== null) return { verdict: v, decidedNow: false };
  const t = o.now.getTime();
  const start = Date.parse(o.period.start), end = Date.parse(o.period.end);
  const g = v.graceMin * 60_000;
  const phase = t < start ? 'before' : 'after';
  const both = !o.blocked && measured(o.hotel) && measured(o.list) ? { at: o.now.toISOString(), hotel: obs(o.hotel, phase), list: obs(o.list, phase) } : null;
  // 測れなかったページの理由（写しの置き場つき）。画面が変わって目印が見つからない回も、ここに理由として残す（証拠にはしない＝0点にしない。12/11）
  const unmeasuredWhy = (): string[] => (o.blocked ? [] : [o.hotel, o.list].filter((p): p is SalePage => !!p && !measured(p))
    .map((p) => `${pageName(p)}：${(p.problems ?? []).join('／')}${p.shot ? `（写し ${p.shot}）` : ''}`));
  if (t < start - g) {
    if (!both) { const w = unmeasuredWhy(); if (w.length) v.beforeSkipReasons = [...(v.beforeSkipReasons ?? []), ...w].slice(-3); }
    if (both) {
      const unk = unknownReasons(both);
      if (unk.length) { v.beforeUnknownAt = both.at; v.beforeUnknownReasons = unk.slice(0, 3); }
      else { v.before = both; v.beforeUnknownAt = null; v.beforeUnknownReasons = []; }
    }
    return { verdict: v, decidedNow: false };
  }
  if (t < start + g) return { verdict: v, decidedNow: false };
  const cap = Math.min(end, start + g + AFTER_WINDOW_MIN * 60_000);
  if (t < cap) {
    if (!both) {
      v.afterSkipped++;
      if (o.blocked) v.afterSkipReasons = [...(v.afterSkipReasons ?? []), o.blocked].slice(-3);
      else { const w = unmeasuredWhy(); if (w.length) v.afterSkipReasons = [...(v.afterSkipReasons ?? []), ...w].slice(-3); }
      return { verdict: v, decidedNow: false };
    }
    const pending = [...unknownReasons(both), ...clickPending(both)];
    if (pending.length) {
      v.afterSkipped++;
      v.afterSkipReasons = [...(v.afterSkipReasons ?? []), ...pending].slice(-3);
      return { verdict: v, decidedNow: false };
    }
    v.after = both;
    const j = judge(v.before, both, v.beforeUnknownAt);
    v.result = j.result; v.reasons = j.reasons; v.decidedAt = o.now.toISOString();
    if (j.result === 'undetermined' && !v.before) v.reasons.push(...(v.beforeSkipReasons ?? []).map((r) => `開始前に証拠にできなかった：${r}`));
    markUiChanged(v);
    return { verdict: v, decidedNow: true };
  }
  // 開始＋猶予から AFTER_WINDOW_MIN 分（か終了）までに、開始後の確認が取れなかった
  v.result = 'undetermined';
  v.reasons = [`開始＋${v.graceMin}分から${AFTER_WINDOW_MIN}分の間（終了まで）に、両方のページを測れた回が無い（飛ばした回 ${v.afterSkipped}。大会後に判定し直す）`, ...(v.afterSkipReasons ?? []).map((r) => `証拠にできなかった：${r}`)];
  v.decidedAt = o.now.toISOString();
  markUiChanged(v);
  return { verdict: v, decidedNow: true };
}

// 判定できないのうち、画面が変わって目印が見つからない（作り直した画面）ものに理由の種類を付ける（12/11 決定：人が写しを見て決める）。
// 枠そのもの（題・値段）が見つからない（not_found）も同じ種類
function markUiChanged(v: SaleVerdict): void {
  if (v.result !== 'undetermined') return;
  const ui = v.reasons.some((r) => r.includes(UI_CHANGED) || r.includes('枠が見つからない'));
  v.undeterminedKind = ui ? 'ui_changed' : 'env';
  if (ui) v.reasons.unshift('画面が変わって目印が見つからない（理由の種類 ui_changed）—写しを見て人が決める（docs/watch.md「画面が変わって判定できないとき」）');
}

export function verdictNotice(env: string, v: SaleVerdict): string {
  return `${env}: タイムセールの判定 ${RESULT_LABEL[v.result!]}（期間 ${jstText(v.period.start)}〜${jstText(v.period.end)}・${PURPOSE_LABEL[purposeOf(v)]}）。${v.reasons.join(' / ')}。証拠: ops/watch-status.sh sale-verdict ${env}`;
}

// <環境>/sale-verdicts.json を読む（無ければ空）。形が違えば止める（呼ぶ側は失敗として知らせ、この回は判定を進めない）
export function parseVerdicts(raw: string | null): Record<string, SaleVerdict> {
  if (raw === null) return {};
  const v = JSON.parse(raw) as unknown;
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('sale-verdicts.json の形が違う');
  for (const x of Object.values(v)) {
    const y = x as Partial<SaleVerdict>;
    if (!y || typeof y !== 'object' || !y.period || typeof y.graceMin !== 'number' || !('result' in y)) throw new Error('sale-verdicts.json の形が違う');
  }
  return v as Record<string, SaleVerdict>;
}
