// 画面の判定（組3：biz-06・07・09・12・14。お客様の画面：biz-01・02・03）の手元の証明（運営専用・配らない）：「配るコード → 不合格」「正解の直し → 合格」
// 「隠すだけの直し → 不合格」「全部の正解を重ねる → 合格」を、AWS も Docker も使わずに確かめる。
// 画面は本物（app/web を版ごとに vite build）、API・入口・Cognito はまね（mock-team.mjs）。判定は本番と同じ check.run(ctx)（lib.ts の httpCtx＋ui.ts の ctx.ui）。
// 版の置き換えは各判定の variants（answer・hide。file は app/web/src からの相対）。組2の試験（ops/test/judge-g2.test.ts）と同じ考え方。
//   NODE_PATH=<作業用>/node_modules node ops/judge/proof/run.mjs [biz-06 biz-07 ...] [--variants shipped,answer,hide,all,fault]
// fault＝正解の版で、画面からの保存・送信だけまねの API が 503 を返す（biz-02・03・07・09・14）→ 判定不能（SKIP・理由の種類 env）になるか（環境の不調を不合格にしない）
// redesign＝正解を全部重ねた版のクラス名とボタンの文字を変えた（画面を作り直した）→ PASS か SKIP（理由の種類 ui_changed・写真が残る）。FAIL にしない
// redesign-shipped＝配るコードを同じく作り直した → FAIL か SKIP（ui_changed・写真）。PASS にしない（12/11 決定）
// 期待と違う組が1つでもあれば終了コード 1。作業用のフォルダは OS の一時フォルダ（tp-judge-proof）。パスワードは毎回乱数で作って表示しない。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const { httpCtx, memoryBaseline, runCheck } = await import(pathToFileURL(path.join(ROOT, 'ops/judge/lib.ts')).href);
const WRITES = ['biz-02', 'biz-03', 'biz-07', 'biz-09', 'biz-14'];
const ALL = ['biz-01', 'biz-02', 'biz-03', 'biz-06', 'biz-07', 'biz-09', 'biz-12', 'biz-14'];
const args = process.argv.slice(2);
const vi = args.indexOf('--variants');
const kinds = (vi >= 0 ? args.splice(vi, 2)[1] : 'shipped,answer,hide,all,fault,redesign,redesign-shipped').split(',');
const ids = args.length ? args : ALL;
const WORK = path.join(os.tmpdir(), 'tp-judge-proof');
const NM = path.join(ROOT, 'app/web/node_modules');
if (!fs.existsSync(NM)) { console.error('app/web/node_modules が無い（npm ci --prefix app/web）'); process.exit(2); }
const checks = {};
for (const id of ALL) checks[id] = (await import(pathToFileURL(path.join(ROOT, `ops/judge/checks/${id}.ts`)).href)).check;

// 画面の版を作る（置き換えを当てて tsc と vite build）。同じ版は1回だけ
const built = new Map();

