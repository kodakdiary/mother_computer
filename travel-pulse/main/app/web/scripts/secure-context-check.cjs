// HTTPS（か localhost）でしか使えないブラウザの機能を画面のコードに入れていないか調べる
//   node secure-context-check.cjs         … src を行ごとに調べ、場所と代わりの書き方を出す（npm run build の最初）
//   node secure-context-check.cjs --dist  … 仕上がった dist/assets/*.js を調べる（npm run build の最後）。
//        書き方の揺れ（const { randomUUID } = crypto・crypto?.randomUUID・crypto["randomUUID"]・改行をはさむ等）と、
//        依存パッケージに入っているものも拾う（src の検査だけでは見逃す＝敵対的レビュー）
// AWS の環境は HTTP。手元の点検は 127.0.0.1 で開くので、こうした機能が使えてしまい気づけない
// （11/30：予約画面の crypto.randomUUID が AWS でだけ失敗し、予約できなかった）
// HTTPS 化が決まっても、決まるまでの間に作った環境と手元の点検のずれを残さないため、この検査は残す
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '../src');
const DIST = path.join(__dirname, '../dist/assets');
// 仕上がりの JS は圧縮で名前が変わらない部分（ブラウザの機能名）だけで探す
const DIST_NAMES = /\b(randomUUID|subtle|clipboard|serviceWorker|getUserMedia|geolocation|requestPermission)\b|navigator\.(share|credentials)\b/g;

if (process.argv.includes('--dist')) {
  if (!fs.existsSync(DIST)) { console.log('dist/assets が無い（vite build の後に流す）'); process.exit(1); }
  const hits = [];
  for (const f of fs.readdirSync(DIST).filter((x) => x.endsWith('.js'))) {
    const js = fs.readFileSync(path.join(DIST, f), 'utf8');
    for (const m of js.matchAll(DIST_NAMES)) hits.push(`${f}: …${js.slice(Math.max(0, m.index - 40), m.index + 40).replace(/\s+/g, ' ')}…`);
  }
  for (const x of hits) console.log(` - ${x}`);
  console.log(hits.length ? `仕上がりの JS に HTTPS でしか使えない機能の名前：${hits.length}件（AWS の HTTP の環境で動かない）` : '仕上がりの JS：HTTPS でしか使えない機能の名前なし');
  process.exit(hits.length ? 1 : 0);
}
// 名前と、代わりに使うもの
const BANNED = [
  [/\bcrypto\.randomUUID\b/, 'newRequestKey()（api.ts。crypto.getRandomValues は HTTP でも使える）'],
  [/\bcrypto\.subtle\b/, 'サーバー側で計算する'],
  [/\bnavigator\.clipboard\b/, '文字を選んでコピーしてもらう'],
  [/\bnavigator\.serviceWorker\b|\bserviceWorker\.register\b/, '使わない'],
  [/\bnavigator\.share\b/, 'リンクを表示する'],
  [/\bnavigator\.credentials\b/, '使わない'],
  [/\bgetUserMedia\b/, '使わない'],
  [/\bnavigator\.geolocation\b/, 'エリアを選んでもらう'],
  [/\bNotification\.requestPermission\b/, '使わない'],
];

const files = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (/\.(tsx?|jsx?)$/.test(e.name)) files.push(p);
  }
})(SRC);

const found = [];
for (const f of files) {
  fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
    if (/^\s*(\/\/|\/\*|\*)/.test(line)) return; // 説明のコメントは除く（書き方の揺れは --dist が拾う）
    for (const [re, alt] of BANNED) if (re.test(line)) found.push(`${path.relative(SRC, f)}:${i + 1} ${line.trim()}  → 代わりに ${alt}`);
  });
}
for (const x of found) console.log(` - ${x}`);
console.log(found.length
  ? `HTTPS でしか使えない機能：${found.length}件（AWS の HTTP の環境で動かない。scripts/secure-context-check.cjs）`
  : `HTTPS でしか使えない機能：なし（${files.length}ファイル）`);
process.exitCode = found.length ? 1 : 0;
