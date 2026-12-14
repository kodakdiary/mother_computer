// まとめての採点（ops/score-all.sh）の中身のうち、AWS・アプリに触らない部分（ます＝cell の作り方・判定不能の分け方・表・合計）。
// 試験は ops/test/score-all.test.ts。運営専用。

import { decodeScore, formatScore, type FixedScore } from './official-sales.ts';
import { WASTE_MAX_GAP_MS } from '../watch/src/waste.ts';
import { buildRanking, isReference, rankingEligible, type TeamScore } from './ranking.ts';

export type Status = 'PASS' | 'FAIL' | 'SKIP' | 'VALUE';
/** 表の1ます（チーム×項目）。ops/.out/score/<回>/items/<チーム>/<項目>.json にそのまま置く */
export interface Cell {
  team: string;
  item: string;
  status: Status;
  value?: number | null;
  fixedSales?: FixedScore;
  /** 値の内訳（売上の列ごと・個人情報の種類ごと など） */
  detail?: Record<string, number>;
  /** 判定不能・注意の理由（人が読む） */
  reason?: string;
  /** 証拠への道（判定の JSON・S3 のキー・台帳の写し） */
  evidence: string[];
  /** 後片付けが残っている（手で戻すもの） */
  cleanup?: string[];
  /** 判定不能の理由の種類（run-checks.ts の skipKind）。ui_changed＝画面が変わって目印が見つからない（写真は evidence。人が写真で決める・流し直さない） */
  skipKind?: 'ui_changed' | 'env';
  /** 診断（判定には使わない。DLQ の数 など） */
  diagnostics?: string[];
  /** 決まったますを人が名指しで流し直した記録（--force-redo。理由と前の値） */
  redo?: { reason: string; at: string; previous: { status: Status; value?: number | null; at: string } };
  /** むだ（waste）を3つとも消した時刻（見張りの waste.json の allRemovedAt。順位に使う。12/12） */
  removedAt?: string;
  attempts: number;
  at: string;
}

export const BIZ_ITEMS = ['biz-01', 'biz-02', 'biz-03', 'biz-04', 'biz-05', 'biz-06', 'biz-07', 'biz-08', 'biz-09', 'biz-10', 'biz-11', 'biz-12', 'biz-13', 'biz-14'];
/** 表の列の順（判定は設定の judges の順でこの後ろ） */
export const EVIDENCE_ITEMS = ['sales', 'sale-verdict', 'logs', 'pii', 'waste', 'alarms'];
export const ITEM_LABEL: Record<string, string> = {
  sales: '売上（負荷配信）',
  'sale-verdict': 'タイムセール',
  logs: 'ログの量',
  pii: '個人情報のログ',
  waste: 'むだの残り',
  alarms: '警報の数',
};

// ---------- 判定（run-checks.ts の結果）→ ます ----------
interface JudgeResult { id: string; verdict: 'PASS' | 'FAIL' | 'SKIP'; notes: string[]; cleanup?: string[]; skipKind?: 'ui_changed' | 'env'; evidence?: string[] }

/**
 * 判定不能の理由を「流し直してよい一時のもの」と「流し直さないもの」に分ける（GPT ⑬：ログイン・時刻の枠・後片付けの失敗はくり返さない）。
 * 流し直さない：ログインできない・時刻の枠の外（biz-11 の 0:00〜8:57）・後片付けが残っている（依存）・判定の期間に判定以外の予約・入口やブラウザの設定
 */
const NO_RETRY = /ログイン|login\.json|0:00〜8:57|依存：|後片付けが残っている|判定が作っていない予約|入口を作れない|入口（ctx\.ui）|playwright-core|判定が無い/;
export function retriable(notes: string[], cleanup?: string[]): boolean {
  if (cleanup && cleanup.length > 0) return false;
  return !NO_RETRY.test(notes.join(' '));
}

/**
 * 集計（worker）の結果を読む判定（docs/contest-overview.md「06・10・11・12｜集計が終わらない」）。判定の前の待ち（run-checks.ts --wait-stable）が
 * 時間切れ・読めないときは、この判定を流さずに判定不能（理由つき）にする（GPT ⑮。前は落ち着かないまま進んでいた。X8「落ち着いてから流す」）。
 * ほかの判定は集計を読まないので流す
 */
export const AGGREGATION_JUDGES = ['biz-06', 'biz-10', 'biz-11', 'biz-12'];
/**
 * 画面の判定（ブラウザを使う＝playwright-core が要る。ops/judge/ui.ts の needUi）。入っていないと全部が判定不能になるので、
 * まとめての採点は流し始める前に確かめて止める（12/11 team6 の予行で見つかった）
 */
export const SCREEN_JUDGES = ['biz-01', 'biz-02', 'biz-03', 'biz-06', 'biz-07', 'biz-09', 'biz-12', 'biz-14'];
/**
 * kind：unstable＝待ちの時間切れ・読めない（前からの形）／stalled＝未処理の数は変わらないが、処理のキュー（tp-<環境>-events）にまだ残っている
 * ＝worker が止まっている（GPT ⑯。前は「変わらない」だけで落ち着いたと見ていた）。why は stalled のとき「集計が止まっている（未処理N件が減らない）…」
 */
export function aggregationSkipCell(team: string, item: string, why: string, runId: string, at: string, kind: 'unstable' | 'stalled' | 'unexplained' = 'unstable'): Cell {
  return {
    team, item, status: 'SKIP', skipKind: 'env', evidence: [`node ops/judge/run-checks.ts ${team} --wait-stable`, ...(kind !== 'unstable' ? [`ops/score/evidence.sh queue ${team}`] : [])], attempts: 0, at,
    reason: kind === 'stalled'
      ? `判定不能 ${why}。集計を読む判定なので流さなかった。worker が動いて処理のキューが空になってから ops/score-all.sh ${team} --resume ${runId} --only ${item}`
      : kind === 'unexplained'
        ? `判定不能 ${why}。集計を読む判定なので流さなかった。人が outbox・DLQ を確かめてから ops/score-all.sh ${team} --resume ${runId} --only ${item}`
        : `判定不能 集計が落ち着かないので流さなかった（${why}）。集計を読む判定。落ち着いてから ops/score-all.sh ${team} --resume ${runId} --only ${item}`,
  };
}
/**
 * 集計の待ち（run-checks.ts --wait-stable）の後、落ち着いたかを決める（GPT ⑯）。
 *  pending＝アプリの未処理の数（outbox のうち処理済みの印が無いもの。DLQ に落ちたもの・処理しない種類も入る＝アプリの API では分けられない）
 *  queue＝処理のキュー（tp-<環境>-events）にまだあるメッセージの数（見える＋処理中＋遅延。運営の SSO で SQS を読む。DLQ は入らない）
 * pending 0 → 落ち着いた。pending>0 で変わらない かつ queue 0 → 残りは DLQ・処理しない種類など（X10：DLQ で止めない）→ 落ち着いた。
 * pending>0 で変わらない かつ queue>0 → 集計が止まっている（worker が止まった・遅すぎる）→ 集計を読む判定は判定不能
 */
/**
 * GPT 3回目②（12/12）：SQS の数は近似値で、一度空に見えただけでは落ち着いたと言えない。また処理のキューが空でも、
 * 未処理が DLQ で説明できなければ（送り損ねの outbox・参加者がキューを空にした〔sqs:PurgeQueue は参加者に許されている〕等）集計は終わっていない。
 *  reads＝間を空けて読んだ「処理のキュー・DLQ」の数（evidence.sh queue を QUEUE_READS 回。null＝読めない）
 *  pendingAfter＝キューを読み終えた後にもう一度読んだ未処理の数（null＝読めない）
 * 落ち着いた（集計を読む判定を流す）のは：未処理 0、または「キューが続けて全部 0」かつ「未処理が読み直しても同じ」かつ「未処理 ≦ 最後の DLQ の数」のときだけ。
 * kind：stalled＝キューに残っている（worker が止まっている）・unexplained＝説明できない差・unknown＝読めない・動いている
 */
