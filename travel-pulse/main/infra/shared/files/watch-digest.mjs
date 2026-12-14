import { roster } from './team-roster.mjs';
// 運営の部屋（Teams）へ、見張りの様子を「チェックシート」の一覧表で決まった時刻に送る Lambda（docs/watch.md 14.）。12/11 藤原さん：
// 1件ずつの通知だと点でしか分からない。行＝課題・列＝チーム（実行6組。参考組を含む）・ます＝✅ 今は無い／❌ まだある／⚠ 要確認／? 記録が古い・無い。
// 表の下に「前回の表からの変化」（直した・出た・記録が止まった）。前回の表の要約は SSM（/travel-pulse/ops/watch-digest/last-<prod|rehearsal>）に置く。
// データは運営の S3（travel-pulse-watch-<運営>）の <チーム>/state.json（見張りが5分ごとに置く今の症状。ops/watch/src/decide.ts の WatchState）と
// <チーム>/runs/<日付>/<時刻>.json（1回ごとの記録。直した時刻・お客様の有無を見る）。読むだけ。
// webhook の URL は秘密：SSM の SecureString から読み、ログ・戻り値・エラーに出さない。カードの形は中継と同じ部品（teams-relay.mjs の toCard）。
// 予行（mode rehearsal）：対象は team6 だけ・題に【練習】・前回の表は本番と別。dryRun：送らない・前回の表を置かない（表の文字だけ返す）。
// 外部の依存なし（S3・SSM は Lambda の Node.js に入っている AWS SDK v3。試験は偽物を渡す＝ops/test/watch-digest-test.mjs）。
import { toCard } from './teams-relay.mjs';

const OK = '✅';
const NG = '❌';
const WARN = '⚠';
const UNKNOWN = '?';

// 行＝課題。見張りの条件のキー（ops/watch/src/decide.ts・run.ts の conds の key）をまとめる。上から順に当てる
export const ROWS = [
  { id: 'sale', label: 'タイムセールの課題', bad: NG, match: (k) => /^(sale_|banner_)/.test(k) }, // sale_early・sale_missing・sale_late・sale_period_mismatch・banner_missing・banner_wrong
  { id: 'slow', label: 'アプリが遅い（障害）', bad: NG, match: (k) => k === 'slow' },
  { id: 'errors', label: 'エラーが多い', bad: WARN, match: (k) => k === 'errors' },
  { id: 'delay', label: '予約の集計の遅れ', bad: NG, match: (k) => k === 'delay' },
  { id: 'logs', label: 'ログが多い', bad: NG, match: (k) => k === 'logs' },
  { id: 'failed', label: '見張りが確かめられない', bad: WARN, match: (k) => k.startsWith('failed:') },
  { id: 'other', label: 'その他（中身を見る）', bad: WARN, match: () => true, onlyIfAny: true }, // 知らないキー（増えたとき）。出ているときだけ行を出す
];
export const rowOf = (key) => ROWS.find((r) => r.match(key));

// 12/13 藤原さん：見張りの条件（state.json）に無い2つを、見張りが置く別の記録から行にする（表の下側に足す）。
//  むだの資源（仕掛け waste。docs/watch.md 15.）：<チーム>/waste.json。✅ 3つとも消えた（消えた時刻）／❌ 残りN／? 記録が無い・古い・読めない
//  ログの個人情報（P3。docs/watch.md 12.）：<チーム>/pii/<YYYY-MM-DDTHH>.json（1時間1つ）。採点する範囲（PII_RANGE）の行の合計。
//    ✅ 0行（範囲の閉じた時間が全部そろっている）／❌ N行／⚠ 0行だが欠けた・数えられない時間がある／? まだ1時間も無い・読めない
//  読めないときは ? にして表は出す（新しい行のせいで表全体を止めない）。ますは記号、文字（時刻・残り・行数）は別に持つ（前回の表の要約は記号だけ）
export const EXTRA_ROWS = [
  { id: 'waste', label: 'むだの資源' },
  { id: 'pii', label: 'ログの個人情報' },
];
// 採点する範囲（ops/watch/src/schedule.ts の CONTEST_TIME.p3 と同じ。ずれは ops/test/watch-digest-test.mjs が見る）
export const PII_RANGE = { from: '2026-12-14T09:00:00+09:00', to: '2026-12-18T00:00:00+09:00' };
const HOUR = 3600_000;
// 見張りは hh:05〜10 ごろに閉じた1時間を数える。閉じてこの分を過ぎても無い時間を「欠けた」とする（直近の時間は数え待ち＝欠けにしない）
export const PII_WAIT_MIN = 20;
const WASTE_KINDS = ['eip', 'volume', 'snapshot'];