// 画面を大きく作り直した版（12/11 決定：参加者は画面を自由に作り直してよい）：クラス名を全部 rd- 付きに変え（tsx の className と css の両方。
// 見た目は同じ）、主なボタン・リンクの文字を変える。aria-label・role・label の文字・URL・API は変えない（判定はそちらを目印に寄せた）。
// 期待：正解を全部重ねた版（redesign）は PASS か SKIP（画面が変わった＋写真）、配るコード（redesign-shipped）は FAIL か SKIP（画面が変わった＋写真）。
// どちらも「PASS／FAIL を取り違えない」ことと「判定不能なら理由の種類が ui_changed で写真が残る」ことを見る
const RD_TEXT = [
  ['この部屋を予約', 'この客室で申し込む'], ['ほかのお部屋を選ぶ', '別の客室を探す'], ['予約を確定する', '申し込みを確定'],
  ['この施設に問い合わせる', '施設へメッセージ'], ['変更を保存', '保存する'], ['空室を見る', '客室を見る'], ['>表</button>', '>一覧</button>'],
  ['送信する', 'メッセージを送る'], ['セール価格で予約', 'セール価格で申し込む'],
];
const rdTokens = (s) => s.replace(/(^|\s)(-?[_a-zA-Z][\w-]*)/g, (_, sp, t) => `${sp}rd-${t}`);
function redesignSource(src) {
  // className="a b" → className="rd-a rd-b"
  let s = src.replace(/className="([^"]*)"/g, (_, v) => `className="${rdTokens(v)}"`);
  // className={…}：中の '…' "…" と `…`（${} の外）の文字を置き換える
  s = s.replace(/className=\{/g, '\u0000CN{');
  let out = '', i = 0;
  for (;;) {
    const k = s.indexOf('\u0000CN{', i);
    if (k < 0) { out += s.slice(i); break; }
    out += s.slice(i, k) + 'className={';
    let depth = 1, j = k + 4;
    while (j < s.length && depth > 0) { if (s[j] === '{') depth++; else if (s[j] === '}') depth--; j++; }
    const expr = s.slice(k + 4, j - 1)
      .replace(/([=!]==?\s*)?'([^']*)'(\s*[=!]==?)?/g, (m, a, v, b) => (a || b ? m : `'${rdTokens(v)}'`)) // 比べる相手（x === 'open'）は変えない
      .replace(/`([^`]*)`/g, (_, v) => '`' + v.split(/(\$\{[^}]*\})/).map((p) => (p.startsWith('${') ? p : rdTokens(p))).join('') + '`');
    out += expr + '}';
    i = j;
  }
  for (const [a, b] of RD_TEXT) out = out.split(a).join(b);
  return out;
}
const redesignCss = (css) => css.replace(/url\([^)]*\)|\.(-?[_a-zA-Z][\w-]*)/g, (m, c) => (c ? `.rd-${c}` : m));
function redesign(dir) {
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  let n = 0;
  for (const f of walk(path.join(dir, 'src'))) {
    if (/\.tsx$/.test(f)) { const a = fs.readFileSync(f, 'utf8'); const b = redesignSource(a); if (a !== b) { fs.writeFileSync(f, b); n++; } }
    else if (/\.css$/.test(f)) { fs.writeFileSync(f, redesignCss(fs.readFileSync(f, 'utf8'))); n++; }
  }
  if (n < 10) throw new Error(`作り直しの置き換えが少ない（${n} ファイル）`);
}

function build(name, patches, { rd = false } = {}) {
  if (built.has(name)) return built.get(name);
  const dir = path.join(WORK, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.cpSync(path.join(ROOT, 'app/web'), dir, { recursive: true, filter: (s) => !/[\\/](node_modules|dist)$/.test(s) });
  fs.symlinkSync(NM, path.join(dir, 'node_modules'), 'junction');
  for (const p of patches) {
    const f = path.join(dir, 'src', p.file);
    const s = fs.readFileSync(f, 'utf8');
    const k = s.split(p.from).length - 1;
    if (k !== (p.count ?? 1)) throw new Error(`${name}: ${p.file} に置き換え元が ${k} 回（仕込みの場所がずれた）: ${p.from.slice(0, 60)}`);
    fs.writeFileSync(f, s.split(p.from).join(p.to));
  }
  if (rd) redesign(dir);
  const run = (a) => { const r = spawnSync(process.execPath, a, { cwd: dir, encoding: 'utf8' }); if (r.status !== 0) throw new Error(`${name}: ${a.join(' ')} が失敗\n${r.stdout}${r.stderr}`); };
  run([path.join(NM, 'typescript/bin/tsc'), '--noEmit', '-p', dir]);
  run([path.join(NM, 'vite/bin/vite.js'), 'build', '--logLevel', 'error', '--outDir', path.join(dir, 'dist'), '--emptyOutDir']);
  built.set(name, path.join(dir, 'dist'));
  return path.join(dir, 'dist');
}

const pw = () => `Pw-${randomBytes(12).toString('base64url')}-9a`;
let port = 4800 + 2 * Math.floor(Math.random() * 50);
async function judge(id, dist, fault = false, job = id) {
  const p = port; port += 2;
  const secret = { MOCK_EDGE_USER: 'team9', MOCK_EDGE_PASS: pw(), MOCK_OP_PASS: pw(), MOCK_HQ_USER: 'team09ID', MOCK_HQ_PASS: pw() };
  const mock = spawn(process.execPath, [path.join(ROOT, 'ops/judge/proof/mock-team.mjs'), '--port', String(p), '--dist', dist], { env: { ...process.env, ...secret, MOCK_EDGE_WRITE_FAIL: fault ? '1' : '0' }, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise((r) => mock.stdout.once('data', r));
    const alb = `http://127.0.0.1:${p}`, edge = `http://127.0.0.1:${p + 1}`;
    const user = (role) => (role === 'HQ' ? secret.MOCK_HQ_USER : role.toLowerCase());
    const pass = (role) => (role === 'HQ' ? secret.MOCK_HQ_PASS : secret.MOCK_OP_PASS);
    const tokens = new Map();
    const token = (role) => {
      if (!tokens.has(role)) {
        tokens.set(role, fetch(`${alb}/__cognito`, { method: 'POST', body: JSON.stringify({ AuthFlow: 'USER_PASSWORD_AUTH', AuthParameters: { USERNAME: user(role), PASSWORD: pass(role) } }) })
          .then((r) => r.json()).then((j) => j.AuthenticationResult.AccessToken));
      }
      return tokens.get(role);
    };
    const logs = [];
    // 画面は入口（Basic）のまね、API は ALB 直のまね（本番の判定と同じ分け方）
    const ctx = httpCtx(alb, token, 20_000, { log: (m) => logs.push(m), ui: { base: edge, edge: { username: secret.MOCK_EDGE_USER, password: secret.MOCK_EDGE_PASS }, user, pass, cognitoStub: `${alb}/__cognito` }, initial: memoryBaseline(), inquiryPerMin: 1000, evidenceDir: path.join(WORK, 'evidence', job) }); // まねに回数制限は無い。写真は作業用のフォルダ（本番は ops/.out/judge/<チーム>）
    return { ...(await runCheck(checks[id], ctx)), logs };
  } finally {
    mock.kill();
  }
}