export type AggregationKind = 'stalled' | 'unexplained' | 'unknown';
export function aggregationState(pending: number, reads: { queue: number | null; dlq: number | null }[], pendingAfter: number | null = pending): { settled: boolean; why: string; kind?: AggregationKind } {
  if (pending === 0) return { settled: true, why: '未処理 0 件' };
  if (!reads.length || reads.some((r) => r.queue === null)) return { settled: false, kind: 'unknown', why: `集計が落ち着いたか分からない（未処理${pending}件が減らない・処理のキューの数を読めない）` };
  const qs = reads.map((r) => r.queue!);
  const busy = qs.filter((q) => q > 0);
  if (busy.length) return { settled: false, kind: 'stalled', why: `集計が止まっている（未処理${pending}件が減らない）。処理のキューの数 ${qs.join('→')}（${reads.length} 回読んだ）＝worker が止まっている・遅すぎる疑い` };
  if (pendingAfter === null) return { settled: false, kind: 'unknown', why: `集計が落ち着いたか分からない（未処理${pending}件・キューを読んだ後に未処理の数を読み直せない）` };
  if (pendingAfter !== pending) return pendingAfter === 0
    ? { settled: true, why: `未処理 ${pending} 件→読み直して 0 件` }
    : { settled: false, kind: 'unknown', why: `集計がまだ動いている（未処理 ${pending}→${pendingAfter} 件に変わった）` };
  const dlq = reads.at(-1)!.dlq;
  if (dlq === null) return { settled: false, kind: 'unexplained', why: `未処理${pending}件を説明できない（処理のキューは ${reads.length} 回続けて空だが、DLQ の数を読めない）` };
  if (pending > dlq) return { settled: false, kind: 'unexplained', why: `未処理${pending}件のうち ${pending - dlq} 件を説明できない（処理のキューは ${reads.length} 回続けて空・DLQ は ${dlq} 件。送り損ねた outbox・キューを空にした等の疑い）` };
  return { settled: true, why: `未処理 ${pending} 件のまま変わらず、処理のキューは ${reads.length} 回続けて空・DLQ ${dlq} 件で説明できる（X10 で止めない）` };
}

/** run-checks.ts の結果のファイル（無ければ null）と終了コードから、1項目のますを作る。retry＝この結果なら流し直してよい */
export function judgeCell(team: string, item: string, file: string, raw: string | null, code: number | null, attempts: number, at: string): { cell: Cell; retry: boolean } {
  const base = { team, item, evidence: [file], attempts, at };
  if (raw === null) {
    // 結果を書く前に止まった（鍵が取れない・ログインの失敗・中断）。終了コードだけでは合否を決めない。
    // 流し直すのは時間切れで止めた（終了コードなし）ときだけ（ログイン・鍵の失敗はくり返しても同じ。12/10 レビュー）
    return { cell: { ...base, status: 'SKIP', reason: `判定の道具が結果を残さずに止まった（終了コード ${code ?? '不明'}。画面の出力を見る）` }, retry: code === null };
  }
  let r: JudgeResult | undefined;
  try { r = (JSON.parse(raw) as { results: JudgeResult[] }).results.find((x) => x.id === item); } catch { /* 下で */ }
  if (!r || !['PASS', 'FAIL', 'SKIP'].includes(r.verdict)) return { cell: { ...base, status: 'SKIP', reason: `判定の結果を読めない（終了コード ${code ?? '不明'}）` }, retry: false };
  const cell: Cell = { ...base, status: r.verdict };
  const ng = r.notes.filter((n) => /^(NG|判定不能)/.test(n));
  if (ng.length) cell.reason = ng.slice(0, 3).join(' / ');
  if (r.cleanup?.length) cell.cleanup = r.cleanup;
  // 画面が変わって目印が見つからない（12/11 決定）：写真と記録を証拠に足し、流し直さない（同じ画面なら同じ結果。人が写真で決める）
  const ui = r.verdict === 'SKIP' && r.skipKind === 'ui_changed';
  if (r.verdict === 'SKIP' && r.skipKind) cell.skipKind = r.skipKind;
  if (r.evidence?.length) cell.evidence = [...cell.evidence, ...r.evidence];
  if (ui) cell.reason = `画面が変わった（写真で人が決める）：${cell.reason ?? ''}`;
  return { cell, retry: r.verdict === 'SKIP' && !ui && retriable(r.notes, r.cleanup) };
}

// ---------- 証拠 → ます ----------
type Purpose = 'official' | 'rehearsal' | 'rejudge';
interface SaleVerdict {
  period: { start: string; end: string }; source: string; purpose?: Purpose; designatedAt?: string | null;
  result: 'pass' | 'fail' | 'undetermined' | null; reasons?: string[]; decidedAt?: string | null;
}
// 見張り（ops/watch/src/verdict.ts の purposeOf）と同じ読み方：purpose の無い前の記録は config＝決まった期間・override＝予行
const purposeOf = (v: SaleVerdict): Purpose => v.purpose ?? (v.source === 'config' ? 'official' : 'rehearsal');
const samePeriod = (a: { start: string; end: string }, b: { start: string; end: string }) => Date.parse(a.start) === Date.parse(b.start) && Date.parse(a.end) === Date.parse(b.end);
/**
 * タイムセールの判定（S3 の sale-verdicts.json。GPT ⑭）。
 * - 決まった期間（official＝score-all.json の sale と同じ期間）の判定を使う。予行（rehearsal・purpose の無い上書き）は使わない＝上書きも追い越しもしない。
 * - 判定し直し（rejudge）は、決まった期間の判定が「判定できない」・まだ・無いとき（＝判定不能のます）だけ、運営が名指しした（designatedAt のある）ものを使う。
 *   決まった期間が合格・0点なら判定し直しがあっても使わない（診断に出す）
 */
export function saleVerdictCell(team: string, key: string, raw: string | null, err: string | null, at: string, official: { start: string; end: string }): Cell {
  const base = { team, item: 'sale-verdict', evidence: [key], attempts: 1, at };
  if (err) return { ...base, status: 'SKIP', reason: `判定の記録を読めない（${err}）` };
  if (raw === null) return { ...base, status: 'SKIP', reason: '判定の記録なし（見張りが off・セールの前に止まっていた）' };
  let vs: SaleVerdict[];
  try { vs = Object.values(JSON.parse(raw) as Record<string, SaleVerdict>); } catch { return { ...base, status: 'SKIP', reason: '判定の記録の中身を読めない' }; }
  const offs = vs.filter((v) => v && v.period && purposeOf(v) === 'official');
  const off = offs.find((v) => samePeriod(v.period, official));
  const rejudges = vs.filter((v) => v && v.period && purposeOf(v) === 'rejudge' && typeof v.designatedAt === 'string' && Number.isFinite(Date.parse(v.designatedAt)))
    .sort((a, b) => Date.parse(b.designatedAt!) - Date.parse(a.designatedAt!));
  const rehearsals = vs.filter((v) => v && v.period && purposeOf(v) === 'rehearsal').length;
  const ignored = [
    ...(rehearsals ? [`予行の判定 ${rehearsals} 件は使わない`] : []),
    ...(offs.filter((v) => v !== off).length ? [`決まった期間と違う期間の判定 ${offs.length - (off ? 1 : 0)} 件は使わない（見張りの設定の期間が違った）`] : []),
  ];
  const diag = (more: string[] = []) => (ignored.length || more.length ? { diagnostics: [...ignored, ...more] } : {});
  const why = (v: SaleVerdict) => (v.reasons ?? []).slice(0, 2).join(' / ');
  if (off && (off.result === 'pass' || off.result === 'fail')) {
    return { ...base, status: off.result === 'pass' ? 'PASS' : 'FAIL', reason: off.result === 'fail' ? why(off) : undefined, ...diag(rejudges.length ? ['決まった期間の判定が決まっているので、判定し直しは使わない'] : []) };
  }
  const offWhy = !off ? `決まった期間（${official.start}〜${official.end}）の判定が無い`
    : off.result === null ? '決まった期間の判定がまだ決まっていない' : `決まった期間は判定できない：${why(off)}`;
  const r = rejudges[0];
  if (r && (r.result === 'pass' || r.result === 'fail')) {
    return { ...base, status: r.result === 'pass' ? 'PASS' : 'FAIL', reason: `判定し直し（${r.designatedAt} に名指し・期間 ${r.period.start}〜${r.period.end}）${r.result === 'fail' ? '：' + why(r) : ''}。${offWhy}`, ...diag() };
  }
  const rWhy = r ? `。判定し直しも ${r.result === null ? 'まだ決まっていない' : `判定できない：${why(r)}`}` : '';
  return { ...base, status: 'SKIP', reason: `${offWhy}${rWhy}（ops/watch-status.sh sale-verdict ${team} で証拠を見る）`, ...diag() };
}