// waste.json を読んだ結果 → { mark, text, note, doneAt }
export function wasteCell(got, now, staleMin) {
  const unknown = (note) => ({ mark: UNKNOWN, text: UNKNOWN, note: `むだの資源：${note}` });
  if (got.error) return unknown(`記録を読めない（${got.error}）`);
  if (!got.body) return unknown('記録（waste.json）が無い（見張りのイメージが前のまま・まだ動いていない）');
  let v;
  try {
    v = JSON.parse(got.body);
    if (v.version !== 1 || !v.resources || WASTE_KINDS.some((k) => !v.resources[k] || typeof v.resources[k] !== 'object')) throw new Error('形');
  } catch {
    return unknown('記録（waste.json）が壊れている');
  }
  const checked = typeof v.lastCheckedAt === 'string' && Number.isFinite(Date.parse(v.lastCheckedAt)) ? new Date(v.lastCheckedAt) : got.lastModified ?? null;
  if (!checked) return unknown('記録に確かめた時刻が無い');
  const ageMin = (now.getTime() - checked.getTime()) / 60_000;
  if (ageMin > staleMin) return unknown(`記録が${Math.floor(ageMin)}分前で古い（見張りが止まっていないか）`);
  const left = WASTE_KINDS.filter((k) => v.resources[k].firstSeenAt && !v.resources[k].removedAt).length;
  const never = WASTE_KINDS.filter((k) => !v.resources[k].firstSeenAt).length;
  if (left > 0) return { mark: NG, text: `${NG} 残り${left}`, note: never ? `むだの資源：一度も見えていないものが ${never} つある（仕掛けが入っていない・見張りの前に消した）` : null };
  if (never > 0) return unknown(`一度も見えていないものが ${never} つある（仕掛けが入っていない・見張りの前に消した。消えた時刻は分からない）`);
  const doneAt = typeof v.allRemovedAt === 'string' ? v.allRemovedAt : null;
  return { mark: OK, text: `${OK} ${doneAt ? when(doneAt, now) : ''}`.trim(), note: null, doneAt };
}

