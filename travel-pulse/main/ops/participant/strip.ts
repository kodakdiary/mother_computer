// 参加者に配るコードから、運営向けのコメントを落とす／書き換える（export.sh から呼ぶ）。
//   node strip.ts <切り出したフォルダ> <置き換え表.json>
// 置き換え表の1件＝{ file, from, to, why }。from は行まるごと（前後の空白も含めて完全一致）で、ファイルの中にちょうど1回だけあること。
// to が null ならその行を消す。見つからない・2回以上ある → 失敗（コードが変わって表が古くなったのを黙って見逃さない）。
// 動作を1文字も変えないことを、TypeScript の構文木から「コメントを除いて印刷した結果」が前後で同じかで確かめる。
// 違えば失敗（コメント以外を変える置き換えは通さない）。TypeScript は運営用リポジトリの app/api の依存から借りる（TP_TS_DIR）
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

type Rule = { file: string; from: string; to: string | null; why: string };

function fail(msg: string): never {
  console.error(`NG ${msg}`);
  process.exit(1);
}

const [outDir, rulesPath] = process.argv.slice(2);
if (!outDir || !rulesPath) fail('使い方: node strip.ts <切り出したフォルダ> <置き換え表.json>');

const tsDir = process.env.TP_TS_DIR ?? path.join(import.meta.dirname, '../../app/api');
let ts: typeof import('typescript');
try {
  ts = createRequire(path.join(tsDir, 'package.json'))('typescript');
} catch {
  fail(`TypeScript が見つからない（${tsDir}）。先に npm ci --prefix app/api を流す（コメントだけの変更かを確かめられないので止める）`);
}

const rules: Rule[] = JSON.parse(fs.readFileSync(rulesPath, 'utf8'));
if (!Array.isArray(rules)) fail('置き換え表は配列で書く');
const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
// 道具に効くコメントの目印（TypeScript・ESLint・Biome・Prettier・JSX の変換・三重斜線の参照・カバレッジ・バンドラ）
const DIRECTIVE = /@ts-[a-z-]+|eslint|biome-ignore|prettier-ignore|@jsx[A-Za-z]*|\/\/\/\s*<(reference|amd)|istanbul ignore|c8 ignore|v8 ignore|webpack[A-Z][A-Za-z]*|@vite-ignore|[#@]__(PURE|NO_SIDE_EFFECTS)__|@license|@preserve|sourceMappingURL/;

// コメントを除いて印刷する（空白・改行の違いは動作に関わらないので、印刷で揃う）
function printed(file: string, text: string): string {
  const kind = /\.(tsx|jsx)$/.test(file) ? ts.ScriptKind.TSX : /\.(js|mjs|cjs)$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const diags = (sf as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics ?? [];
  if (diags.length) fail(`${file}: 構文として読めない（置き換えで壊れた可能性）`);
  return ts.createPrinter({ removeComments: true }).printFile(sf);
}

const byFile = new Map<string, Rule[]>();
for (const [i, r] of rules.entries()) {
  if (!r || typeof r.file !== 'string' || typeof r.from !== 'string' || !(r.to === null || typeof r.to === 'string') || typeof r.why !== 'string' || !r.why.trim()) {
    fail(`置き換え表の ${i + 1} 件目の形が違う（file・from・to〔文字列か null〕・why〔理由。空にしない〕）`);
  }
  if (!CODE.test(r.file)) fail(`${r.file}: コメントだけの変更かを確かめられる種類（.ts/.tsx/.js/.cjs 等）だけを置き換える`);
  if (r.from.includes('\n') || (r.to ?? '').includes('\n')) fail(`${r.file}: from・to は1行で書く`);
  // 道具に効くコメント（型検査・lint・JSX の変換・参照・ビルドの指示）は、コメントを除いた比較では変化が見えないので、置き換えに含めない
  const hit = [r.from, r.to ?? ''].map((l) => DIRECTIVE.exec(l)?.[0]).find(Boolean);
  if (hit) fail(`${r.file}: 道具に効くコメント（${hit}）を含む行は置き換えない（コメントを除いた比較では動作の変化を見分けられない）`);
  byFile.set(r.file, [...(byFile.get(r.file) ?? []), r]);
}

let changed = 0;
for (const [file, list] of byFile) {
  const full = path.join(outDir, file);
  if (!fs.existsSync(full)) fail(`${file}: 切り出したフォルダに無い（置き換え表が古い）`);
  const before = fs.readFileSync(full, 'utf8');
  const eol = before.includes('\r\n') ? '\r\n' : '\n';
  const lines = before.split(eol);
  for (const r of list) {
    const hits = lines.flatMap((l, i) => (l === r.from ? [i] : []));
    if (hits.length !== 1) fail(`${file}: 置き換え元の行が ${hits.length} 回見つかった（ちょうど1回のはず。コードが変わったら置き換え表を直す）: ${r.from.trim().slice(0, 60)}`);
    if (r.to === null) lines.splice(hits[0]!, 1);
    else lines[hits[0]!] = r.to;
    changed++;
  }
  const after = lines.join(eol);
  if (printed(file, before) !== printed(file, after)) fail(`${file}: コメント以外が変わる置き換えがある（動作を変えるので止める）`);
  fs.writeFileSync(full, after);
}
console.log(`コメントの置き換え: ${changed} 行（${byFile.size} ファイル。コメントを除いた中身は前後で同じ）`);