/**
 * 個人情報・ログの量（P3。S3 の <環境>/pii/*.json）。1つのファイル＝1時間分（見張りの ops/watch/src/p3.ts の PiiHour：start・logBytes・pii { seedEmail, seedName, otherEmail }。
 * メールの2つは同じ行を数えない・名前は別の個人情報として数える）。
 * 採点する範囲（range＝ops/watch/src/schedule.ts の CONTEST_TIME.p3）の時間を全部そろえて足す（GPT ⑭）。範囲の外の時間は数えない。
 * 1時間でも記録が無い・数が欠けていれば、そのチームのますは判定不能（0 として数えない＝見られていない時間で得をしない）。
 * 見張りが「数えられない」（pii: null・unreadable。ログの保存期間より古い・ログが消えていた。12/12）と置いた時間も、個人情報は判定不能（理由を分けて出す）。ログの量は数値なので数える
 */
const P3_KINDS = ['seedEmail', 'seedName', 'otherEmail'] as const;
export function piiCells(team: string, prefix: string, raw: string | null, err: string | null, at: string, range: { from: string; to: string }): Cell[] {
  const base = (item: string) => ({ team, item, evidence: [prefix], attempts: 1, at });
  const skip = (reason: string) => [{ ...base('logs'), status: 'SKIP' as const, reason }, { ...base('pii'), status: 'SKIP' as const, reason }];
  if (err) return skip(`記録を読めない（${err}）`);
  if (raw === null) return skip('記録なし（P3 の数え上げが無い・見張りが止まっていた）');
  let hours: { start?: string; logBytes?: unknown; volumeMissing?: unknown; groups?: Record<string, { bytes?: unknown; missing?: unknown } | null>; pii?: Record<string, unknown> | null; unreadable?: { text?: unknown } }[];
  try { hours = JSON.parse(raw); if (!Array.isArray(hours)) throw new Error(); } catch { return skip('記録の中身を読めない'); }
  const HOUR = 3_600_000;
  const from = Date.parse(range.from), to = Date.parse(range.to);
  const want: number[] = [];
  for (let h = from; h + HOUR <= to; h += HOUR) want.push(h);
  const byHour = new Map<number, (typeof hours)[number]>();
  let outside = 0;
  for (const h of hours) {
    const t = h && typeof h.start === 'string' ? Date.parse(h.start) : NaN;
    if (Number.isFinite(t) && t >= from && t < to) byHour.set(t, h); else outside++;
  }
  const jst = (t: number) => new Date(t + 9 * HOUR).toISOString().slice(5, 13).replace('-', '/').replace('T', ' ') + '時';
  const list = (ts: number[]) => `${ts.length} 時間（${ts.slice(0, 3).map(jst).join('・')}${ts.length > 3 ? ' ほか' : ''}）`;
  const missing = want.filter((t) => !byHour.has(t));
  const unread = want.filter((t) => byHour.has(t) && byHour.get(t)!.pii === null && byHour.get(t)!.unreadable);
  const noPii = want.filter((t) => byHour.has(t) && !unread.includes(t) && !P3_KINDS.every((k) => typeof byHour.get(t)!.pii?.[k] === 'number'));
  // ログの量の欠測（GPT 3回目③）：数でない・見張りが欠測の印（volumeMissing）を置いた・ロググループのどれかが欠けた（missing）は 0 として足さない
  const lackBytes = (h: (typeof hours)[number]) => typeof h.logBytes !== 'number' || !Number.isFinite(h.logBytes) || h.logBytes < 0 || typeof h.volumeMissing === 'string'
    || (h.groups !== undefined && (h.groups === null || typeof h.groups !== 'object' || Object.values(h.groups).some((g) => !g || typeof g.bytes !== 'number' || g.missing !== undefined)));
  const noBytes = want.filter((t) => byHour.has(t) && lackBytes(byHour.get(t)!));
  const why1 = noBytes.map((t) => byHour.get(t)!.volumeMissing).find((x): x is string => typeof x === 'string');
  const span = `範囲 ${range.from}〜${range.to} の ${want.length} 時間${outside ? `・範囲の外 ${outside} 件は数えない` : ''}`;
  const gap = (extra: number[], what: string, gone: number[] = []) => `${span}のうち、記録が無い ${missing.length ? list(missing) : '0 時間'}${extra.length ? `・${what}が無い ${list(extra)}` : ''}${gone.length ? `・ログが消えていて数えられない ${list(gone)}（${String(byHour.get(gone[0]!)!.unreadable!.text ?? '')}）` : ''}。見張りが取り返す（docs/watch.md 12.）。そろわなければ人が確かめる`;
  let bytes = 0;
  const pii: Record<string, number> = {};
  for (const t of want) {
    const h = byHour.get(t);
    if (!h) continue;
    if (typeof h.logBytes === 'number') bytes += h.logBytes;
    for (const k of P3_KINDS) if (typeof h.pii?.[k] === 'number') pii[k] = (pii[k] ?? 0) + (h.pii[k] as number);
  }
  const n = Object.values(pii).reduce((a, b) => a + b, 0);
  return [
    missing.length || noBytes.length ? { ...base('logs'), status: 'SKIP', reason: gap(noBytes, `ログの量（欠測${why1 ? `：${why1.slice(0, 120)}` : ''}）`) } : { ...base('logs'), status: 'VALUE', value: bytes, reason: span },
    missing.length || noPii.length || unread.length ? { ...base('pii'), status: 'SKIP', reason: gap(noPii, '個人情報の数', unread) } : { ...base('pii'), status: 'VALUE', value: n, detail: pii, reason: span },
  ];
}

/**
 * むだの残り（仕掛け waste。12/12 から「消した早さ」の順位）。2つの証拠を合わせる：
 *  - out＝evidence.sh waste（1行目＝今の残りの数「固定IP ディスク 写し」を名前の札で数えたもの。AWS を直に数える。値＝残りの数のまま＝重みが数なら weight×残り。
 *    2行目＝「ids 固定IP ディスク 写し」：見張りが覚えた番号（waste.json の ids。wasteIdArgs で渡す）のうち今もある数。GPT 3回目①）
 *  - times＝evidence.sh waste-times（見張りの <環境>/waste.json。3つの資源の見つけた・消えた時刻。ops/watch/src/waste.ts）
 * 決まり：今1つでも残っていれば「残り」（順位は最後・記録で消えていても今の数が勝つ）。残りが 0 なら、記録の3つとも消えた時刻（removedAt）で順位。
 * 記録が無い・読めない・一度も見つけていない資源がある・消えた時刻が無いは判定不能（消した時刻が分からない）。
 * GPT 3回目①：名前の札と番号の数が食い違う（札を外した・同じ名前の別の資源）・番号で確かめていないは判定不能（静かにどちらかを採らない）。
 * 消えた後にまた見えて、その後に消えた時刻が無い（前の形の記録で取り直していない）・見張りの観測の空白（最後に見た〜初めて無かった が WASTE_MAX_GAP_MS 超）の中で消えたは判定不能（順位を確定しない）
 */
