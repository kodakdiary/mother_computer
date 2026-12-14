// 採点の設定（ops/score/score-all.json の scoring）が大会の前にそろっているかを見る（運営専用・読むだけ。GPT ⑭-3）。
//   node ops/score/check-config.ts [--warn]
//   売上の列（salesColumns）が null・空・集計に無い列、配点（weights）が null・数でも "reference"（参考・点にしない）でもない、採点する項目に配点の欄が無い、
//   売上の点の出し方（scoring.salesMode：normalize か factor。null＝要決定）・normalize の1位の点（salesMax）、
//   P3 の決まり（scoring.p3。個人情報の減点＋上限・ログの量の予算と減点）が null（その配点が "reference" でないとき）、
//   ログを止めた疑いの印の割合（p3.logs.lowFlagRatio）が 0〜1 の数でない、を1行ずつ NG で出す（GPT ⑭・12/11 決定）。
//   1つでも NG なら終了コード 1。--warn は CI 用：NG を GitHub の注意（::warning::）で出して終了コード 0（値は人が決める＝AI が埋めない。AGENTS.md 1章）
//   ops/contest-status.sh が毎回呼ぶ（大会の前に NG が残っていれば見落とさない）。SCORE_CONFIG で設定の場所を差し替えられる（試験用）
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EVIDENCE_ITEMS, logsDeduction, type P3Rule, piiDeduction, SALES_COLS, salesMaxOf, type Scoring, weightKey } from './score-lib.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const file = process.env.SCORE_CONFIG ?? path.join(ROOT, 'ops/score/score-all.json');
const warn = process.argv.includes('--warn');

/** 設定の中身から NG の一覧を作る（空ならそろっている） */
export function configProblems(cfg: { judges?: string[]; scoring?: { salesColumns?: unknown; weights?: Record<string, unknown>; p3?: P3Rule; salesMode?: unknown; salesMax?: unknown } }): string[] {
  const ng: string[] = [];
  const s = cfg.scoring;
  if (!s) return ['scoring が無い'];
  const cols = s.salesColumns;
  if (s.salesMode === 'fixed-slots' && s.weights?.['sale-verdict'] !== 20) ng.push('正式のタイムセール機能の配点は 20 点');
  if (s.salesMode !== 'fixed-slots') {
    if (cols === null || cols === undefined) ng.push('売上のどの列を点にするか（scoring.salesColumns）が null＝要決定');
    else if (!Array.isArray(cols) || cols.length === 0) ng.push('scoring.salesColumns が列の名前の並び（1つ以上）でない');
    else for (const c of cols) if (!SALES_COLS.includes(String(c))) ng.push(`scoring.salesColumns の ${String(c)} は集計に無い列（${SALES_COLS.join('・')}）`);
  }
  const w = s.weights ?? {};
  const need = [...new Set([...EVIDENCE_ITEMS, ...(cfg.judges ?? [])].map(weightKey))];
  // 売上の点の出し方（GPT ⑯。要決定）：normalize＝1位を salesMax（既定 40）点にそろえる（weights.sales は使わない）・factor＝weights.sales×円
  const mode = s.salesMode;
  if (w.sales !== 'reference') {
    if (mode === null || mode === undefined) ng.push('売上の点の出し方 scoring.salesMode が null＝要決定（"normalize"＝1位を salesMax 点にそろえる か "factor"＝weights.sales×円）');
    else if (mode !== 'normalize' && mode !== 'factor' && mode !== 'fixed-slots') ng.push(`scoring.salesMode は "normalize" か "factor"（${JSON.stringify(mode)}）`);
    else if (mode === 'normalize' && salesMaxOf(s as Scoring) === null) ng.push(`scoring.salesMax は 0 より大きい数（${JSON.stringify(s.salesMax)}。normalize の1位の点）`);
  }
  for (const k of need) {
    if (k === 'sales' && (mode === 'normalize' || mode === 'fixed-slots')) continue; // normalize は weights.sales を使わない
    if (!(k in w)) ng.push(`配点 scoring.weights.${k} の欄が無い（採点する項目なのに配点が無い）`);
    else if (w[k] === null) ng.push(`配点 scoring.weights.${k} が null＝要決定`);
    else if (w[k] === 'reference') continue; // 参考（点にしない）と決めた
    else if (typeof w[k] !== 'number' || !Number.isFinite(w[k])) ng.push(`配点 scoring.weights.${k} が数でも "reference" でもない（${JSON.stringify(w[k])}）`);
  }
  // P3 の決まり（null の間は合計が出ない）。配点が "reference" なら要らない
  if (w.pii !== 'reference' && piiDeduction(0, s.p3?.pii) === null) ng.push('個人情報の減点 scoring.p3.pii（perLine か brackets、と cap）が null＝要決定');
  if (w.logs !== 'reference' && logsDeduction(0, s.p3?.logs) === null) ng.push('ログの量の予算 scoring.p3.logs（budgetBytes か baselineBytes×baselineMultiple、と deduct）が null＝要決定');
  // 「ログを止めた疑い」の印の割合（12/11 決定。null・無いなら既定 0.1。表示だけ＝点に影響しない）。数なら 0 より大きく 1 以下
  const lf = (s.p3?.logs as { lowFlagRatio?: unknown } | undefined)?.lowFlagRatio;
  if (lf !== undefined && lf !== null && !(typeof lf === 'number' && lf > 0 && lf <= 1)) ng.push(`scoring.p3.logs.lowFlagRatio は 0 より大きく 1 以下の数（${JSON.stringify(lf)}）`);
  return ng;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let ng: string[];
  try { ng = configProblems(JSON.parse(readFileSync(file, 'utf8'))); } catch (e) { ng = [`設定を読めない（${(e as Error).message}）`]; }
  const rel = (path.relative(ROOT, file) || file).split(path.sep).join('/');
  if (!ng.length) { console.log(`OK 採点の設定（${rel}）の売上の列・配点はそろっている`); process.exit(0); }
  for (const n of ng) console.log(warn ? `::warning file=${rel}::採点の設定が要決定：${n}` : `NG 採点の設定（${rel}）：${n}`);
  console.log(`採点の設定の要決定 ${ng.length} 件。値は人が決めて書く（docs/kodaka-agenda.md A12〜A16。AI は決めない）。null のままだと 12/18 の表に合計が出ない`);
  process.exit(warn ? 0 : 1);
}