// 1時間ごとの記録（hourKey → { body } か { error }）から、範囲の閉じた時間を足す。listed＝置いてある時間のキー（YYYY-MM-DDTHH）
export function piiCell(listed, files, now, range = PII_RANGE) {
  const unknown = (note) => ({ mark: UNKNOWN, text: UNKNOWN, note: `ログの個人情報：${note}` });
  const from = Date.parse(range.from), to = Date.parse(range.to);
  const want = [];
  for (let h = from; h + HOUR <= to && h + HOUR <= now.getTime(); h += HOUR) want.push(h);
  if (!want.length) return unknown(`採点する範囲（${jst(new Date(from)).md} ${jst(new Date(from)).hm}〜）の時間がまだ1つも閉じていない`);
  const keyOf = (h) => new Date(h + 9 * HOUR).toISOString().slice(0, 13);
  let n = 0, got = 0;
  const lacking = [], unread = [], broken = [];
  for (const h of want) {
    const k = keyOf(h);
    const closedLongAgo = h + HOUR + PII_WAIT_MIN * 60_000 <= now.getTime();
    if (!listed.has(k)) { if (closedLongAgo) lacking.push(h); continue; }
    const f = files[k];
    let v = null;
    try { if (!f || f.error || !f.body) throw new Error(); v = JSON.parse(f.body); } catch { broken.push(h); continue; }
    if (v.pii === null || typeof v.pii !== 'object') { unread.push(h); continue; } // 数えられない（ログが消えていた）＝0 にしない
    const vals = Object.values(v.pii);
    if (!vals.length || !vals.every((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0)) { broken.push(h); continue; }
    n += vals.reduce((a, b) => a + b, 0);
    got++;
  }
  const hm = (ts) => `${ts.length} 時間（${ts.slice(0, 3).map((t) => `${jst(new Date(t)).md} ${jst(new Date(t)).hm}`).join('・')}${ts.length > 3 ? ' ほか' : ''}）`;
  const why = [
    lacking.length ? `記録が無い ${hm(lacking)}` : '',
    unread.length ? `ログが消えていて数えられない ${hm(unread)}` : '',
    broken.length ? `記録を読めない ${hm(broken)}` : '',
  ].filter(Boolean).join('・');
  if (n > 0) return { mark: NG, text: `${NG} ${n}行`, note: why ? `ログの個人情報：${n}行のほかに ${why}（その時間は数えていない）` : null, n };
  if (got === 0) return unknown(why || '閉じた時間の記録がまだ無い（見張りが毎時 05〜10 分ごろに置く）');
  if (why) return { mark: WARN, text: `${WARN} 0行`, note: `ログの個人情報：0行だが ${why}（0 とは言えない。見張りが取り返す。docs/watch.md 12.）`, n };
  return { mark: OK, text: `${OK} 0行`, note: null, n };
}

const pad = (n) => String(n).padStart(2, '0');
// 日本時間の日付（YYYY-MM-DD）・時刻（HHMMSS）・表示（12/14 21:00）
export function jst(d) {
  const j = new Date(d.getTime() + 9 * 3600_000);
  const date = `${j.getUTCFullYear()}-${pad(j.getUTCMonth() + 1)}-${pad(j.getUTCDate())}`;
  return { date, time: `${pad(j.getUTCHours())}${pad(j.getUTCMinutes())}${pad(j.getUTCSeconds())}`, md: `${j.getUTCMonth() + 1}/${j.getUTCDate()}`, hm: `${pad(j.getUTCHours())}:${pad(j.getUTCMinutes())}` };
}
const when = (iso, now) => {
  if (!iso) return '（時刻は分からない）';
  const a = jst(new Date(iso));
  return a.date === jst(now).date ? a.hm : `${a.md} ${a.hm}`;
};

// 1チームの今のます。entry = { state, lastModified, problem }（problem があれば全部 ?）
export function teamCells(entry, now, staleMin) {
  const cells = {};
  const since = {};
  let problem = entry.problem ?? null;
  if (!problem && entry.lastModified) {
    const ageMin = (now.getTime() - entry.lastModified.getTime()) / 60_000;
    if (ageMin > staleMin) problem = `記録が${Math.floor(ageMin)}分前で古い（見張りが止まっていないか）`;
  }
  if (problem) {
    for (const r of ROWS) cells[r.id] = UNKNOWN;
    return { cells, since, problem };
  }
  for (const r of ROWS) cells[r.id] = OK;
  for (const [k, v] of Object.entries(entry.state.active)) {
    const r = rowOf(k);
    cells[r.id] = r.bad;
    const s = v && typeof v.since === 'string' ? v.since : null;
    if (s && (!since[r.id] || s < since[r.id])) since[r.id] = s;
  }
  return { cells, since, problem: null };
}

// state.json を読んだ結果 → entry
export function parseEntry(got) {
  if (got.error) return { problem: `記録を読めない（${got.error}）` };
  if (!got.body) return { problem: '記録が無い（見張りが off か、まだ動いていない）' };
  try {
    const v = JSON.parse(got.body);
    if (v.version !== 1 || !v.active || typeof v.active !== 'object') throw new Error('形');
    return { state: v, lastModified: got.lastModified ?? null };
  } catch {
    return { problem: '記録（state.json）が壊れている' };
  }
}

// runs の記録の並び（古い順）から、その行が最後に出ていた回の次の回の時刻＝直した時刻
export function fixTime(runs, row) {
  let last = -1;
  runs.forEach((r, i) => { if (r.keys.some((k) => rowOf(k) === row)) last = i; });
  if (last === -1) return null; // 窓の中で一度も出ていない（窓より前に直った）
  return runs[last + 1]?.at ?? null;
}

// 表を作る。teams・entries（チーム→entry）・prev（前回の要約 or null）・runsOf（チーム→古い順の記録。直したチームだけ呼ぶ）・latestOf（チーム→最新の記録）
export async function buildDigest({ teams, entries, prev, now, staleMin, runsOf, latestOf, extras = {} }) {
  const per = {};
  for (const t of teams) per[t] = teamCells(entries[t], now, staleMin);
  const rows = ROWS.filter((r) => !r.onlyIfAny || teams.some((t) => per[t].cells[r.id] !== OK && per[t].cells[r.id] !== UNKNOWN));
  const changes = [];
  const notes = [];
  for (const t of teams) {
    const cur = per[t];
    if (cur.problem) notes.push(`${t}：${cur.problem}`);
    else if (latestOf) {
      const last = await latestOf(t).catch(() => null);
      if (last && last.customers === false) notes.push(`${t}：今はお客様がいない（遅さ・エラー・集計の遅れは測っていないので ✅ になる）`);
    }
    for (const x of EXTRA_ROWS) { const c = extras[t]?.[x.id]; if (c?.note) notes.push(`${t}：${c.note}`); }
    if (prev) {
      // 新しい行の変化（前回の要約に extra が無い＝この行を足す前の表なら出さない）
      const pb = prev.extra?.[t];
      const w = extras[t]?.waste;
      if (pb && w && w.mark === OK && pb.waste !== OK) changes.push(`${t} がむだの資源を全部消した ${when(w.doneAt, now)}`);
      const p = extras[t]?.pii;
      if (pb && p && p.mark === NG && pb.pii === OK) changes.push(`${t} のログに個人情報が出た（範囲の合計 ${p.n}行）`);
    }
    if (!prev) continue;
    const before = prev.cells?.[t];
    const wasUnknown = !before || Object.values(before).every((m) => m === UNKNOWN);
    if (cur.problem) {
      if (!wasUnknown) changes.push(`${t} の記録が見えなくなった（${cur.problem}）`);
      continue;
    }
    if (wasUnknown && before) changes.push(`${t} の記録が戻った`);
    let runs = null;
    for (const r of ROWS) {
      const b = before?.[r.id] ?? OK;
      const c = cur.cells[r.id];
      if (b === c || b === UNKNOWN) continue;
      if (c === OK) {
        if (runs === null) runs = runsOf ? await runsOf(t, prev.at).catch(() => []) : [];
        changes.push(`${t} が「${r.label}」を直した ${when(fixTime(runs, r), now)}`);
      } else if (b === OK) {
        changes.push(`${t} に「${r.label}」が出た ${when(cur.since[r.id], now)}`);
      }
    }
  }
  const extra = Object.fromEntries(teams.map((t) => [t, Object.fromEntries(EXTRA_ROWS.map((x) => [x.id, extras[t]?.[x.id]?.mark ?? UNKNOWN]))]));
  const summary = { v: 1, at: now.toISOString(), teams, cells: Object.fromEntries(teams.map((t) => [t, per[t].cells])), extra };
  return { teams, rows, per, changes, notes, prev, summary, now, extras };
}

export const LEGEND = `${OK} 今は無い　${NG} まだある　${WARN} 要確認（確かめられない・エラーが多い）　${UNKNOWN} 記録が古い・無い\nむだの資源：${OK} 3つとも消した（消えた時刻）／${NG} 残りの数。ログの個人情報：大会の範囲で個人情報が出たログの行の合計（${WARN} 0行だが欠けた時間がある）`;

export function title(d, { mode, final }) {
  const head = mode === 'rehearsal' ? '【練習】' : final ? '【最後の表】' : '【運営の表】';
  const a = jst(d.now);
  const labels = d.teams.map(t => mode !== 'rehearsal' && roster.referenceTeams.includes(t) ? t + 'は参考記録' : t);
  return `${head}${a.md} ${a.hm} 見張りのまとめ（${labels.join('・')}）`;
}

function changesText(d) {
  if (!d.prev) return '前回の表からの変化：前回の表が無い（初めての表）';
  const p = jst(new Date(d.prev.at));
  const head = `前回の表（${p.md} ${p.hm}）からの変化：`;
  return d.changes.length ? `${head}\n${d.changes.map((c) => `・${c}`).join('\n')}` : `${head}なし`;
}

// 表の下の文（凡例・変化・注意）
export function footText(d) {
  const parts = [LEGEND, changesText(d)];
  if (d.notes.length) parts.push(`注意：\n${d.notes.map((n) => `・${n}`).join('\n')}`);
  parts.push('見方・止め方：docs/watch.md 14.');
  return parts.join('\n\n');
}

const extraText = (d, t, id) => d.extras?.[t]?.[id]?.text ?? UNKNOWN;

// 文字だけの表（手で出したときの画面・ログ用。等幅でなくても読めるよう1行＝1課題）
export function renderText(d, opt) {
  const lines = [title(d, opt), ''];
  for (const r of d.rows) lines.push(`${r.label}：${d.teams.map((t) => `${t} ${d.per[t].cells[r.id]}`).join(' / ')}`);
  for (const x of EXTRA_ROWS) lines.push(`${x.label}：${d.teams.map((t) => `${t} ${extraText(d, t, x.id)}`).join(' / ')}`);
  return `${lines.join('\n')}\n\n${footText(d)}`;
}

// Teams のカード（Adaptive Card 1.2。toCard の形に、表＝ColumnSet の行を題の下へ差し込む）
export function renderCard(d, opt) {
  const card = toCard(title(d, opt), footText(d));
  const col = (text, w, extra = {}) => ({ type: 'Column', width: w, items: [{ type: 'TextBlock', text, wrap: true, ...extra }] });
  const head = {
    type: 'ColumnSet',
    columns: [col('課題', 3, { weight: 'Bolder', size: 'Small' }), ...d.teams.map((t) => col(t, 1, { weight: 'Bolder', size: 'Small', horizontalAlignment: 'Center' }))],
  };
  const rows = d.rows.map((r) => ({
    type: 'ColumnSet',
    separator: true,
    columns: [col(r.label, 3, { size: 'Small' }), ...d.teams.map((t) => col(d.per[t].cells[r.id], 1, { horizontalAlignment: 'Center' }))],
  }));
  const extraRows = EXTRA_ROWS.map((x) => ({
    type: 'ColumnSet',
    separator: true,
    columns: [col(x.label, 3, { size: 'Small' }), ...d.teams.map((t) => col(extraText(d, t, x.id), 1, { horizontalAlignment: 'Center' }))],
  }));
  card.attachments[0].content.body.splice(1, 0, head, ...rows, ...extraRows);
  return card;
}

// ---- 呼び出し ----
// deps：s3Get(key)→{ body, lastModified }（無ければ body null。読めなければ例外）・s3List(prefix)→キーの配列・
//       ssmGet(name, decrypt)→値 or null（無い）・ssmPut(name, value)・fetchFn（fetch と同じ形）・log・now()
// cfg：teams（本番の実行対象）・rehearsalTeams（予行の対象）・webhookParam・summaryPrefix・staleMin
export function createHandler({ s3Get, s3List, ssmGet, ssmPut, fetchFn, log = console.log, now = () => new Date(), cfg }) {
  const prodTeams = roster.executionTeams;
  // 構成ミス・欠落・重複・予行用の読取先の混入を、S3 を読む前に拒否する。
  const exact = (actual, expected) => Array.isArray(actual) && actual.length === expected.length
    && actual.every((t, i) => t === expected[i]);
  if (!exact(cfg.teams, prodTeams)) throw new Error('本番の対象が日程正本の実行組と一致しない');
  if (!exact(cfg.rehearsalTeams, roster.referenceTeams)) throw new Error('予行の対象が一致しない');
  const staleMin = cfg.staleMin;
  cfg = { ...cfg, piiRange: cfg.piiRange ?? PII_RANGE };
  if (!(Date.parse(cfg.piiRange.from) < Date.parse(cfg.piiRange.to))) throw new Error('個人情報の範囲（PII_FROM・PII_TO）の形が違う');

  async function readState(t) {
    try {
      const g = await s3Get(`${t}/state.json`);
      return parseEntry(g ?? { body: null });
    } catch (e) {
      const code = (e && (e.name || e.Code)) || 'Error';
      // 置いていないキーは、一覧の権限が無いと AccessDenied になる（S3 の仕組み）。区別できないので両方を書く
      return parseEntry({ error: code === 'AccessDenied' ? '無いか読めない' : code });
    }
  }
  async function listRuns(t, sinceIso, n) {
    const end = now();
    const from = new Date(Math.max(Date.parse(sinceIso), end.getTime() - 26 * 3600_000));
    const dates = new Set();
    for (let x = from.getTime(); x <= end.getTime() + 1; x += 6 * 3600_000) dates.add(jst(new Date(x)).date);
    dates.add(jst(end).date);
    const fromKey = `${t}/runs/${jst(from).date}/${jst(from).time}`;
    const keys = [];
    for (const dt of [...dates].sort()) keys.push(...(await s3List(`${t}/runs/${dt}/`)));
    return keys.filter((k) => /\/\d{6}\.json$/.test(k) && k > fromKey).sort().slice(-n);
  }
  async function readRun(k) {
    const g = await s3Get(k);
    const v = JSON.parse(g.body);
    return { at: v.at, customers: v.customers, keys: (v.conditions ?? []).map((c) => c.key) };
  }
  const runsOf = async (t, sinceIso) => {
    const keys = await listRuns(t, sinceIso, 60); // 3時間＝36回（5分ごと）。多すぎる窓は新しい方だけ
    const out = [];
    for (let i = 0; i < keys.length; i += 10) out.push(...(await Promise.all(keys.slice(i, i + 10).map(readRun))));
    return out.sort((a, b) => (a.at < b.at ? -1 : 1));
  };
  const latestOf = async (t) => {
    const keys = await listRuns(t, new Date(now().getTime() - 30 * 60_000).toISOString(), 1);
    return keys.length ? readRun(keys[0]) : null;
  };

  // ---- 新しい行（むだの資源・ログの個人情報）。どんな失敗でも ? にして続ける ----
  const errCode = (e) => { const c = (e && (e.name || e.Code)) || 'Error'; return c === 'AccessDenied' ? '無いか読めない' : String(c).slice(0, 40); };
  async function readWaste(t, at) {
    try {
      let g;
      try { g = await s3Get(`${t}/waste.json`); } catch (e) { g = { error: errCode(e) }; }
      return wasteCell(g ?? { body: null }, at, staleMin);
    } catch { return { mark: UNKNOWN, text: UNKNOWN, note: 'むだの資源：記録を読めない' }; }
  }
  async function readPii(t, at) {
    try {
      const prefix = `${t}/pii/`;
      let keys;
      try { keys = await s3List(prefix); } catch (e) { return { mark: UNKNOWN, text: UNKNOWN, note: `ログの個人情報：記録の一覧を読めない（${errCode(e)}）` }; }
      const from = Date.parse(cfg.piiRange.from), to = Date.parse(cfg.piiRange.to);
      const listed = new Set();
      for (const k of keys) {
        const m = /\/pii\/(\d{4}-\d{2}-\d{2}T\d{2})\.json$/.exec(k);
        if (!m) continue;
        const h = Date.parse(`${m[1]}:00:00+09:00`);
        if (h >= from && h + HOUR <= to && h + HOUR <= at.getTime()) listed.add(m[1]);
      }
      const want = [...listed].sort();
      if (want.length > 120) return { mark: UNKNOWN, text: UNKNOWN, note: 'ログの個人情報：記録が多すぎる' }; // 範囲は最大 87 時間
      const files = {};
      for (let i = 0; i < want.length; i += 10) {
        await Promise.all(want.slice(i, i + 10).map(async (k) => {
          try { files[k] = (await s3Get(`${prefix}${k}.json`)) ?? { error: '無い' }; } catch (e) { files[k] = { error: errCode(e) }; }
        }));
      }
      return piiCell(listed, files, at, cfg.piiRange);
    } catch { return { mark: UNKNOWN, text: UNKNOWN, note: 'ログの個人情報：記録を読めない' }; }
  }

  async function webhook() {
    let v;
    try {
      v = await ssmGet(cfg.webhookParam, true);
    } catch (e) {
      const code = (e && (e.name || e.code)) || 'Error';
      log(`ERROR teams webhook を読めない: ${code}`); // e.message は出さない（念のため）
      throw new Error(`teams webhook を読めない: ${code}`);
    }
    if (typeof v !== 'string' || !/^https:\/\/\S+$/.test(v.trim())) {
      log('ERROR teams webhook not configured');
      throw new Error('teams webhook not configured');
    }
    return v.trim();
  }

  return async function handler(event = {}) {
    const mode = event.mode ?? 'prod';
    if (mode !== 'prod' && mode !== 'rehearsal') throw new Error(`mode は prod か rehearsal: ${String(mode).slice(0, 20)}`);
    const dryRun = event.dryRun === true;
    const final = event.final === true;
    const teams = mode === 'rehearsal' ? cfg.rehearsalTeams : prodTeams;
    const at = now();
    const summaryName = `${cfg.summaryPrefix}/last-${mode}`;

    let prev = null;
    const raw = await ssmGet(summaryName, false); // 読めない（権限など）は例外＝変化を出せないまま送らない
    if (raw) {
      try { prev = JSON.parse(raw); if (prev.v !== 1 || !prev.cells) prev = null; } catch { prev = null; }
      if (!prev) log('前回の表の要約が壊れていたので、初めての表として出す');
    }
    const entries = Object.fromEntries(await Promise.all(teams.map(async (t) => [t, await readState(t)])));
    const extras = Object.fromEntries(await Promise.all(teams.map(async (t) => [t, { waste: await readWaste(t, at), pii: await readPii(t, at) }])));
    const d = await buildDigest({ teams, entries, prev, now: at, staleMin, runsOf, latestOf, extras });
    const text = renderText(d, { mode, final });
    log(`digest ${mode}${final ? ' final' : ''} ${dryRun ? 'dry-run' : ''} rows ${d.rows.length} changes ${d.changes.length} unknown ${teams.filter((t) => d.per[t].problem).join(',') || 'なし'}`);
    if (dryRun) return { result: 'dry-run', mode, text };

    const target = await webhook();
    let res;
    try {
      res = await fetchFn(target, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: Buffer.from(JSON.stringify(renderCard(d, { mode, final })), 'utf8'),
        signal: AbortSignal.timeout(10000),
      });
    } catch (e) {
      const code = (e && ((e.cause && e.cause.code) || e.name)) || 'Error'; // 通信の失敗の文には送り先が入りうる＝種類だけ
      log(`ERROR teams への送信に失敗（通信）: ${code}`);
      throw new Error(`teams send failed: ${code}`);
    }
    if (!res || res.status < 200 || res.status >= 300) {
      const st = res ? res.status : 'none';
      log(`ERROR teams への送信に失敗: status ${st}`);
      throw new Error(`teams send failed: status ${st}`);
    }
    log(`teams sent: status ${res.status}`);
    // 送れた表だけを「前回の表」にする。置けなければ例外（次の表の変化がずれるのを黙らない。やり直しで同じ表がもう1枚出うる）
    try {
      await ssmPut(summaryName, JSON.stringify(d.summary));
    } catch (e) {
      const code = (e && (e.name || e.code)) || 'Error';
      log(`ERROR 前回の表の要約を置けない: ${code}`);
      throw new Error(`summary save failed: ${code}`);
    }
    return { result: 'sent', mode, text };
  };
}

