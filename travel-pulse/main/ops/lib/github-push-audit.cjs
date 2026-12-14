// ops/github-push-audit.sh の判定（GitHub は呼ばない。取ってきたページを読むだけ）。
//   node ops/lib/github-push-audit.cjs run <結果の JSON> <状態の JSON（前回まで）> <次の状態の JSON> <知らせる文の置き場> < 下の形
//   表を出す。終わりの値 0＝他チームの書き込みなし（実行6組 を全部読めた・名簿あり）・1＝見つかった・3＝読めない／名簿が無い（見つかったものがあっても 3）
//
// 入力（行の頭が ## の行が区切り。ほかは直前の ##PAGE の中身＝GitHub API の JSON そのまま）：
//   ##PARAM <名前> <値>          from / to / now（UTC の ISO）・org
//   ##ALLOW <ログイン>             運営・GitHub Actions の bot（どのリポジトリでも OK）
//   ##ROSTER <ログイン> <teamN>    名簿（ops/.out/github-roster.tsv か SSM）。1行でも形が違えば ##ROSTERERR
//   ##ROSTERERR <理由…>            名簿が無い・読めない・形が違う → 判定できない（3）
//   ##REPO <teamN> <owner/repo> <participant|reference>
//   ##SRC <teamN> <activity|events> ok|ng [理由…]
//   ##PAGE <teamN> <activity|events> <番号>
// 名簿の人の名前は出さない（ログイン名だけ）。
'use strict';
const fs = require('node:fs');

// activity（GET /repos/{o}/{r}/activity）が拾う書き込みと重なる events の型（activity を読めたら events からは数えない）
const COVERED_BY_ACTIVITY = (ev) =>
  ev.type === 'PushEvent' ||
  ((ev.type === 'CreateEvent' || ev.type === 'DeleteEvent') && (ev.payload || {}).ref_type === 'branch');

