// 写真の軽い版を作る／揃っているか調べる（⑤）。手順は scripts/screen-check/README.md の「写真」
//   node make-small.cjs          … src/assets/photos/*.webp から sm/（幅800px）と md/（幅1200px。元が1200pxより大きい写真だけ）を作り、
//                                   manifest.json（変換の設定と、元の幅・高さ・元と軽い版それぞれの指紋 sha256）と
//                                   widths.json（画面が使う版の幅と元の幅だけ）を書く。元か設定が変わった写真だけ作り直す
//   node make-small.cjs --check  … manifest.json・widths.json と中身（指紋）・設定を照合し、作り忘れ・古い版・余り・
//                                   設定を変えたのに作り直していない、があれば失敗で終わる（sharp 不要。npm run build の最初に流れる）
// ファイルの更新日時は使わない（git の取り出し順で前後が変わり、作り直したかの判定に使えない＝敵対的レビュー）
// sharp はアプリの依存に入れない（変換の時だけ NODE_PATH で渡す）
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const SRC = path.join(__dirname, '../../src/assets/photos');
const MANIFEST = path.join(SRC, 'manifest.json');
const WIDTHS = path.join(SRC, 'widths.json'); // 画面（content/hotels.ts）が読む。指紋を全ページの JS に入れないため分ける
const SIZES = { sm: 800, md: 1200 }; // 版の幅はここだけで決める（画面は widths.json の sizes を使う）
const QUALITY = 72;
const CONFIG = { sizes: SIZES, quality: QUALITY };

const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const list = fs.readdirSync(SRC).filter((f) => f.endsWith('.webp')).sort();
const saved = fs.existsSync(MANIFEST) ? JSON.parse(fs.readFileSync(MANIFEST, 'utf8')) : {};
const manifest = saved.photos ?? {};
const sameConfig = JSON.stringify(saved.config) === JSON.stringify(CONFIG);
const name = (f) => f.replace(/\.webp$/, '');
// その写真に要る軽い版（md は元が1200pxより大きい時だけ）
const needs = (w) => Object.keys(SIZES).filter((k) => w > SIZES[k]);
const widthsOf = (photos) => ({ sizes: SIZES, w: Object.fromEntries(Object.entries(photos).map(([n, m]) => [n, m.w])) });
const webpIn = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((x) => x.endsWith('.webp')) : []);

function problemsOf() {
  const out = [];
  if (!sameConfig) out.push(`変換の設定（幅・画質）が変わったのに作り直していない: 記録 ${JSON.stringify(saved.config)} → 今 ${JSON.stringify(CONFIG)}`);
  for (const f of list) {
    const m = manifest[name(f)];
    if (!m) { out.push(`記録が無い（作っていない）: ${f}`); continue; }
    if (m.sha !== sha(path.join(SRC, f))) { out.push(`元の写真が変わったのに作り直していない: ${f}`); continue; }
    for (const k of needs(m.w)) {
      const p = path.join(SRC, k, f);
      if (!fs.existsSync(p)) out.push(`${k} が無い: ${f}`);
      else if (m[k] !== sha(p)) out.push(`${k} が記録と違う（手で差し替えた・古い）: ${f}`);
    }
  }
  for (const k of Object.keys(SIZES)) {
    for (const f of webpIn(path.join(SRC, k))) {
      const m = manifest[name(f)];
      if (!list.includes(f) || !m || !needs(m.w).includes(k)) out.push(`余っている: ${k}/${f}`);
    }
  }
  for (const n of Object.keys(manifest)) if (!list.includes(`${n}.webp`)) out.push(`元の写真が無いのに記録だけある: ${n}`);
  const widths = fs.existsSync(WIDTHS) ? fs.readFileSync(WIDTHS, 'utf8') : '';
  if (widths !== JSON.stringify(widthsOf(manifest)) + '\n') out.push('widths.json が manifest.json と合っていない（手で直した・作り直していない）');
  return out;
}

if (process.argv.includes('--check')) {
  const ps = problemsOf();
  for (const x of ps) console.log(` - ${x}`);
  console.log(ps.length ? `写真の軽い版：問題 ${ps.length}件（node scripts/photos/make-small.cjs で作り直す。手順は scripts/screen-check/README.md）` : `写真の軽い版：問題なし（${list.length}枚）`);
  process.exitCode = ps.length ? 1 : 0;
} else {
  const sharp = require('sharp');
  (async () => {
    let made = 0;
    const next = {};
    for (const f of list) {
      const src = path.join(SRC, f);
      const h = sha(src);
      const old = manifest[name(f)];
      const meta = await sharp(src).metadata();
      const entry = { w: meta.width, h: meta.height, sha: h };
      for (const k of needs(meta.width)) {
        const out = path.join(SRC, k, f);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        if (!(sameConfig && old && old.sha === h && old[k] && fs.existsSync(out) && sha(out) === old[k])) {
          await sharp(src).resize({ width: SIZES[k] }).webp({ quality: QUALITY, effort: 6 }).toFile(out);
          made++;
        }
        entry[k] = sha(out);
      }
      next[name(f)] = entry;
    }
    // 要らなくなった軽い版を消す（.webp だけ。--check と同じ範囲）
    for (const k of Object.keys(SIZES)) {
      for (const f of webpIn(path.join(SRC, k))) {
        if (!next[name(f)] || !next[name(f)][k]) fs.rmSync(path.join(SRC, k, f));
      }
    }
    fs.writeFileSync(MANIFEST, JSON.stringify({ config: CONFIG, photos: next }, null, 1) + '\n');
    fs.writeFileSync(WIDTHS, JSON.stringify(widthsOf(next)) + '\n');
    console.log(`作成 ${made}枚／元 ${list.length}枚`);
  })();
}