let real = null;
export async function handler(event) {
  if (!real) {
    const { S3Client, GetObjectCommand, ListObjectsV2Command } = await import('@aws-sdk/client-s3');
    const { SSMClient, GetParameterCommand, PutParameterCommand } = await import('@aws-sdk/client-ssm');
    const s3 = new S3Client({});
    const ssm = new SSMClient({});
    const Bucket = process.env.BUCKET;
    const list = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
    real = createHandler({
      cfg: {
        teams: list(process.env.TEAMS ?? ''),
        rehearsalTeams: list(process.env.REHEARSAL_TEAMS ?? ''),
        webhookParam: process.env.WEBHOOK_PARAM || '/travel-pulse/ops/teams-webhook',
        summaryPrefix: process.env.SUMMARY_PREFIX || '/travel-pulse/ops/watch-digest',
        staleMin: Number(process.env.STALE_MIN || 15),
        piiRange: { from: process.env.PII_FROM || PII_RANGE.from, to: process.env.PII_TO || PII_RANGE.to },
      },
      s3Get: async (Key) => {
        try {
          const r = await s3.send(new GetObjectCommand({ Bucket, Key }));
          return { body: await r.Body.transformToString('utf-8'), lastModified: r.LastModified ?? null };
        } catch (e) {
          if (e && e.name === 'NoSuchKey') return null;
          throw e;
        }
      },
      s3List: async (Prefix) => {
        const keys = [];
        let ContinuationToken;
        do {
          const r = await s3.send(new ListObjectsV2Command({ Bucket, Prefix, ContinuationToken }));
          for (const o of r.Contents ?? []) keys.push(o.Key);
          ContinuationToken = r.IsTruncated ? r.NextContinuationToken : undefined;
        } while (ContinuationToken);
        return keys;
      },
      ssmGet: async (Name, WithDecryption) => {
        try {
          return (await ssm.send(new GetParameterCommand({ Name, WithDecryption }))).Parameter?.Value ?? null;
        } catch (e) {
          if (e && e.name === 'ParameterNotFound') return null;
          throw e;
        }
      },
      ssmPut: async (Name, Value) => { await ssm.send(new PutParameterCommand({ Name, Value, Type: 'String', Overwrite: true })); },
      fetchFn: (u, o) => fetch(u, o),
    });
  }
  return real(event);
}