function jst(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return new Date(d.getTime() + 9 * 3600e3).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '') + ' JST';
}
const lc = (s) => String(s || '').toLowerCase();
const shortRef = (r) => String(r || '').replace(/^refs\/heads\//, '').replace(/^refs\/tags\//, 'tag:');

function readStdin() {
  return fs.readFileSync(0, 'utf8').replace(/\r/g, '');
}

function parse(text) {
  const P = {}, allow = new Set(), roster = new Map(), rosterErr = [], repos = {}, src = {}, pages = [];
  let cur = null, buf = [];
  const flush = () => { if (cur) pages.push({ ...cur, body: buf.join('\n') }); cur = null; buf = []; };
  for (const line of text.split('\n')) {
    if (!line.startsWith('##')) { if (cur) buf.push(line); continue; }
    flush();
    const [tag, ...a] = line.split(' ');
    switch (tag) {
      case '##PARAM': P[a[0]] = a.slice(1).join(' '); break;
      case '##ALLOW': if (a[0]) allow.add(lc(a[0])); break;
      case '##ROSTER': {
        const login = lc(a[0]), team = a[1];
        if (roster.has(login) && roster.get(login) !== team) rosterErr.push(`名簿で同じログインが2つのチームにある: ${a[0]}`);
        roster.set(login, team);
        break;
      }
      case '##ROSTERERR': rosterErr.push(a.join(' ')); break;
      case '##REPO': repos[a[0]] = { team: a[0], repo: a[1], reference: a[2] === 'reference' }; break;
      case '##SRC': src[`${a[0]} ${a[1]}`] = { ok: a[2] === 'ok', why: a.slice(3).join(' ') }; break;
      case '##PAGE': cur = { team: a[0], source: a[1], n: a[2] }; break;
      default: break;
    }
  }
  flush();
  return { P, allow, roster, rosterErr, repos, src, pages };
}

function describeActivity(x) {
  const ref = shortRef(x.ref);
  const main = x.ref === 'refs/heads/main' && /^(push|force_push|pr_merge|merge_queue_merge)$/.test(x.activity_type);
  return { kind: x.activity_type || '不明', ref, main, at: x.timestamp, login: x.actor && x.actor.login, id: `act:${x.id}` };
}
function describeEvent(e) {
  const p = e.payload || {};
  let ref = '';
  if (e.type === 'CreateEvent' || e.type === 'DeleteEvent') ref = `${p.ref_type || ''}${p.ref ? ':' + p.ref : ''}`;
  else if (e.type === 'PushEvent') ref = shortRef(p.ref);
  else if (e.type === 'ReleaseEvent') ref = `release:${(p.release || {}).tag_name || ''}`;
  else if (p.action) ref = p.action;
  const main = e.type === 'PushEvent' && p.ref === 'refs/heads/main';
  return { kind: e.type || '不明', ref, main, at: e.created_at, login: e.actor && e.actor.login, id: `ev:${e.id}` };
}

function analyze(input, state) {
  const { P, allow, roster, rosterErr, repos, src, pages } = input;
  const from = P.from, to = P.to;
  const rosterOk = rosterErr.length === 0 && roster.size > 0;
  if (rosterErr.length === 0 && roster.size === 0) rosterErr.push('名簿が空（1行も無い）');
  const items = [];
  const problems = [];   // 読めない（実行6組）・名簿
  const notes = [];      // 補足情報のみ。実行対象の取得失敗はすべて problems へ。
  for (const e of rosterErr) problems.push(`名簿: ${e}`);
  const teamsInRoster = new Set(roster.values());

  for (const team of Object.keys(repos).sort()) {
    const r = repos[team];
    const act = src[`${team} activity`] || { ok: false, why: '読む処理が結果を残さなかった' };
    const evs = src[`${team} events`] || { ok: false, why: '読む処理が結果を残さなかった' };
    for (const [name, s] of [['activity', act], ['events', evs]]) {
      if (s.ok) continue;
      const msg = `${team}（${r.repo}）の ${name} を読めない: ${s.why || '理由不明'}`;
      problems.push(msg);
    }
    if (!r.reference && rosterOk && !teamsInRoster.has(team)) notes.push(`名簿に ${team} の人がいない（運営と bot のほかは全部 NG になる）`);
    const seen = new Set();
    for (const pg of pages.filter((p) => p.team === team)) {
      let arr;
      try { arr = JSON.parse(pg.body); } catch { problems.push(`${team} の ${pg.source} の ${pg.n} ページ目が JSON でない`); continue; }
      if (!Array.isArray(arr)) { problems.push(`${team} の ${pg.source} の ${pg.n} ページ目の形が想定と違う（配列でない）`); continue; }
      for (const x of arr) {
        let d;
        if (pg.source === 'activity') d = describeActivity(x);
        else {
          if (act.ok && COVERED_BY_ACTIVITY(x)) continue;   // activity で数える（二重にしない）
          d = describeEvent(x);
        }
        if (!d.at || d.at < from || d.at >= to) continue;
        if (seen.has(d.id)) continue;
        seen.add(d.id);
        const login = lc(d.login);
        let verdict, why;
        if (!login) { verdict = 'NG'; why = '押した人が分からない（actor が無い）'; }
        else if (allow.has(login)) { verdict = 'OK'; why = '運営・bot'; }
        else if (!rosterOk) { verdict = 'NG'; why = '名簿が無いので判定できない'; }
        else if (r.reference) { verdict = 'NG'; why = '運営基準の環境への書き込み'; }
        else if (roster.get(login) === team) { verdict = 'OK'; why = '自チーム'; }
        else if (roster.has(login)) { verdict = 'NG'; why = `他チーム（${roster.get(login)}）の人`; }
        else { verdict = 'NG'; why = '名簿に無い人'; }
        items.push({ team, repo: r.repo, source: pg.source, ...d, login: d.login || '', verdict, why,
          isNew: verdict === 'NG' && !(state.seen && state.seen[d.id]) });
      }
    }
  }
  items.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const ng = items.filter((i) => i.verdict === 'NG');
  const result = problems.length ? 'incomplete' : ng.length ? 'findings' : 'clean';
  return { from, to, now: P.now, org: P.org, result, problems, notes, items, ngCount: ng.length, newNg: ng.filter((i) => i.isNew).map((i) => i.id) };
}

function line(i) {
  const where = i.main ? 'main（自動デプロイ）' : i.ref || '-';
  return `${i.verdict === 'NG' ? 'NG' : i.verdict === 'OK' ? 'OK' : '--'}${i.isNew ? ' 新' : '   '} | ${i.team} | ${jst(i.at)} | ${i.login || '（不明）'} | ${i.kind} | ${where} | ${i.why}`;
}

function notifyText(R, state, now) {
  const out = [];
  const nowMs = new Date(now).getTime();
  const next = { seen: { ...(state.seen || {}) }, failSince: state.failSince || null, failNotifiedAt: state.failNotifiedAt || null };
  const fresh = R.items.filter((i) => i.isNew);
  for (const i of fresh) next.seen[i.id] = now;
  let failing = false;
  if (R.problems.length) {
    failing = true;
    if (!next.failSince) next.failSince = now;
    const last = next.failNotifiedAt ? new Date(next.failNotifiedAt).getTime() : 0;
    if (!last || nowMs - last >= 60 * 60e3) { next.failNotifiedAt = now; out.push('fail'); }
  } else { next.failSince = null; next.failNotifiedAt = null; }
  if (!fresh.length && !out.length) return { next, text: '' };
  // 題は短く（SNS は100文字未満。シェルで切ると日本語が壊れるのでここで決める）
  let subject;
  const mainNote = fresh.some((i) => i.main) ? '（main を含む）' : '';
  if (failing) subject = `【要確認】GitHub の見張りが確かめられない（名簿・API）${fresh.length ? `・書き込み ${fresh.length} 件${mainNote}` : ''}`;
  else subject = `【要確認】GitHub：他チーム・名簿に無い人の書き込み ${fresh.length} 件${mainNote}`;
  const body = [];
  if (fresh.length) {
    body.push('参加者リポジトリへの書き込みのうち、そのチームの名簿に無い人のもの（新しく見つけた分）:');
    for (const i of fresh.slice(0, 20)) body.push(`・${i.team} ${jst(i.at)} ${i.login || '（不明）'} ${i.kind} ${i.main ? 'main（自動デプロイ）' : i.ref || ''} … ${i.why}`);
    if (fresh.length > 20) body.push(`ほか ${fresh.length - 20} 件（運営の PC の ops/github-push-audit.sh で全部見る）`);
  }
  if (failing) {
    body.push(`確かめられないところがある（${next.failSince ? jst(next.failSince) + ' から' : ''}。直るまで1時間ごとに知らせる）:`);
    for (const p of R.problems.slice(0, 10)) body.push(`・${p}`);
  }
  body.push('対応：docs/final-check-1213.md「GitHub の書き込みの見張り」');
  return { next, text: `${subject}\n${body.join('\n')}\n` };
}

function main() {
  const [mode, outJson, statePath, nextStatePath, notifyPath] = process.argv.slice(2);
  if (mode !== 'run' || !outJson || !statePath || !nextStatePath || !notifyPath) {
    console.error('使い方: node ops/lib/github-push-audit.cjs run <結果> <状態> <次の状態> <知らせる文>');
    process.exit(2);
  }
  let state = {};
  try { state = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { state = {}; }
  const input = parse(readStdin());
  const R = analyze(input, state);
  fs.writeFileSync(outJson, JSON.stringify(R, null, 2) + '\n');
  const { next, text } = notifyText(R, state, R.now);
  fs.writeFileSync(nextStatePath, JSON.stringify(next, null, 2) + '\n');
  if (text) fs.writeFileSync(notifyPath, text); else { try { fs.unlinkSync(notifyPath); } catch { /* 無い */ } }

  console.log(`期間 ${jst(R.from)} 〜 ${jst(R.to)}・${R.org}`);
  console.log('判定 | チーム | 時刻 | 押した人 | 種類 | 場所 | 理由   （「新」＝運営の部屋へまだ知らせていない）');
  const shown = R.items.filter((i) => i.verdict !== 'OK');
  for (const i of shown) console.log(line(i));
  const okN = R.items.length - shown.length;
  console.log(`（自チーム・運営・bot の書き込み ${okN} 件は OK。表に出さない）`);
  for (const n of R.notes) console.log(`注意: ${n}`);
  for (const p of R.problems) console.log(`NG 確かめられない: ${p}`);
  if (R.result === 'incomplete') {
    console.log(`結果: 確かめられていない（見つかったもの ${R.ngCount} 件）＝ OK と言わない`);
    process.exit(3);
  }
  if (R.result === 'findings') { console.log(`結果: 他チーム・名簿に無い人の書き込み ${R.ngCount} 件（うち新 ${R.newNg.length} 件）`); process.exit(1); }
  console.log('結果: 見つからなかった（実行6組 を全部読めた・名簿あり）');
  process.exit(0);
}

main();