const EXPECT = { shipped: 'FAIL', answer: 'PASS', hide: 'FAIL', all: 'PASS', fault: 'SKIP', redesign: 'PASS か SKIP（画面）', 'redesign-shipped': 'FAIL か SKIP（画面）' };
// 画面が変わったときの判定不能：理由の種類が ui_changed で、写真（png）が実際に残っていること
const uiSkip = (r) => r.verdict === 'SKIP' && r.skipKind === 'ui_changed' && (r.evidence ?? []).some((f) => f.endsWith('.png') && fs.existsSync(path.resolve(ROOT, f)));
const matches = (v, r) => (v === 'redesign' ? r.verdict === 'PASS' || uiSkip(r)
  : v === 'redesign-shipped' ? r.verdict === 'FAIL' || uiSkip(r)
    : v === 'fault' ? r.verdict === 'SKIP' && r.skipKind === 'env' // 環境の不調は「画面が変わった」と取り違えない
      : r.verdict === EXPECT[v]);
const jobs = [];
for (const v of kinds) for (const id of ids) {
  const c = checks[id];
  if (v === 'shipped') jobs.push({ id, v, build: 'shipped', patches: [] });
  else if (v === 'answer') jobs.push({ id, v, build: `${id}-answer`, patches: c.variants.answer });
  else if (v === 'all') jobs.push({ id, v, build: 'all', patches: ALL.flatMap((x) => checks[x].variants.answer) });
  else if (v === 'fault') { if (WRITES.includes(id)) jobs.push({ id, v, label: '画面の書き込みが 503', build: `${id}-answer`, patches: c.variants.answer }); }
  else if (v === 'hide') c.variants.hide.forEach((h, i) => jobs.push({ id, v, label: h.name, build: `${id}-hide${i}`, patches: h.patches }));
  else if (v === 'redesign') jobs.push({ id, v, label: '正解を全部＋画面を作り直した', build: 'all-redesign', patches: ALL.flatMap((x) => checks[x].variants.answer), rd: true });
  else if (v === 'redesign-shipped') jobs.push({ id, v, label: '配るコード＋画面を作り直した', build: 'shipped-redesign', patches: [], rd: true });
}
fs.mkdirSync(WORK, { recursive: true });
fs.rmSync(path.join(WORK, 'evidence'), { recursive: true, force: true }); // 前の回の写真を残さない（写真が残ったかを毎回確かめる）
for (const j of jobs) j.dist = build(j.build, j.patches, { rd: !!j.rd });
console.log(`画面の版 ${built.size} 個を作った。判定 ${jobs.length} 組を流す`);
const rows = [];
let bad = 0;
const queue = [...jobs];
await Promise.all(Array.from({ length: 3 }, async () => {
  for (let j; (j = queue.shift());) {
    const r = await judge(j.id, j.dist, j.v === 'fault', `${j.id}-${j.v}${j.build.includes('hide') ? `-${j.build.split('-').pop()}` : ''}`);
    // 後片付けの失敗（lib.ts の Result.cleanup。本番は終了コード 4）が1つでもあれば、合否が期待どおりでも NG
    const ok = matches(j.v, r) && !(r.cleanup?.length);
    if (!ok) bad++;
    const why = r.notes.filter((n) => n.startsWith('NG') || n.startsWith('判定不能') || n.startsWith('後片付け')).join(' / ').replace(/\|/g, '／');
    const got = `${r.verdict}${r.skipKind ? `（${r.skipKind}）` : ''}`;
    rows.push(`| ${j.id} | ${j.v}${j.label ? `（${j.label}）` : ''} | ${EXPECT[j.v]} | ${got} | ${ok ? 'OK' : '**NG**'} | ${why.slice(0, 160)} |`);
    console.log(`${ok ? 'OK' : 'NG'} ${j.id} ${j.v}: ${got} ${why.slice(0, 200)}`);
    if (r.evidence?.length) console.log(`    写真と記録: ${r.evidence.join('・')}`);
    if (!ok || process.env.PROOF_VERBOSE) console.log(r.notes.map((n) => `    ${n}`).join('\n'));
  }
}));
rows.sort();
console.log(['', '| 問題 | 版 | 期待 | 結果 | 一致 | NG の理由 |', '|---|---|---|---|---|---|', ...rows].join('\n'));
console.log(bad ? `NG ${bad} 組が期待と違う` : `OK 全 ${jobs.length} 組が期待どおり`);
process.exit(bad ? 1 : 0);