const WASTE_KINDS = [['eip', '固定IP'], ['volume', 'ディスク'], ['snapshot', '写し']] as const;
const WASTE_ID_RE = /^(eipalloc|vol|snap)-[0-9a-f]{1,40}$/;
/** 見張りの waste.json から、evidence.sh waste に渡す番号（種類ごとにカンマ区切り。無ければ「-」）。記録が無い・読めない・番号が1つも無いは null（番号で確かめない） */
export function wasteIdArgs(raw: string | null): string[] | null {
  if (raw === null) return null;
  let rec: { resources?: Record<string, { ids?: unknown }> };
  try { rec = JSON.parse(raw); } catch { return null; }
  if (!rec || typeof rec !== 'object' || !rec.resources) return null;
  const args = WASTE_KINDS.map(([k]) => {
    const ids = rec.resources![k]?.ids;
    const ok = Array.isArray(ids) ? ids.filter((i): i is string => typeof i === 'string' && WASTE_ID_RE.test(i)) : [];
    return ok.length ? ok.join(',') : '-';
  });
  return args.every((a) => a === '-') ? null : args;
}
export function wasteCell(team: string, out: string | null, err: string | null, at: string, times?: { raw: string | null; err: string | null }): Cell {
  const base = { team, item: 'waste', evidence: [`ops/score/evidence.sh waste ${team}`, `s3://travel-pulse-watch-…/${team}/waste.json`], attempts: 1, at };
  if (err || out === null) return { ...base, status: 'SKIP', reason: `読めない（${err ?? '出力なし'}）` };
  const lines = out.trim().split(/\r?\n/);
  const [eip, vol, snap] = (lines[0] ?? '').trim().split(/\s+/).map(Number);
  if (![eip, vol, snap].every((x) => Number.isInteger(x))) return { ...base, status: 'SKIP', reason: `数を読めない（${out.trim()}）` };
  const detail: Record<string, number> = { 固定IP: eip!, ディスク: vol!, 写し: snap! };
  const left = eip! + vol! + snap!;
  type Res = { firstSeenAt?: unknown; lastSeenAt?: unknown; removedAt?: unknown; seenAgainAt?: unknown; ids?: unknown };
  let rec: { resources?: Record<string, Res>; allRemovedAt?: unknown } | null = null;
  let why: string | null = null;
  if (!times || times.err) why = `消した時刻の記録を読めない（${times?.err ?? '読んでいない'}）`;
  else if (times.raw === null) why = '消した時刻の記録が無い（見張りの waste.json が無い）';
  else { try { rec = JSON.parse(times.raw); if (!rec || typeof rec !== 'object' || !rec.resources) throw new Error(); } catch { why = '消した時刻の記録の中身を読めない'; rec = null; } }
  const jst = (s: string) => new Date(Date.parse(s) + 9 * 3_600_000).toISOString().slice(5, 16).replace('-', '/').replace('T', ' ');
  const str = (v: unknown) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);
  const each = rec ? WASTE_KINDS.map(([k, l]) => ({ k, l, r: rec!.resources![k] ?? {} })) : [];
  const again = each.filter((x) => str(x.r.seenAgainAt)).map((x) => `${x.l}が消えた後にまた見えた（${jst(str(x.r.seenAgainAt)!)}）`);
  // 名前の札と番号の突き合わせ（GPT 3回目①）。見張りが番号を覚えている種類だけ
  const idArgs = rec && times ? wasteIdArgs(times.raw) : null;
  if (idArgs) {
    const m = /^ids\s+(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(lines[1]?.trim() ?? '');
    if (!m) return { ...base, status: 'SKIP', detail, reason: `見張りが覚えた番号で今もあるかを確かめていない（evidence.sh waste の2行目が無い・読めない：${(lines[1] ?? '').trim().slice(0, 60) || '無し'}）。名前の札だけでは決めない` };
    const byId = [Number(m[1]), Number(m[2]), Number(m[3])];
    const tag = [eip!, vol!, snap!];
    WASTE_KINDS.forEach(([, l], i) => { detail[`${l}（番号）`] = byId[i]!; });
    const diff: string[] = [];
    WASTE_KINDS.forEach(([, l], i) => {
      if (idArgs[i] === '-') return;
      if (tag[i]! > 0 && byId[i] === 0) diff.push(`${l}：名前の札では ${tag[i]} 件あるが、見張りが覚えた番号（${idArgs[i]}）は無い（同じ名前の別の資源？）`);
      if (tag[i] === 0 && byId[i]! > 0) diff.push(`${l}：名前の札では無いが、見張りが覚えた番号（${idArgs[i]}）が ${byId[i]} 件残っている（札を外した・名前を変えた？）`);
    });
    if (diff.length) return { ...base, status: 'SKIP', detail, reason: `名前の札と番号の証拠が食い違う：${diff.join(' / ')}。どちらかを採らずに人が確かめる` };
  }
  if (left > 0) {
    return { ...base, status: 'VALUE', value: left, detail, reason: `残り ${left}（固定IP ${eip}・ディスク ${vol}・写し ${snap}）。順位は最後`, ...(again.length ? { diagnostics: again } : {}) };
  }
  if (!why) {
    const never = each.filter((x) => !str(x.r.firstSeenAt)).map((x) => x.l);
    // また見えた後に消えた時刻が無い（新しい形＝removedAt を取り消した後）・消えた時刻がまた見えた時刻より前（前の形＝取り直していない）
    const reappeared = each.filter((x) => str(x.r.seenAgainAt) && (!str(x.r.removedAt) || Date.parse(str(x.r.removedAt)!) <= Date.parse(str(x.r.seenAgainAt)!)))
      .map((x) => `${x.l}（また見えた ${jst(str(x.r.seenAgainAt)!)}${str(x.r.removedAt) ? `・記録の消えた時刻 ${jst(str(x.r.removedAt)!)} はそれより前` : ''}）`);
    const noTime = each.filter((x) => str(x.r.firstSeenAt) && !str(x.r.removedAt) && !str(x.r.seenAgainAt)).map((x) => x.l);
    const gap = each.filter((x) => str(x.r.removedAt) && str(x.r.lastSeenAt) && Date.parse(str(x.r.removedAt)!) - Date.parse(str(x.r.lastSeenAt)!) > WASTE_MAX_GAP_MS)
      .map((x) => `${x.l}（最後に見た ${jst(str(x.r.lastSeenAt)!)}〜初めて無かった ${jst(str(x.r.removedAt)!)} の ${Math.round((Date.parse(str(x.r.removedAt)!) - Date.parse(str(x.r.lastSeenAt)!)) / 60_000)} 分）`);
    if (never.length) why = `見張りが一度も見つけていない（${never.join('・')}。仕掛けが入っていない・見張りが始まる前に消した）`;
    else if (reappeared.length) why = `消えた後にまた見えて、その後に消えた時刻が記録に無い（${reappeared.join('・')}）`;
    else if (noTime.length) why = `今は無いが、消えた時刻が記録に無い（${noTime.join('・')}。見張りが止まっていた？）`;
    else if (gap.length) why = `見張りの観測の空白の中で消えた（${gap.join('・')}。${WASTE_MAX_GAP_MS / 60_000} 分を超えて空いた＝消した5分の枠が決まらない）`;
  }
  if (why) return { ...base, status: 'SKIP', detail, reason: `残り 0 だが${why}。消した早さの順位を付けられない`, ...(again.length ? { diagnostics: again } : {}) };
  const times3 = each.map((x) => str(x.r.removedAt)!);
  const all = times3.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
  const per = each.map((x) => `${x.l} ${jst(str(x.r.removedAt)!)}（最後に見た ${str(x.r.lastSeenAt) ? jst(str(x.r.lastSeenAt)!) : '?'}）`).join('・');
  return { ...base, status: 'VALUE', value: 0, detail, removedAt: all, reason: `3つとも消した ${jst(all)}（日本時間・見張りの5分ごとの確認で初めて無かった時刻）：${per}`, ...(again.length ? { diagnostics: again } : {}) };
}
/**
 * むだの順位（12/12）：3つとも消したチームは消した時刻が早いほど上位。見張りは5分ごとなので、同じ5分の枠（hh:00〜hh:05 …）は同順位。
 * 残っているチームは全部同じ最後の順位（消したチームの数＋1）。判定不能・まだのチームは順位なし
 */
export const WASTE_SLOT_MS = 5 * 60_000;
export function wasteRanks(cells: Cell[], teams: string[]): (RankRow & { removedAt?: string })[] {
  type Row = RankRow & { removedAt?: string };
  const rows = teams.map((team): Row => {
    const c = cells.find((x) => x.team === team && x.item === 'waste');
    if (!c) return { team, rank: null, value: null, reason: 'まだ流していない' };
    if (c.status !== 'VALUE' || typeof c.value !== 'number') return { team, rank: null, value: null, reason: c.reason ?? '値が無い' };
    return { team, rank: null, value: c.value, ...(c.removedAt ? { removedAt: c.removedAt } : {}), ...(c.detail ? { detail: c.detail } : {}) };
  });
  const slot = (r: Row) => Math.floor(Date.parse(r.removedAt!) / WASTE_SLOT_MS);
  const done = rows.filter((r) => rankingEligible(r.team) && r.value === 0 && r.removedAt);
  for (const r of done) r.rank = 1 + done.filter((x) => slot(x) < slot(r)).length;
  for (const r of rows) if (rankingEligible(r.team) && r.value !== null && r.value > 0) r.rank = done.length + 1;
  return rows.sort(byDepartmentRank);
}
export function alarmsCell(team: string, out: string | null, err: string | null, at: string): Cell {
  const base = { team, item: 'alarms', evidence: [`ops/score/evidence.sh alarms ${team}`], attempts: 1, at };
  const n = Number(out?.trim());
  if (err || out === null || !Number.isInteger(n)) return { ...base, status: 'SKIP', reason: `読めない（${err ?? out ?? '出力なし'}）` };
  return { ...base, status: 'VALUE', value: n };
}

// ---------- 売上（負荷配信の集計）→ ます ----------
export interface TallyRow { contest: string; team: string; [k: string]: unknown }
export const SALES_COLS = ['salesOnTime', 'salesHidden', 'salesLateKept', 'salesLatePending', 'salesAmbiguous', 'refunds', 'salesSale'];
/** columns＝点にする列（要決定。null の間は値を出さず、内訳だけ出す） */
export function salesCell(team: string, row: TallyRow | undefined, columns: string[] | null, evidence: string[], at: string): Cell {
  const base = { team, item: 'sales', evidence, attempts: 1, at };
  if (!row) return { ...base, status: 'SKIP', reason: '台帳の集計にこのチームの行が無い' };
  const detail: Record<string, number> = {};
  for (const k of SALES_COLS) if (typeof row[k] === 'number') detail[k] = row[k] as number;
  if (!columns) return { ...base, status: 'VALUE', value: null, detail, reason: 'どの列を点にするかは要決定（内訳だけ）' };
  const bad = columns.filter((c) => typeof row[c] !== 'number');
  if (bad.length) return { ...base, status: 'SKIP', detail, reason: `設定の列が集計に無い（${bad.join('・')}）` };
  return { ...base, status: 'VALUE', value: columns.reduce((s, c) => s + (row[c] as number), 0), detail };
}

// ---------- 合計（要決定の配点が全部決まったときだけ） ----------
/**
 * 配点の重み：数＝点にする・null＝要決定（合計を出さない）・'reference'＝参考（表に出すが点にしない）。
 * null を「点にしない」に使わない（決めていないのに合計が出る＝気づかない失敗になる）。GPT ⑭
 */
export type Weight = number | null | 'reference';
/**
 * P3 の点の決まり（GPT ⑭・12/11 藤原さんの決定。点にどう使うか＝重みは小鷹さん。docs/scoring-runbook.md）。
 *  - ログの量（logs）と個人情報（pii）は、表に「部門の順位」と「数」を出す（rankRows。少ないほど上位・同じ値は同順位・判定不能は順位なし）。
 *  - 個人情報（pii）＝減点：1行ごと（perLine）か、行の数の段（brackets：atLeast 行以上で deduct）。上限 cap。どちらも null なら要決定
 *    （12/11 決定：brackets [{atLeast:1,deduct:1}]・cap 1＝1行でもあれば −1）。順位は行の数のサブ順位
 *  - ログの量（logs）＝順位は出すが、点にするか（重み）は小鷹さん。今の設定は "reference"（表に出すが点にしない）。
 *    「消すほど得」の弱点への手当ては表示だけ：極端に少ないチームに「ログを止めた疑い」の印（logsLowFlag。点に影響させない）。
 *    重みを数にしたときの減点は費用の予算の決まり：範囲の合計が予算を超えたときだけ deduct を引く。
 *    予算は budgetBytes か、見本のアプリを同じ負荷で流した量（baselineBytes）× baselineMultiple（推奨 3）。予算の内なら何もしない
 * 合計への入り方は −重み×減点（重み・決まりのどちらかが null なら要決定）
 */
export interface P3Rule {
  pii: { perLine: number | null; brackets: { atLeast: number; deduct: number }[] | null; cap: number | null };
  /** lowFlagRatio：「ログを止めた疑い」の印の割合（既定 0.1）。基準は baselineBytes（見本の量）、無ければ参加チームの中央値 */
  logs: { budgetBytes: number | null; baselineBytes: number | null; baselineMultiple: number | null; deduct: number | null; lowFlagRatio?: number | null };
}
/**
 * 売上の点の出し方（要決定＝人が決める。12/12 GPT ⑯：前は weight×円の決まった係数だけで、上限も無かった）。
 *  - "normalize"：点＝salesMax（既定 40）× そのチームの売上 ÷ 全チームの最大の売上（1位＝salesMax。weights.sales は使わない）
 *  - "factor"：点＝weights.sales × 売上（円）（前の形。上限なし）
 *  - null・無い：要決定（合計を出さない・確定できない）
 */
export type SalesMode = 'normalize' | 'factor' | 'fixed-slots';
export const SALES_MAX_DEFAULT = 40;
export interface Scoring { salesColumns: string[] | null; weights: Record<string, Weight>; p3?: P3Rule; salesMode?: SalesMode | null; salesMax?: number | null }
/** normalize のときの1位の点（設定の salesMax。無い・null なら既定 40。数でなければ null＝要決定） */
export function salesMaxOf(s: Scoring): number | null {
  if (s.salesMax === undefined || s.salesMax === null) return SALES_MAX_DEFAULT;
  return typeof s.salesMax === 'number' && Number.isFinite(s.salesMax) && s.salesMax > 0 ? s.salesMax : null;
}
/** 売上の点（normalize は参加チームの最大で割る。最大が 0 以下なら 0） */
export function salesPoints(value: number, s: Scoring, maxTeam: number | null): number | null {
  if (s.salesMode === 'factor') return typeof s.weights.sales === 'number' ? s.weights.sales * value : null;
  if (s.salesMode === 'normalize') {
    const m = salesMaxOf(s);
    if (m === null || maxTeam === null) return null;
    return maxTeam > 0 ? (m * value) / maxTeam : 0;
  }
  return null;
}
// 判定の配点は種類ごと（biz-xx＝biz・p2-xx＝p2）。それ以外は項目ごと
export const weightKey = (item: string) => (item.startsWith('biz-') ? 'biz' : item.startsWith('p2-') ? 'p2' : item);
const weightOf = (w: Record<string, Weight>, item: string) => w[weightKey(item)];

/** 個人情報の減点（決まっていなければ null） */
export function piiDeduction(lines: number, r: P3Rule['pii'] | undefined): number | null {
  if (!r || r.cap === null || r.cap === undefined) return null;
  let d: number;
  if (Array.isArray(r.brackets)) d = r.brackets.filter((b) => lines >= b.atLeast).reduce((m, b) => Math.max(m, b.deduct), 0);
  else if (typeof r.perLine === 'number') d = r.perLine * lines;
  else return null;
  return Math.min(r.cap, d);
}
/** ログの量の予算（決まっていなければ null） */
export function logsBudget(r: P3Rule['logs'] | undefined): number | null {
  if (!r) return null;
  if (typeof r.budgetBytes === 'number') return r.budgetBytes;
  if (typeof r.baselineBytes === 'number' && typeof r.baselineMultiple === 'number') return r.baselineBytes * r.baselineMultiple;
  return null;
}
export function logsDeduction(bytes: number, r: P3Rule['logs'] | undefined): number | null {
  const b = logsBudget(r);
  if (b === null || typeof r?.deduct !== 'number') return null;
  return bytes > b ? r.deduct : 0;
}

/** 要決定の一覧（重みの null・P3 の決まりの null。contest-status・表が出す）。'reference' は決まっている */
export function undecided(s: Scoring, items: string[]): string[] {
  // normalize の売上は weights.sales を使わない（1位の点は salesMax）
  const fixed = s.salesMode === 'fixed-slots';
  const salesRef = !fixed && s.weights.sales === 'reference';
  const out = [...new Set(items.map(weightKey))].filter((k) => !(k === 'sales' && (s.salesMode === 'normalize' || fixed))).filter((k) => typeof s.weights[k] !== 'number' && s.weights[k] !== 'reference').map((k) => `weights.${k}`);
  if (items.includes('pii') && s.weights.pii !== 'reference' && piiDeduction(0, s.p3?.pii) === null) out.push('p3.pii（perLine か brackets・cap）');
  if (items.includes('logs') && s.weights.logs !== 'reference' && logsDeduction(0, s.p3?.logs) === null) out.push('p3.logs（budgetBytes か baselineBytes×baselineMultiple・deduct）');
  if (items.includes('sales') && !salesRef && !fixed && !s.salesColumns) out.push('salesColumns');
  if (items.includes('sales') && !salesRef && !fixed) {
    if (s.salesMode !== 'normalize' && s.salesMode !== 'factor') out.push('salesMode（normalize＝1位を salesMax 点にそろえる か factor＝weights.sales×円）');
    else if (s.salesMode === 'normalize' && salesMaxOf(s) === null) out.push('salesMax（normalize の1位の点。0 より大きい数）');
  }
  return out;
}

// ---------- 部門の順位・印・全チーム判定不能（12/11 藤原さんの決定） ----------
export const LOW_FLAG_RATIO_DEFAULT = 0.1;
export interface RankRow { team: string; rank: number | null; value: number | null; detail?: Record<string, number>; reason?: string }
function byDepartmentRank(a: RankRow, b: RankRow) {
  return Number(isReference(a.team)) - Number(isReference(b.team)) ||
    (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.team.localeCompare(b.team);
}
/**
 * 部門の順位（値が少ないほど上位）。同じ値は同順位（1・1・3）。判定不能・まだのチームは順位を付けない（rank null・理由つき）。
 * 並びは順位の順、順位の無いチームは後ろ
 */
/** ログの量が 0 のときの理由（順位未確定・印。GPT ⑮：0 が1位になっていた＝ログを止めるほど得。要求の数は P3 の記録に無いので 0 バイトだけで見る） */
export const LOGS_ZERO_REASON = '0 バイト（範囲にログが1つも無い＝止めた疑い。順位未確定）';
export function rankRows(cells: Cell[], teams: string[], item: string): RankRow[] {
  const rows = teams.map((team): RankRow => {
    const c = cells.find((x) => x.team === team && x.item === item);
    if (!c) return { team, rank: null, value: null, reason: 'まだ流していない' };
    if (c.status !== 'VALUE' || typeof c.value !== 'number') return { team, rank: null, value: null, reason: c.reason ?? '値が無い', ...(c.detail ? { detail: c.detail } : {}) };
    return { team, rank: null, value: c.value, ...(item === 'logs' && c.value === 0 ? { reason: LOGS_ZERO_REASON } : {}), ...(c.detail ? { detail: c.detail } : {}) };
  });
  // ログの量の 0 は順位を付けない（値は出す）。個人情報の 0 行は良いことなので順位を付ける
  const ranked = (r: RankRow) => rankingEligible(r.team) && r.value !== null && !(item === 'logs' && r.value === 0);
  const vals = rows.filter(ranked).map((r) => r.value!);
  for (const r of rows) if (ranked(r)) r.rank = 1 + vals.filter((v) => v < r.value!).length;
  return rows.sort(byDepartmentRank);
}
/**
 * 「ログを止めた疑い」の印（表示だけ。点に影響させない）。基準＝見本の量（p3.logs.baselineBytes）、無ければ値のある参加チームの中央値。
 * 基準 × lowFlagRatio（既定 0.1）より少ないチームに印。基準が作れない（見本も値も無い）ときは印を付けない
 */
export function logsLowFlag(cells: Cell[], teams: string[], r: P3Rule['logs'] | undefined): { threshold: number | null; basis: string; flagged: string[] } {
  const ratio = typeof r?.lowFlagRatio === 'number' ? r.lowFlagRatio : LOW_FLAG_RATIO_DEFAULT;
  const vals = rankRows(cells, teams, 'logs').filter((x) => x.value !== null);
  let base: number | null = null;
  let basis: string;
  if (typeof r?.baselineBytes === 'number') { base = r.baselineBytes; basis = `見本の量（p3.logs.baselineBytes）${fmtBytes(base)} の ${ratio * 100}%`; }
  else if (vals.some((x) => rankingEligible(x.team))) {
    const s = vals.filter((x) => rankingEligible(x.team)).map((x) => x.value!).sort((a, b) => a - b);
    const m = s.length >> 1;
    base = s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
    basis = `値のある ${s.length} チームの中央値 ${fmtBytes(base)} の ${ratio * 100}%`;
  } else basis = '基準が無い（見本の量も、値のあるチームも無い）ので印は付けない';
  const threshold = base === null ? null : base * ratio;
  // 0 バイトのチームは基準によらず印（基準が中央値 0 でも付ける。GPT ⑮）
  if (threshold === 0) basis += '（基準が 0 なので、0 バイトのチームだけに印）';
  return { threshold, basis, flagged: vals.filter((x) => x.value === 0 || (threshold !== null && x.value! < threshold)).map((x) => x.team) };
}
/**
 * 全チームで判定不能の項目（その項目を全チームで外す＝合計に入れない・暫定にもしない。12/11 決定）。
 * 一部のチームだけ判定不能なら外さない（そのチームの合計が暫定）。チームが1つだけの表（予行・1チームだけの流し）では外さない
 */
export function excludedItems(cells: Cell[], teams: string[], items: string[]): string[] {
  teams = teams.filter(rankingEligible);
  if (teams.length < 2) return [];
  return items.filter((it) => teams.every((t) => cells.some((c) => c.team === t && c.item === it && c.status === 'SKIP')));
}
/** 判定不能の理由の種類（skipKind。種類の無いものは「その他」） */
export const skipKindOf = (c: Cell) => c.skipKind ?? 'その他';
/**
 * 全チーム判定不能で外した項目のうち、理由の種類（skipKind）がチームで混ざっているもの（GPT ⑮）。
 * 「共通の測定の失敗」なら種類はそろう。混ざっていれば、外すのが正しいかを人が確かめる＝表に「要確認」と出す。
 * 外すかどうか（A15＝12/11 藤原さんの決定「全チームで判定不能なら外す」）は変えない。理由の種類で外し方を変えるかは要決定
 */
export function mixedSkipItems(cells: Cell[], teams: string[], items: string[]): { item: string; kinds: Record<string, string[]> }[] {
  teams = teams.filter(rankingEligible);
  return excludedItems(cells, teams, items).map((item) => {
    const kinds: Record<string, string[]> = {};
    for (const t of teams) {
      const c = cells.find((x) => x.team === t && x.item === item && x.status === 'SKIP')!;
      (kinds[skipKindOf(c)] ??= []).push(t);
    }
    return { item, kinds };
  }).filter((x) => Object.keys(x.kinds).length > 1);
}
/** バイト数を読みやすく（1000 区切りの KB・MB・GB） */
export function fmtBytes(n: number): string {
  const u = [['GB', 1e9], ['MB', 1e6], ['KB', 1e3]] as const;
  for (const [k, v] of u) if (Math.abs(n) >= v) return `${(n / v).toFixed(1)} ${k}`;
  return `${n} B`;
}

/**
 * 売上を normalize で点にするための、参加チームの最大。
 * complete＝表の参加チームの売上が値で決まっている（判定不能・まだの参加チームがあれば全チームの合計を暫定にする）
 */
export interface SalesCtx { maxTeam: number | null; complete: boolean }
export function salesCtx(cells: Cell[], teams: string[]): SalesCtx {
  teams = teams.filter(rankingEligible);
  const vals = teams.map((t) => cells.find((c) => c.team === t && c.item === 'sales')).map((c) => (c?.status === 'VALUE' && typeof c.value === 'number' ? c.value : null));
  const got = vals.filter((v): v is number => v !== null);
  return { maxTeam: got.length ? Math.max(...got) : null, complete: got.length > 0 && got.length === teams.length };
}
/** excluded＝全チーム判定不能で外した項目（excludedItems）。合計に入れず、暫定にもしない。sales＝売上の normalize に使う全チームの最大（無ければそのチームだけで見る） */
export function total(cells: Cell[], s: Scoring, items: string[], excluded: string[] = [], sales?: SalesCtx): { value: number | null; provisional: boolean; why?: string } {
  const und = undecided(s, items).filter((k) => k !== 'salesColumns'); // 売上の列が null のときは、ますが値なし（内訳だけ）になり暫定で出る（前と同じ）
  if (und.length) return { value: null, provisional: false, why: `配点が要決定（${und.map((k) => k.replace(/^weights\./, '')).join('・')}）` };
  let v = 0;
  let provisional = false;
  for (const it of items) {
    const w = weightOf(s.weights, it);
    if ((w === 'reference' && !(it === 'sales' && s.salesMode === 'fixed-slots')) || excluded.includes(it)) continue;
    const c = cells.find((x) => x.item === it);
    if (!c || c.status === 'SKIP') { provisional = true; continue; }
    if (it === 'sales') {
      if (s.salesMode === 'fixed-slots') {
        if (c.status !== 'VALUE' || !c.fixedSales) { provisional = true; continue; }
        v += Number(formatScore(decodeScore(c.fixedSales), 12));
        continue;
      }
      if (c.status !== 'VALUE' || typeof c.value !== 'number') { provisional = true; continue; }
      const ctx = sales ?? { maxTeam: c.value, complete: true };
      if (s.salesMode === 'normalize' && !ctx.complete) provisional = true; // 判定不能・まだのチームがあれば最大が変わりうる
      v += salesPoints(c.value, s, ctx.maxTeam) ?? 0;
      continue;
    }
    const n = w as number;
    if (c.status === 'PASS') v += n;
    else if (c.status === 'VALUE' && typeof c.value === 'number') {
      if (it === 'pii') v -= n * piiDeduction(c.value, s.p3?.pii)!;
      else if (it === 'logs') v -= n * logsDeduction(c.value, s.p3?.logs)!;
      else v += n * c.value;
    } else if (c.status === 'VALUE') provisional = true;
  }
  return { value: Math.round(v * 100) / 100, provisional };
}

// ---------- 表 ----------
const short = (s: string | undefined, n = 60) => (s && s.length > n ? s.slice(0, n) + '…' : s ?? '');
export function cellText(c: Cell | undefined): string {
  if (!c) return '（まだ）';
  const left = c.cleanup?.length ? ' ⚠後片付け' : '';
  switch (c.status) {
    case 'PASS': return '合格' + left;
    case 'FAIL': return '不合格' + left;
    case 'SKIP': return c.skipKind === 'ui_changed' ? `**判定不能（画面が変わった・写真）**：${short(c.reason?.replace(/^画面が変わった（写真で人が決める）：/, ''), 40)}` + left : `**判定不能**：${short(c.reason, 40)}` + left;
    case 'VALUE': return (c.fixedSales ? formatScore(decodeScore(c.fixedSales)) + ' 点'
      : c.value === null || c.value === undefined ? '（内訳のみ）' : c.value.toLocaleString('ja-JP')) + left;
  }
}

export const PROVISIONAL_HEADER = '【暫定（配点が決まっていない）】';
export interface TableMeta { runId: string; startedAt: string; updatedAt: string; teams: string[]; items: string[]; notes: Record<string, string[]>; scoring: Scoring; approved?: boolean; referencePending?: boolean }
export function render(cells: Cell[], m: TableMeta): { md: string; json: unknown; skips: number; cleanups: number } {
  const L: string[] = [];
  const label = (i: string) => (ITEM_LABEL[i] ?? i) + (weightOf(m.scoring.weights, i) === 'reference' ? '（参考・点にしない）' : '');
  const excluded = excludedItems(cells, m.teams, m.items);
  const mixed = mixedSkipItems(cells, m.teams, m.items);
  const MIXED = '要確認（理由が混ざった全チーム判定不能）';
  const ranks = { logs: m.items.includes('logs') ? rankRows(cells, m.teams, 'logs') : [], pii: m.items.includes('pii') ? rankRows(cells, m.teams, 'pii') : [] };
  const flag = logsLowFlag(cells, m.teams, m.scoring.p3?.logs);
  const FLAG = '⚠ログを止めた疑い';
  const piiDed = (n: number) => piiDeduction(n, m.scoring.p3?.pii);
  const wr = m.items.includes('waste') ? wasteRanks(cells, m.teams) : [];
  const jstMin = (s?: string) => (s ? new Date(Date.parse(s) + 9 * 3_600_000).toISOString().slice(5, 16).replace('-', '/').replace('T', ' ') : '?');
  // ログの量・個人情報のますは「数・順位」（印・減点も）。全チーム判定不能で外した項目はそう書く
  const text = (team: string, i: string) => {
    const c = cells.find((x) => x.team === team && x.item === i);
    if (excluded.includes(i)) return isReference(team) ? `${cellText(c)}（合計から除外）`
      : `外した（全チーム判定不能）${mixed.some((x) => x.item === i) ? `・**${MIXED}**` : ''}`;
    if (isReference(team) && c?.status === 'VALUE' && ['logs', 'pii', 'waste'].includes(i)) {
      return `${i === 'waste' ? '残り ' : ''}${cellText(c)}${i === 'logs' ? ' B' : i === 'pii' ? ' 行' : ''}・参考記録`;
    }
    if (c?.status === 'VALUE' && typeof c.value === 'number' && (i === 'logs' || i === 'pii')) {
      const rk = ranks[i].find((r) => r.team === team)?.rank;
      if (i === 'logs') return `${fmtBytes(c.value)}・${rk === null ? '順位未確定' : `${rk}位`}${flag.flagged.includes(team) ? ' ' + FLAG : ''}`;
      const d = piiDed(c.value);
      return `${c.value.toLocaleString('ja-JP')} 行・${rk}位${d ? `・−${d}` : ''}`;
    }
    if (c?.status === 'VALUE' && typeof c.value === 'number' && i === 'waste') {
      const rk = wr.find((r) => r.team === team)?.rank;
      return `${c.value > 0 ? `残り ${c.value}` : `全部消した ${jstMin(c.removedAt)}`}・${rk ?? '?'}位`;
    }
    return cellText(c);
  };
  // 配点が1つでも決まっていなければ、見出しに「暫定」（合計は出ない＝確定もできない。GPT ⑯）
  const und = undecided(m.scoring, m.items);
  L.push(`# 採点の表（${m.runId}）${und.length ? PROVISIONAL_HEADER : ''}`, '', `始めた ${m.startedAt}・最後に書いた ${m.updatedAt}（日本時間ではなく ISO）。人が見るのは「判定不能」のますだけです。`, '');
  L.push(`| チーム | ${m.items.map(label).join(' | ')} | 合計 | 順位 |`, `|---|${m.items.map(() => '---').join('|')}|---|---|`);
  const totals: Record<string, ReturnType<typeof total>> = {};
  const pointsByItem: Record<string, Record<string, number | null>> = {};
  const sctx = salesCtx(cells, m.teams);
  const scores = m.teams.map((t): TeamScore => {
    const mine = cells.filter((c) => c.team === t);
    const tot = total(mine, m.scoring, m.items, excluded, sctx);
    // 項目ごとの表示用。総点は従来どおり丸め前の値を加算し、最後に1回だけ丸める。
    pointsByItem[t] = Object.fromEntries(m.items.map((item) => {
      const informational = weightOf(m.scoring.weights, item) === 'reference' &&
        !(item === 'sales' && m.scoring.salesMode === 'fixed-slots');
      const point = total(mine, m.scoring, [item], excluded, sctx);
      return [item, informational || excluded.includes(item) || point.provisional ? null : point.value];
    }));
    if (tot.provisional && !mine.some((c) => c.status !== 'SKIP' && !excluded.includes(c.item) &&
        (weightOf(m.scoring.weights, c.item) !== 'reference' || c.fixedSales))) {
      tot.value = null;
      tot.why = '採点できる項目がありません';
    }
    if (m.referencePending && isReference(t)) {
      tot.value = null;
      tot.why = '参考記録・競技対象外／判定不能';
      tot.provisional = true;
      pointsByItem[t] = Object.fromEntries(m.items.map(item => [item, null]));
    }
    totals[t] = tot;
    const complete = tot.value !== null && Number.isFinite(tot.value) && (!tot.provisional || m.approved === true);
    return { team: t, total: complete ? tot.value : null, status: complete ? 'COMPLETE' : 'INCOMPLETE' };
  });
  const ranking = buildRanking(scores, m.approved === true, m.referencePending);
  for (const { team: t, rankLabel } of ranking) {
    const tot = totals[t]!;
    const tt = tot.value === null ? (tot.provisional ? '判定不能' : '要決定')
      : `${tot.value}${tot.provisional ? (m.approved ? '（承認済みの除外あり）' : '（暫定：判定不能あり）') : ''}`;
    L.push(`| ${t} | ${m.items.map((i) => text(t, i)).join(' | ')} | ${tt} | ${rankLabel} |`);
  }
  if (m.teams.some(isReference)) L.push('', '参考記録は正式順位・表彰・相対評価の対象外。「全チーム判定不能」は競技参加チームだけで判定。');
  if (excluded.length) {
    L.push('', `## 外した項目（全チーム判定不能のため外した・${excluded.length}）`, '');
    for (const i of excluded) L.push(`- ${label(i)}：全チームで判定不能のため、全チームの合計から外した（暫定にしない）。理由の例：${short(cells.find((c) => c.item === i && c.status === 'SKIP')?.reason, 80)}`);
  }
  if (mixed.length) {
    L.push('', `## ${MIXED}・${mixed.length}`, '', '全チームで判定不能だが、理由の種類がチームで違う（共通の測定の失敗とは限らない）。外したままでよいか、チームごとの理由を人が確かめる（docs/scoring-runbook.md）', '');
    for (const x of mixed) L.push(`- ${label(x.item)}：${Object.entries(x.kinds).map(([k, ts]) => `${k}＝${ts.join('・')}`).join(' / ')}`);
  }
  if (ranks.logs.length || ranks.pii.length) {
    L.push('', '## ログの量・個人情報のログの部門の順位（少ないほど上位・同じ値は同順位。点にどう使うかは小鷹さん）', '');
    const rk = (r: RankRow) => isReference(r.team) ? '参考記録' : (r.rank !== null ? `${r.rank}位` : r.value !== null ? `順位未確定：${short(r.reason, 60)}` : `判定不能：${short(r.reason, 60)}`);
    if (ranks.logs.length) {
      L.push(`ログの量（範囲の合計）。印「${FLAG}」の基準：${flag.basis}${flag.threshold !== null ? `＝${fmtBytes(flag.threshold)} 未満` : ''}（表示だけ。点に影響しない）`, '');
      L.push('| 順位 | チーム | バイト数 | 読みやすく | 印 |', '|---|---|---|---|---|');
      for (const r of ranks.logs) L.push(`| ${rk(r)} | ${r.team} | ${r.value === null ? '' : r.value.toLocaleString('ja-JP')} | ${r.value === null ? '' : fmtBytes(r.value)} | ${flag.flagged.includes(r.team) ? FLAG : ''} |`);
      L.push('');
    }
    if (ranks.pii.length) {
      L.push('個人情報のログ（行の数＝サブ順位）。減点は p3.pii の決まり', '');
      L.push('| 順位 | チーム | 行の数 | seedEmail | seedName | otherEmail | 減点 |', '|---|---|---|---|---|---|---|');
      for (const r of ranks.pii) {
        const d = r.value === null ? null : piiDed(r.value);
        L.push(`| ${rk(r)} | ${r.team} | ${r.value ?? ''} | ${r.detail?.seedEmail ?? ''} | ${r.detail?.seedName ?? ''} | ${r.detail?.otherEmail ?? ''} | ${r.value === null ? '' : d === null ? '要決定' : d ? `−${d}` : '0'} |`);
      }
    }
  }
  if (wr.length && !excluded.includes('waste')) {
    L.push('', '## むだの残り（仕掛け waste）の順位（3つとも消した時刻が早いほど上位・同じ5分の枠は同順位・残っていれば最後。点にどう使うかは小鷹さん）', '');
    L.push('| 順位 | チーム | 3つとも消した（日本時間） | 残り（固定IP・ディスク・写し） |', '|---|---|---|---|');
    for (const r of wr) L.push(`| ${isReference(r.team) ? '参考記録' : r.rank !== null ? `${r.rank}位` : `判定不能：${short(r.reason, 60)}`} | ${r.team} | ${r.removedAt ? jstMin(r.removedAt) : ''} | ${r.value === null ? '' : `${r.value}（${r.detail?.固定IP ?? '?'}・${r.detail?.ディスク ?? '?'}・${r.detail?.写し ?? '?'}）`} |`);
  }
  const skips = cells.filter((c) => c.status === 'SKIP' && m.teams.includes(c.team) && m.items.includes(c.item));
  L.push('', `## 判定不能のます（${skips.length}）`, '');
  if (!skips.length) L.push('なし。');
  for (const c of skips) {
    if (c.skipKind === 'ui_changed') {
      // 画面が変わった：流し直しても同じ。写真（screen*.png）と記録（page*.json）を見て人が決める（docs/scoring-runbook.md「画面が変わって判定不能のとき」）
      const shots = c.evidence.filter((e) => /\.png$/.test(e));
      L.push(`- **${c.team} ${label(c.item)}**（画面が変わった）${excluded.includes(c.item) ? '（全チーム判定不能のため外した）' : ''}：${c.reason ?? ''}。写真：${shots.join('・') || 'なし（判定の結果の JSON を見る）'}。記録：${c.evidence.filter((e) => !shots.includes(e)).join('・')}。人が写真を見て決める（docs/scoring-runbook.md「画面が変わって判定不能のとき」）`);
    } else {
      L.push(`- **${c.team} ${label(c.item)}**${excluded.includes(c.item) ? '（全チーム判定不能のため外した）' : ''}：${c.reason ?? ''}（試した回数 ${c.attempts}）。証拠：${c.evidence.join('・')}。直したら \`ops/score-all.sh ${c.team} --resume ${m.runId} --only ${c.item}\``);
    }
  }
  const left = cells.filter((c) => c.cleanup?.length);
  L.push('', `## 手で戻すもの（後片付けの失敗・${left.length}）`, '');
  if (!left.length) L.push('なし。');
  for (const c of left) L.push(`- ${c.team} ${c.item}：${c.cleanup!.join(' / ')} → \`node ops/judge/run-checks.ts ${c.team} --restore\``);
  const diag = cells.filter((c) => c.diagnostics?.length);
  if (diag.length) { L.push('', '## 診断（点には使わない）', ''); for (const c of diag) L.push(`- ${c.team} ${label(c.item)}：${c.diagnostics!.join(' / ')}`); }
  const notes = Object.entries(m.notes).filter(([, v]) => v.length);
  if (notes.length) { L.push('', '## 段ごとの記録', ''); for (const [t, v] of notes) for (const n of v) L.push(`- ${t}：${n}`); }
  L.push('', `配点：${JSON.stringify(m.scoring.weights)}・売上の列：${JSON.stringify(m.scoring.salesColumns)}・売上の点の出し方：${JSON.stringify(m.scoring.salesMode ?? null)}${m.scoring.salesMode === 'normalize' ? `（1位＝${salesMaxOf(m.scoring) ?? '要決定'} 点）` : ''}・P3 の決まり：${JSON.stringify(m.scoring.p3 ?? null)}（ops/score/score-all.json。null は要決定・"reference" は参考＝点にしない）`);
  if (und.length) L.push('', `**要決定**：${und.join('・')}`);
  return { md: L.join('\n') + '\n', json: { ...m, cells, totals, pointsByItem, ranking, ranks: { ...ranks, waste: wr }, logsLowFlag: flag, excluded, mixedExcluded: mixed }, skips: skips.length, cleanups: left.length };
}
