import { roster as approvedRoster, resolveTeamRoster } from './team-roster.mjs';
// 大会の開始・終了の合図を、確かめてから Teams の「一般」チャネル（参加者全員）へ出す Lambda（docs/contest-signals.md。12/11 藤原さんの決定）。
//   開始（12/14 9:00・9:02・9:05・9:10・9:15）：team1〜5 すべてで、グループ tp-team<N> に許可セット tp-participant がチームのアカウントへ割り当て済み・
//                        グループの人が名簿（SSM の SecureString。リポジトリに置かない）どおり全員・許可セットの中身がそのアカウントに反映済み・
//                        許可セットに締め切りの拒否（DenyAllAfterContestEnd）と開始前の止め具（DenyAllBeforeContestStart）が決めた形・時刻である
//   終了（12/18 3:12〜3:35 の数回）：実行6組 すべてで、アプリのログインの凍結の記録（運営の S3 <環境>/freeze-logins/<始まり>.json）の人ごとの結果（users）で
//                        対象の全員が止まり・サインアウトが済み・失敗が無い・最後のサインアウトからログインのトークンの持ち時間（10分）＋ゆとりが過ぎた・
//                        許可セットの2つの拒否がまだあり反映済み
//   参加者のユーザー名（名簿の食い違い）はログ・運営の部屋に出さない（チームと人数だけ。名前は確かめだけ〔check〕の戻り値の detail だけ）
//   全部 OK → 一般へ合図・運営の部屋へ「出した」1行。1つでも NG → 一般には出さず、運営の部屋へ理由を列挙（間違った合図を出さないことが最優先）。
//   途中の回の NG は次の回にもう一度（運営の部屋へは開始の最初の回と、最後の回だけ）。
// 見張り（watchdog。9:20・0:40）：印が「出した（sent）」でなければ運営の部屋へ【要確認】・見張りの SNS へも警報。
// 二重に出さない：出す前に SSM のパラメータ（印）を「上書きしない」で作る（作れなければもう出した・出している最中）＝同時に2つ動いても1回だけ。
//   一般へ送りかけた後の「届いたか分からない」（5xx・時間切れ・通信の失敗）では印を消さない（4xx の明らかな拒否だけ消す）。
// 予行（mode=rehearsal）：一般の webhook を読みもしない。合図の文面は頭に【予行】を付けて運営の部屋へ。印は予行の名前（tag）ごとに別。
// 確かめだけ（mode=check）：どこにも送らない・印も作らない（12/13 の最終確認や、直した後に流す前の確かめ）。時刻の前は NG にせず参考に出す。
// webhook の URL は秘密：SSM の SecureString から読み、ログ・エラー・戻り値に出さない。カードの形は見張りの中継（teams-relay.mjs の toCard。12/11 本物で 202）をそのまま使う。
// 外部の依存なし（AWS は Lambda の Node.js に入っている AWS SDK v3。試験は偽物を渡す＝ops/test/contest-signals-test.mjs）。

import { toCard } from './teams-relay.mjs';
import permsetTimes from './permset-times.cjs'; // 許可セットの時刻つきの拒否の決まり（ops/lib/freeze.cjs と同じもの。zip に同梱）

const { policyTimes, scheduleTimes, PolicyTimeError, SID: FREEZE_SID, START_SID } = permsetTimes;

export const TEXT = {
  start: '【開始】TechCONTEST2026 を開始します。AWS アクセスポータルからチームのアカウントに入ってください。アプリの管理画面の入口は各チームのチャネルでお知らせします',
  end: '【終了】TechCONTEST2026 は終了しました。お疲れさまでした。これ以降、環境の操作はできません。結果の発表は後日お知らせします',
};
const LABEL = { start: '開始', end: '終了' };
const OPS_TITLE = 'TechCONTEST2026 の合図（運営）';
const ALERT_SUBJECT = 'TRAVEL-PULSE 合図 要確認';
const TOKEN_MARGIN_MIN = 2; // ログインのトークンの持ち時間に足すゆとり（時計のずれ）。終了は「最後に止めた時刻＋持ち時間＋これ」より前に出さない
const RUN_FRESH_MIN = 15; // アプリの様子：見張りの最新の記録がこれより古ければ「分からない」
const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const TEAM = /^team[1-6]$/;
const USER = /^[A-Za-z0-9._+@-]{1,128}$/;

// 見張りが止めるアプリのログイン（ops/watch/src/freeze.ts の participantUsers と同じ。試験が突き合わせる＝ずれたら CI が赤）
export const FREEZE_OPERATOR_USERS = ['veltoria', 'miora', 'pockestay', 'aokaji', 'harunagi', 'hodoke', 'kuzunoya', 'lindecross', 'shizuse', 'sotone'];
export function freezeUsers(env) {
  if (!TEAM.test(env)) return [];
  const m = /^team([1-5])$/.exec(env);
  return [...(m ? [`team0${m[1]}ID`] : []), ...FREEZE_OPERATOR_USERS];
}

// 運営が手で流し直すコマンド（ops/contest-signals.sh）
const again = (p) => (p.mode === 'rehearsal' ? `bash ops/contest-signals.sh rehearsal ${p.kind} --tag <名前> --freeze-at ${p.freezeAt} --yes` : `bash ops/contest-signals.sh send ${p.kind} --yes`);
const errCode = (e) => String((e && ((e.cause && e.cause.code) || e.name || e.code)) || 'Error').replace(/[^\w.-]/g, '').slice(0, 60) || 'Error';
const freezeKeyPart = (iso) => iso.replace(/[^0-9TZ+-]/g, ''); // ops/watch/src/freeze.ts の stateKey と同じ
const addMin = (iso, m) => new Date(Date.parse(iso) + m * 60000).toISOString().replace(/\.000Z$/, 'Z');
const MANUAL_STEPS = (kind) => `まず bash ops/contest-signals.sh status で送信印を見る → 印が無ければ bash ops/contest-signals.sh send ${kind} --yes → それでも NG なら一般へ手で書かずに藤原さんが判断（docs/contest-signals.md 3.）`;

// 許可セットのインラインポリシーに、締め切りの拒否（DenyAllAfterContestEnd）と開始前の止め具（DenyAllBeforeContestStart）が
// 決めた形・決めた時刻・決めた条件の向きであるか（違えば理由を返す。12/12 GPT ⑯）。形の決まりは permset-times.cjs の1か所（ops/lib/freeze.cjs と同じもの）。
//   startAt：本番は開始の時刻（止め具が「ちょうど1つ・この時刻」）。予行は null（予行の許可セットは止め具を外して作る＝無いこと）。
//   9:00 を過ぎると止め具はもう効かないが、終わるまで決めた時刻のまま入っていることを確かめる（消された・時刻を動かされたを見逃さない）
export function checkFreezePolicy(raw, { freezeAt, startAt, nightLocks = [] }) {
  let pol;
  try { pol = JSON.parse(raw); } catch { return 'インラインポリシーが JSON として読めない'; }
  let t;
  try { t = policyTimes(pol); } catch (e) { if (e instanceof PolicyTimeError) return e.message; throw e; }
  if (t.end !== freezeAt) return `${FREEZE_SID} の時刻が ${t.end}（決めた値は ${freezeAt}）`;
  if (startAt === null) { if (t.start !== null) return `${START_SID} が予行の許可セットに残っている（${t.start}。予行は外す）`; }
  else if (t.start === null) return `${START_SID} が無い（開始前の止め具。決めた値は ${startAt}）`;
  else if (t.start !== startAt) return `${START_SID} の時刻が ${t.start}（決めた値は ${startAt}）`;
  if (JSON.stringify(t.nightLocks) !== JSON.stringify(nightLocks)) return '許可セットの夜間拒否が決めた日程と一致しない';
  return null;
}

// アプリのログインの凍結の記録（ops/watch/src/freeze.ts の FreezeState）が「対象の全員が止まり・サインアウトが済み、トークンの持ち時間が過ぎた」を示すか。理由の一覧（空＝OK）
//   人ごとの記録 users.<名前>.{ disabledAt, signedOutAt, lastError } を読む（12/12 GPT ⑯。前の actions〔見張りが止めた人だけ〕は読まない）：
//     disabledAt＝見張りが止めた直後、または人が手で前もって止めていたのを見張りが確かめた時刻（foundDisabled）。signedOutAt＝サインアウトが済んだ直後。
//   全員が disabledAt・signedOutAt ともに締め切りから後・signedOutAt が disabledAt 以後（止めた後にサインアウト）・lastError が無い、でなければ NG。
//   待ち：サインアウトの前に出たトークンはサインアウトの後も持ち時間まで使えうる＝最後のサインアウト＋持ち時間＋ゆとり を過ぎるまで出さない。
//   名前は見張りが止める固定の一覧（参加者の個人のユーザー名ではない）なので理由に出してよい。ユーザーが無い（プールに無い）は記録に載らない＝NG（人が判断）
export function checkFreezeRecord(raw, { users, from, now, tokenMin }) {
  if (raw === null || raw === undefined) return ['凍結の記録が無い（見張りがまだ止めていない・見張りが動いていない）'];
  let v;
  try { v = JSON.parse(raw); } catch { return ['凍結の記録が JSON として読めない']; }
  if (!v || typeof v !== 'object' || !Array.isArray(v.actions)) return ['凍結の記録の形が違う'];
  if (!v.users || typeof v.users !== 'object' || Array.isArray(v.users)) return ['凍結の記録に人ごとの結果（users）が無い（見張りが古い。docs/contest-signals.md）'];
  const why = [];
  if (users.length === 0) why.push('止める対象の一覧が空');
  const fromMs = Date.parse(from);
  const ts = (x) => (typeof x === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(x) ? Date.parse(x) : NaN);
  const notDisabled = [], notSignedOut = [], failed = [];
  let latest = -Infinity;
  for (const u of users) {
    const r = Object.prototype.hasOwnProperty.call(v.users, u) && v.users[u] && typeof v.users[u] === 'object' ? v.users[u] : {};
    const d = ts(r.disabledAt), o = ts(r.signedOutAt);
    if (r.lastError) failed.push(`${u}（${String(r.lastError).split(':')[0].slice(0, 20)}）`);
    if (!(d >= fromMs)) notDisabled.push(u);
    if (!(o >= fromMs) || !(o >= d)) notSignedOut.push(u);
    else latest = Math.max(latest, o);
  }
  if (notDisabled.length) why.push(`止まった記録が無い ${notDisabled.length}人（${notDisabled.join('・').slice(0, 200)}）`);
  if (notSignedOut.length) why.push(`止めた後のサインアウトが済んだ記録が無い ${notSignedOut.length}人（${notSignedOut.join('・').slice(0, 200)}）`);
  if (failed.length) why.push(`凍結で失敗が残っている ${failed.length}人（${failed.join('・').slice(0, 200)}）`);
  if (Number.isFinite(latest)) {
    const okAt = latest + (tokenMin + TOKEN_MARGIN_MIN) * 60000;
    if (now.getTime() < okAt) why.push(`ログインのトークンの持ち時間がまだ切れていない（最後のサインアウト ${new Date(latest).toISOString()}＋${tokenMin}分＋${TOKEN_MARGIN_MIN}分＝${new Date(okAt).toISOString()} から）`);
  }
  return why;
}

// 名簿：「ユーザー名 teamN」を1行ずつ（# から後は注釈。ops/audit-cross-access.sh の --members と同じ形）。リポジトリに置かず SSM の SecureString に置く
export function parseRoster(text) {
  const out = {};
  const seen = new Set();
  String(text).replace(/\r/g, '').split('\n').forEach((line, i) => {
    const s = line.replace(/#.*/, '').trim();
    if (!s) return;
    const f = s.split(/\s+/);
    if (f.length !== 2 || !USER.test(f[0]) || !TEAM.test(f[1])) throw new Error(`名簿の ${i + 1} 行目の形が違う（「ユーザー名 teamN」）`);
    const key = f[0].toLowerCase();
    if (seen.has(key)) throw new Error(`名簿の ${i + 1} 行目：同じユーザー名が2回`);
    seen.add(key);
    (out[f[1]] ||= []).push(f[0]);
  });
  return out;
}

export function loadConfig(e = process.env) {
  const need = (k) => { if (!e[k]) throw new Error(`設定 ${k} が無い`); return e[k]; };
  const accounts = JSON.parse(need('TEAM_ACCOUNTS'));
  const scheduleDoc = JSON.parse(need('CONTEST_SCHEDULE'));
  const schedule = scheduleTimes(scheduleDoc);
  const roster = resolveTeamRoster(scheduleDoc.teamRoster);
  const cfg = {
    generalParam: need('GENERAL_PARAM'),
    opsParam: need('OPS_PARAM'),
    rosterParam: need('ROSTER_PARAM'),
    markerPrefix: need('MARKER_PREFIX').replace(/\/+$/, ''),
    bucket: need('BUCKET'),
    opsAccount: need('OPS_ACCOUNT'),
    alertTopic: need('ALERT_TOPIC_ARN'),
    accounts,
    executionTeams: roster.executionTeams,
    contestTeams: need('CONTEST_TEAMS').split(',').map((s) => s.trim()).filter(Boolean),
    permissionSet: need('PERMISSION_SET'),
    rehearsalPermissionSet: need('REHEARSAL_PERMISSION_SET'),
    freezeAt: need('FREEZE_AT'),
    startAt: need('START_AT'),
    contestEnd: schedule.contestEnd,
    nightLocks: schedule.nightLocks,
    teamSize: Number(need('TEAM_SIZE')),
    tokenMin: Number(need('APP_TOKEN_MIN')),
  };
  if (cfg.freezeAt !== schedule.end || cfg.startAt !== schedule.start) throw new Error('FREEZE_AT・START_AT が正式日程と一致しない');
  if (JSON.stringify(cfg.contestTeams) !== JSON.stringify(roster.rankingTeams)
    || JSON.stringify(roster) !== JSON.stringify(approvedRoster)) throw new Error('CONTEST_TEAMS の形が違う');
  if (new Set(roster.executionTeams.map(t => accounts[t])).size !== roster.executionTeams.length ||
      roster.executionTeams.some(t => !/^\d{12}$/.test(accounts[t]) || accounts[t] === cfg.opsAccount))
    throw new Error('実行対象アカウントの欠落・重複・運営アカウントの混入');
  if (new Set([cfg.generalParam, cfg.opsParam, cfg.rosterParam]).size !== 3) throw new Error('一般・運営の部屋・名簿のパラメータが同じ');
  if (!Number.isInteger(cfg.teamSize) || cfg.teamSize < 1 || cfg.teamSize > 10) throw new Error('TEAM_SIZE は 1〜10');
  if (!Number.isInteger(cfg.tokenMin) || cfg.tokenMin < 1 || cfg.tokenMin > 120) throw new Error('APP_TOKEN_MIN は 1〜120（分）');
  if (!/^arn:aws:sns:ap-northeast-1:\d{12}:[\w-]+$/.test(cfg.alertTopic)) throw new Error('ALERT_TOPIC_ARN の形が違う');
  return cfg;
}

// 呼び出しの中身を読む。prod は時刻・対象・許可セットを上書きできない（予行の値で本番の合図を出さない）
//   final＝NG を運営の部屋へ出す回（予定の最後の回・手で流したとき）。first＝開始の最初の回（NG を1回だけ早めに知らせる）。watchdog＝送信印の見張り
export function parseEvent(ev, cfg) {
  const kind = ev && ev.kind;
  if (kind !== 'start' && kind !== 'end') throw new Error('kind は start か end');
  const mode = (ev && ev.mode) || 'prod';
  if (!['prod', 'rehearsal', 'check'].includes(mode)) throw new Error('mode は prod・rehearsal・check');
  const watchdog = ev.watchdog === true;
  if (watchdog && mode === 'check') throw new Error('watchdog は prod か rehearsal');
  const final = Boolean(ev.final) || ev.source === 'manual';
  const first = Boolean(ev.first);
  const endAfter = (freezeAt) => addMin(freezeAt, cfg.tokenMin + TOKEN_MARGIN_MIN); // トークンの持ち時間が切れる前は終了を出さない
  if (mode !== 'rehearsal') {
    for (const k of ['teams', 'freezeAt', 'loginsFrom', 'tag']) if (ev[k] !== undefined) throw new Error(`${k} は予行（mode=rehearsal）だけ`);
    return { kind, mode, final, first, watchdog, teams: cfg.contestTeams, permissionSet: cfg.permissionSet, freezeAt: cfg.freezeAt, policyStartAt: cfg.startAt, nightLocks: cfg.nightLocks, loginsFrom: cfg.freezeAt, notBefore: kind === 'start' ? cfg.startAt : cfg.contestEnd, marker: `${cfg.markerPrefix}/prod/${kind}` };
  }
  const tag = String(ev.tag || '');
  if (!/^[a-z0-9-]{1,32}$/.test(tag)) throw new Error('予行は tag（英小文字・数字・-）が要る');
  const teams = ev.teams === undefined ? approvedRoster.referenceTeams : ev.teams;
  if (!Array.isArray(teams) || teams.length === 0 || teams.some((t) => !TEAM.test(t) || !cfg.accounts[t])) throw new Error('teams の形が違う');
  const freezeAt = String(ev.freezeAt || '');
  if (!ISO_Z.test(freezeAt) || Number.isNaN(Date.parse(freezeAt))) throw new Error('予行は freezeAt（予行の許可セットの止まる時刻。UTC …Z）が要る');
  const loginsFrom = ev.loginsFrom === undefined ? freezeAt : String(ev.loginsFrom);
  if (!ISO_Z.test(loginsFrom)) throw new Error('loginsFrom は UTC（…Z）');
  if (freezeAt === cfg.freezeAt) throw new Error('予行の freezeAt が本番と同じ（予行の許可セットの時刻を使う）');
  return { kind, mode, final, first, watchdog, teams, permissionSet: cfg.rehearsalPermissionSet, freezeAt, policyStartAt: null, loginsFrom, notBefore: kind === 'end' ? endAfter(freezeAt) : null, marker: `${cfg.markerPrefix}/rehearsal/${tag}/${kind}` };
}

// 確かめる。NG の理由（チーム名から始まる短い文。参加者のユーザー名を入れない）と、参考（アプリの様子など。合図は止めない）と、
// 人ごとの詳しい理由 detail（参加者のユーザー名が入る。ログ・Teams には出さず、確かめだけ〔check〕の戻り値だけに入れる）を返す
export async function runChecks(p, cfg, aws, now) {
  const ng = [];
  const info = [];
  const detail = [];
  const t = now.getTime();
  // 時刻の前：送る呼び出しは NG（手で前の晩に流しても出さない）。確かめだけ（check）は参考に出して、ほかの確かめの結果を返す
  if (p.notBefore && t < Date.parse(p.notBefore)) (p.mode === 'check' ? info : ng).push(`まだ時刻の前（${p.notBefore} から出せる）`);
  if (p.kind === 'start' && t >= Date.parse(p.freezeAt)) ng.push(`締め切り（${p.freezeAt}）を過ぎている`);

  // 名簿（開始だけ）。本番・確かめは名簿が必須（無い・読めない＝NG）。予行は名簿に無いチームは人数だけ見る
  let roster = null;
  if (p.kind === 'start') {
    try {
      const raw = await aws.getRoster();
      if (raw === null || raw === undefined) { if (p.mode !== 'rehearsal') ng.push(`名簿（SSM ${cfg.rosterParam}）が無い（bash ops/contest-signals.sh roster set <名簿>）`); }
      else roster = parseRoster(raw);
    } catch (e) { ng.push(String(e && e.message).startsWith('名簿の') ? e.message : `名簿を読めない（${errCode(e)}）`); }
    if (roster && p.mode !== 'rehearsal') {
      if (Object.keys(roster).some(t => !p.teams.includes(t))) ng.push('名簿に参加対象外の環境がある');
      for (const team of p.teams) {
        const n = (roster[team] || []).length;
        if (n !== cfg.teamSize) ng.push(`${team} の名簿が ${n}人（決めた人数は ${cfg.teamSize}人）`);
      }
    }
  }

  // 許可セット（全チーム共通）
  let inst = null;
  let ps = null;
  let provisioned = null;
  let stale = null;
  try {
    inst = await aws.ssoInstance();
    ps = await aws.findPermissionSet(inst.instanceArn, p.permissionSet);
    if (!ps) ng.push(`許可セット ${p.permissionSet} が無い`);
  } catch (e) { ng.push(`Identity Center を読めない（${errCode(e)}）`); }
  if (ps) {
    try {
      const why = checkFreezePolicy(await aws.inlinePolicy(inst.instanceArn, ps), { freezeAt: p.freezeAt, startAt: p.policyStartAt, nightLocks: p.nightLocks });
      if (why) ng.push(`許可セット ${p.permissionSet}: ${why}`);
    } catch (e) { ng.push(`許可セットの中身を読めない（${errCode(e)}）`); }
    try {
      provisioned = await aws.provisionedAccounts(inst.instanceArn, ps);
      stale = await aws.staleAccounts(inst.instanceArn, ps);
    } catch (e) { ng.push(`許可セットの反映の状態を読めない（${errCode(e)}）`); }
  }

  // 本番の参加者用名簿・割り当ては参加5組だけ。アプリの状態と凍結証跡は全実行組を照合する。
  const execution = p.mode === 'rehearsal' ? p.teams : cfg.executionTeams;
  for (const team of execution) {
    const requiresParticipant = p.teams.includes(team);
    const acct = cfg.accounts[team];
    if (!/^\d{12}$/.test(String(acct)) || acct === cfg.opsAccount) { ng.push(`${team} のアカウントの形が違う`); continue; }
    if (requiresParticipant && provisioned && stale) {
      if (!provisioned.includes(acct)) ng.push(`${team} のアカウントに許可セットが入っていない`);
      else if (stale.includes(acct)) ng.push(`${team} のアカウントの許可セットが最新でない（反映待ち）`);
    }
    if (requiresParticipant && p.kind === 'start' && inst && ps) {
      try {
        const gid = await aws.groupId(inst.identityStoreId, `tp-${team}`);
        if (!gid) { ng.push(`${team} のグループ tp-${team} が無い`); continue; }
        const groups = await aws.assignedGroups(inst.instanceArn, acct, ps);
        if (!groups.includes(gid)) ng.push(`${team} の割り当てが無い（tp-${team} → ${team} のアカウント）`);
        const members = await aws.groupMembers(inst.identityStoreId, gid); // [{ userName, status }]
        if (members.length === 0) ng.push(`${team} のグループ tp-${team} に人がいない`);
        const have = new Set(members.map((m) => String(m.userName || '').toLowerCase()));
        const expect = roster ? roster[team] : undefined;
        if (expect) {
          const want = new Set(expect.map((u) => u.toLowerCase()));
          const missing = expect.filter((u) => !have.has(u.toLowerCase()));
          const extra = members.map((m) => String(m.userName || '?')).filter((u) => !want.has(u.toLowerCase()));
          // 参加者のユーザー名はログ・運営の部屋に出さない（チームと人数だけ）。名前は確かめだけ（check）の戻り値の detail へ（運営が手で流す CLI だけが見る）
          if (missing.length) { ng.push(`${team} のグループ tp-${team} に名簿の人がいない ${missing.length}人`); detail.push(`${team} 名簿の人がいない: ${missing.join('・')}`); }
          if (extra.length) { ng.push(`${team} のグループ tp-${team} に名簿に無い人がいる ${extra.length}人`); detail.push(`${team} 名簿に無い人: ${extra.join('・')}`); }
        } else if (p.mode === 'rehearsal') info.push(`${team}: 名簿に無いので人数（${members.length}人）だけ見た（予行）`);
        const off = members.filter((m) => m.status && m.status !== 'ENABLED').map((m) => String(m.userName || '?'));
        if (off.length) { ng.push(`${team} のグループ tp-${team} に無効のユーザー ${off.length}人`); detail.push(`${team} 無効のユーザー: ${off.join('・')}`); }
      } catch (e) { ng.push(`${team} の割り当て・グループを読めない（${errCode(e)}）`); }
    }
    if (p.kind === 'end') {
      try {
        const why = checkFreezeRecord(await aws.getObject(`${team}/freeze-logins/${freezeKeyPart(p.loginsFrom)}.json`), { users: freezeUsers(team), from: p.loginsFrom, now, tokenMin: cfg.tokenMin });
        for (const w of why) ng.push(`${team} のアプリのログイン: ${w}`);
      } catch (e) { ng.push(`${team} の凍結の記録を読めない（${errCode(e)}）`); }
    }
    if (p.kind === 'start') {
      // 参考：アプリの様子（見張りの最新の記録）。ALB は IP の制限で Lambda から届かないので、見張りが測った結果を読むだけ。合図は止めない
      try {
        const r = await aws.latestRun(team, now);
        if (!r) info.push(`${team}: 見張りの記録が今日は無い（アプリの様子は分からない）`);
        else {
          const v = JSON.parse(r);
          const age = Math.round((t - Date.parse(v.at)) / 60000);
          const conds = Array.isArray(v.conditions) ? v.conditions.map((c) => c && c.label).filter(Boolean) : [];
          if (!(age <= RUN_FRESH_MIN)) info.push(`${team}: 見張りの最新の記録が ${Number.isFinite(age) ? age + '分前' : '時刻不明'}（アプリの様子は分からない）`);
          else info.push(`${team}: 見張り ${age}分前 ${conds.length ? '症状 ' + conds.join('・').slice(0, 200) : '症状なし'}`);
        }
      } catch (e) { info.push(`${team}: 見張りの記録を読めない（${errCode(e)}）`); }
    }
  }
  return { ng, info, detail };
}

// getParameter(name) → 値。fetchFn は fetch と同じ形。aws は runChecks と印の操作（下の real を参照）。now() は Date
export function createHandler({ cfg, aws, getParameter, fetchFn, log = console.log, now = () => new Date(), timeoutMs = 10000 }) {
  async function url(name) {
    let v;
    try { v = await getParameter(name); } catch (e) {
      const code = errCode(e);
      log(`ERROR webhook を読めない（${name}）: ${code}`);
      throw new Error(`webhook を読めない: ${code}`);
    }
    if (typeof v !== 'string' || !/^https:\/\/\S+$/.test(v.trim())) { log(`ERROR webhook が https の URL でない（${name}）`); throw new Error('webhook not configured'); }
    return v.trim();
  }
  // 送る。{ ok } / { ok:false, sure:true（送る前の失敗・4xx の明らかな拒否＝届いていない）} /
  //       { ok:false, sure:false（5xx・時間切れ・通信の失敗・想定外の応答＝届いたか分からない。二重を避ける側に倒す）}
  async function post(name, card, label) {
    let target;
    try { target = await url(name); } catch (e) { return { ok: false, sure: true, why: e.message }; }
    let res;
    try {
      res = await fetchFn(target, { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, body: Buffer.from(JSON.stringify(card), 'utf8'), signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      const code = errCode(e);
      log(`ERROR ${label}への送信に失敗（通信）: ${code}`);
      return { ok: false, sure: false, why: `通信の失敗 ${code}` };
    }
    const st = res && Number.isInteger(res.status) ? res.status : 'none';
    if (st !== 'none' && st >= 200 && st < 300) { log(`${label}へ送った: status ${st}`); return { ok: true, status: st }; }
    log(`ERROR ${label}への送信に失敗: status ${st}`);
    return { ok: false, sure: st !== 'none' && st >= 400 && st < 500, why: `status ${st}` };
  }
  // 一般向けの合図のカード（toCard の封筒のまま、本文は合図の文だけ＝題を足さない。参加者に運営の名前を見せない）
  function signalCard(text) {
    const card = toCard(text, '');
    card.attachments[0].content.body = [{ type: 'TextBlock', text, wrap: true, weight: 'Bolder' }];
    return card;
  }
  const opsCard = (lines) => toCard(OPS_TITLE, lines.join('\n'));
  const readState = (m) => { try { return JSON.parse(m).state || 'unknown'; } catch { return 'unknown'; } };

  // 送信印の見張り（予定の時刻を過ぎて印が sent でなければ、運営の部屋と SNS の両方へ【要確認】）
  async function watchdog(p, head) {
    const m = await aws.getMarker(p.marker);
    const st = m === null ? null : readState(m);
    const out = { kind: p.kind, mode: p.mode, watchdog: true };
    if (st === 'sent') { log(`見張り ${p.mode} ${p.kind}: 送信印は sent`); return { ...out, result: 'watch-ok' }; }
    const text = `【要確認】${head}の送信印が${st === null ? '無い（まだ出していない）' : ` ${st}（出し終わっていない）`}。予定の時刻を過ぎた。${MANUAL_STEPS(p.kind)}`;
    log(`見張り ${p.mode} ${p.kind}: 送信印 ${st ?? 'なし'}`);
    const errs = [];
    try { await aws.publishAlert(ALERT_SUBJECT, text); } catch (e) { errs.push(`SNS ${errCode(e)}`); log(`ERROR 見張りの SNS へ送れない: ${errCode(e)}`); }
    try { await reportOps([text]); } catch (e) { errs.push(e.message); }
    if (errs.length) throw new Error(`見張りの警報を送れない: ${errs.join(' / ')}`);
    return { ...out, result: 'watch-missing', state: st };
  }

  async function run(event) {
    const p = parseEvent(event || {}, cfg);
    const at = now();
    const head = `${p.mode === 'rehearsal' ? '【予行】' : ''}${LABEL[p.kind]}の合図`;
    if (p.watchdog) return watchdog(p, head);
    const tag = `${p.mode} ${p.kind}${p.final ? '' : '（途中の回）'}`;
    const executionTeams = p.mode === 'rehearsal' ? p.teams : cfg.executionTeams;
    const out = { kind: p.kind, mode: p.mode, teams: p.teams, executionTeams };
    const opsLines = [];

    // 出した・出している最中の印があれば何もしない（二重に出さない）
    if (p.mode !== 'check') {
      const m = await aws.getMarker(p.marker);
      if (m !== null) {
        const st = readState(m); // 形が違っても「ある」として扱う
        log(`${tag}: 印がある（${st}）ので出さない`);
        if (st !== 'sent' && p.final) opsLines.push(`${head}：前の送信が途中・届いたか分からないまま（印 ${p.marker} が ${st}）。一般チャネルに出ているかを見て、出ていなければ docs/contest-signals.md「届いたか分からない」`);
        if (opsLines.length) await reportOps(opsLines);
        return { ...out, result: st === 'sent' ? 'already-sent' : 'in-doubt' };
      }
    }

    const { ng, info, detail } = await runChecks(p, cfg, aws, at);
    if (ng.length > 0) {
      log(`${tag}: NG ${ng.length}件: ${ng.join(' / ')}`);
      // detail（参加者のユーザー名）は確かめだけの戻り値だけ（運営が手で流す bash ops/contest-signals.sh check が出す）。ログ・運営の部屋には出さない
      if (p.mode === 'check') return { ...out, result: 'ng', ng, info, ...(detail.length ? { detail } : {}) };
      const lines = [...ng.map((s) => `・${s}`), ...(info.length ? ['参考：', ...info.map((s) => `・${s}`)] : [])];
      if (!p.final) {
        // 途中の回は次の回にもう一度。運営の部屋へは開始の最初の回だけ（最後の回はいつも）＝うるさくしない
        if (p.first) await reportOps([`${head}はまだ出していない（${p.mode === 'rehearsal' ? '予行。' : ''}一般には出していない。この後の回で自動で確かめ直す）：`, ...lines]);
        return { ...out, result: 'ng-retry', ng };
      }
      await reportOps([`${head}を止めた（${p.mode === 'rehearsal' ? '予行。' : ''}一般には出していない）：`, ...lines, ...(detail.length ? [`名簿と違う人の名前は bash ops/contest-signals.sh check ${p.kind} で見る（ここには出さない）`] : []), `直したら ${again(p)}（docs/contest-signals.md）`]);
      return { ...out, result: 'ng', ng, info };
    }
    if (p.mode === 'check') { log(`${tag}: OK（確かめだけ。送らない）`); return { ...out, result: 'ok', ng, info }; }

    // 印を「上書きしない」で作る。作れなければ誰かが先に出している
    const claimed = await aws.claimMarker(p.marker, JSON.stringify({ state: 'sending', at: at.toISOString() }));
    if (!claimed) { log(`${tag}: 印を先に作られた（ほかの呼び出しが出している）`); return { ...out, result: 'already-sent' }; }

    // 予行は一般の webhook を読みもしない（送り先の名前を、ここで mode だけから決める）
    const dest = p.mode === 'prod' ? cfg.generalParam : cfg.opsParam;
    const text = p.mode === 'prod' ? TEXT[p.kind] : `【予行・一般には出していない】${TEXT[p.kind]}`;
    const r = await post(dest, signalCard(text), p.mode === 'prod' ? '一般' : '運営の部屋（予行の合図）');
    const ts = at.toISOString();
    if (r.ok) {
      // 印に結果を書く（運営の部屋への「出した」が届かなくても、ops/contest-signals.sh status で一般に出たと分かる）
      const rec = { state: 'sent', at: ts, general: `status ${r.status}` };
      await aws.setMarker(p.marker, JSON.stringify({ ...rec, opsReport: 'pending' }));
      try {
        await reportOps([`${head}を出した（${p.mode === 'prod' ? '一般チャネル' : '予行：運営の部屋へ'}・${ts}）。確かめた：${(p.kind === 'start' ? p.teams : executionTeams).join('・')}${p.kind === 'start' ? 'の割り当て・名簿どおりの人・反映・締め切りの拒否' : 'のアプリのログインの全員の凍結・トークンの持ち時間・締め切りの拒否'}`, ...(info.length ? ['参考：', ...info.map((s) => `・${s}`)] : [])]);
      } catch (e) {
        try { await aws.setMarker(p.marker, JSON.stringify({ ...rec, opsReport: 'failed' })); } catch { /* 印は sent のまま */ }
        throw e;
      }
      await aws.setMarker(p.marker, JSON.stringify({ ...rec, opsReport: 'ok' }));
      return { ...out, result: 'sent', info };
    }
    if (r.sure) {
      await aws.deleteMarker(p.marker); // 届いていない（送る前の失敗・4xx の拒否）＝もう一度出せるように印を消す
      await reportOps([`${head}を出せなかった（${r.why}。確かめは OK・届いていない）。もう一度 ${again(p)}（docs/contest-signals.md）`]);
      return { ...out, result: 'failed', why: r.why };
    }
    // 5xx・時間切れ・通信の失敗：届いたか分からない。印を残す（自動では出し直さない＝二重の合図より人の確認）
    await aws.setMarker(p.marker, JSON.stringify({ state: 'in-doubt', at: ts, general: r.why }));
    await reportOps([`${head}は届いたか分からない（${r.why}）。一般チャネルを見て、出ていなければ docs/contest-signals.md「届いたか分からない」`]);
    return { ...out, result: 'in-doubt', why: r.why };
  }

  // 運営の部屋へ。送れなければ例外（Lambda の失敗の数＝監視が鳴る）
  async function reportOps(lines) {
    const r2 = await post(cfg.opsParam, opsCard(lines), '運営の部屋');
    if (!r2.ok) throw new Error(`運営の部屋へ送れない: ${r2.why}`);
  }

  return async function handler(event) {
    try {
      return await run(event);
    } catch (e) {
      // 思わぬ失敗（呼び出しの形の誤り・印を読めない など）。運営の部屋へ種類だけ知らせて、失敗として終わる
      const code = errCode(e);
      log(`ERROR 合図の道具が失敗: ${code}: ${String(e && e.message).slice(0, 200)}`);
      if (!/^(運営の部屋へ送れない|見張りの警報を送れない)/.test(String(e && e.message))) {
        try { await reportOps([`合図の道具が失敗した（${code}: ${String(e && e.message).slice(0, 120)}）。一般の合図の状態は bash ops/contest-signals.sh status で見る（docs/contest-signals.md）`]); } catch (e2) { log(`ERROR 運営の部屋へも送れない: ${errCode(e2)}`); }
      }
      throw e;
    }
  };
}

// ---- 本物の AWS（Lambda の Node.js に入っている AWS SDK v3）。一覧は全ページを読む ----
async function pages(fn) {
  const all = [];
  let token;
  do { const r = await fn(token); all.push(...(r.items || [])); token = r.next; } while (token);
  return all;
}

async function realAws(cfg) {
  const sa = await import('@aws-sdk/client-sso-admin');
  const ids = await import('@aws-sdk/client-identitystore');
  const org = await import('@aws-sdk/client-organizations');
  const s3m = await import('@aws-sdk/client-s3');
  const ssm = await import('@aws-sdk/client-ssm');
  const snsm = await import('@aws-sdk/client-sns');
  const region = 'ap-northeast-1';
  const sso = new sa.SSOAdminClient({ region });
  const store = new ids.IdentitystoreClient({ region });
  const orgs = new org.OrganizationsClient({ region: 'us-east-1' });
  const s3 = new s3m.S3Client({ region });
  const pm = new ssm.SSMClient({ region });
  const sns = new snsm.SNSClient({ region });
  const notFound = (e) => ['ResourceNotFoundException', 'NoSuchKey', 'NotFound', 'ParameterNotFound'].includes(e && e.name);
  return {
    // 組織の置き場（管理アカウントが持つもの）を選ぶ（ops/sso.sh の sso_instance と同じ。アカウントだけの置き場は使わない）
    async ssoInstance() {
      const mgmt = (await orgs.send(new org.DescribeOrganizationCommand({}))).Organization.MasterAccountId;
      const list = await pages(async (NextToken) => { const r = await sso.send(new sa.ListInstancesCommand({ NextToken })); return { items: r.Instances, next: r.NextToken }; });
      const mine = list.filter((i) => i.OwnerAccountId === mgmt);
      if (mine.length !== 1) { const e = new Error('org instance'); e.name = `OrgInstanceCount${mine.length}`; throw e; }
      return { instanceArn: mine[0].InstanceArn, identityStoreId: mine[0].IdentityStoreId };
    },
    async findPermissionSet(InstanceArn, name) {
      const arns = await pages(async (NextToken) => { const r = await sso.send(new sa.ListPermissionSetsCommand({ InstanceArn, NextToken })); return { items: r.PermissionSets, next: r.NextToken }; });
      for (const a of arns) {
        const d = await sso.send(new sa.DescribePermissionSetCommand({ InstanceArn, PermissionSetArn: a }));
        if (d.PermissionSet && d.PermissionSet.Name === name) return a;
      }
      return null;
    },
    async inlinePolicy(InstanceArn, PermissionSetArn) {
      return (await sso.send(new sa.GetInlinePolicyForPermissionSetCommand({ InstanceArn, PermissionSetArn }))).InlinePolicy || '';
    },
    provisionedAccounts: (InstanceArn, PermissionSetArn) => pages(async (NextToken) => { const r = await sso.send(new sa.ListAccountsForProvisionedPermissionSetCommand({ InstanceArn, PermissionSetArn, NextToken })); return { items: r.AccountIds, next: r.NextToken }; }),
    staleAccounts: (InstanceArn, PermissionSetArn) => pages(async (NextToken) => { const r = await sso.send(new sa.ListAccountsForProvisionedPermissionSetCommand({ InstanceArn, PermissionSetArn, ProvisioningStatus: 'LATEST_PERMISSION_SET_NOT_PROVISIONED', NextToken })); return { items: r.AccountIds, next: r.NextToken }; }),
    async groupId(IdentityStoreId, name) {
      try { return (await store.send(new ids.GetGroupIdCommand({ IdentityStoreId, AlternateIdentifier: { UniqueAttribute: { AttributePath: 'displayName', AttributeValue: name } } }))).GroupId || null; } catch (e) { if (notFound(e)) return null; throw e; }
    },
    // グループの人（全ページ）。ユーザー名と状態（SDK が状態を返さなければ undefined＝見ない）
    async groupMembers(IdentityStoreId, GroupId) {
      const uids = await pages(async (NextToken) => { const r = await store.send(new ids.ListGroupMembershipsCommand({ IdentityStoreId, GroupId, NextToken })); return { items: (r.GroupMemberships || []).map((m) => m.MemberId && m.MemberId.UserId).filter(Boolean), next: r.NextToken }; });
      const out = [];
      for (const UserId of uids) {
        const u = await store.send(new ids.DescribeUserCommand({ IdentityStoreId, UserId }));
        out.push({ userName: u.UserName, status: u.UserStatus });
      }
      return out;
    },
    async getRoster() {
      try { return (await pm.send(new ssm.GetParameterCommand({ Name: cfg.rosterParam, WithDecryption: true }))).Parameter.Value; } catch (e) { if (notFound(e)) return null; throw e; }
    },
    async assignedGroups(InstanceArn, AccountId, PermissionSetArn) {
      const list = await pages(async (NextToken) => { const r = await sso.send(new sa.ListAccountAssignmentsCommand({ InstanceArn, AccountId, PermissionSetArn, NextToken })); return { items: r.AccountAssignments, next: r.NextToken }; });
      return list.filter((a) => a.PrincipalType === 'GROUP').map((a) => a.PrincipalId);
    },
    async getObject(Key) {
      try { return await (await s3.send(new s3m.GetObjectCommand({ Bucket: cfg.bucket, Key }))).Body.transformToString(); } catch (e) { if (notFound(e)) return null; throw e; }
    },
    // 見張りの記録 <環境>/runs/<日本時間の日付>/<時分秒>.json の一番新しいもの（ops/watch/src/run.ts）
    async latestRun(env, now) {
      const date = new Date(now.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
      const keys = await pages(async (ContinuationToken) => { const r = await s3.send(new s3m.ListObjectsV2Command({ Bucket: cfg.bucket, Prefix: `${env}/runs/${date}/`, ContinuationToken })); return { items: (r.Contents || []).map((o) => o.Key), next: r.NextContinuationToken }; });
      const k = keys.filter((x) => /\/\d{6}\.json$/.test(x)).sort().at(-1);
      return k ? this.getObject(k) : null;
    },
    async getMarker(Name) {
      try { return (await pm.send(new ssm.GetParameterCommand({ Name }))).Parameter.Value; } catch (e) { if (notFound(e)) return null; throw e; }
    },
    // 上書きしない（Overwrite: false）＝もうあれば ParameterAlreadyExists。同時に2つ来ても片方だけが作れる
    async claimMarker(Name, Value) {
      try { await pm.send(new ssm.PutParameterCommand({ Name, Value, Type: 'String', Overwrite: false })); return true; } catch (e) { if (e && e.name === 'ParameterAlreadyExists') return false; throw e; }
    },
    async setMarker(Name, Value) { await pm.send(new ssm.PutParameterCommand({ Name, Value, Type: 'String', Overwrite: true })); },
    async deleteMarker(Name) { await pm.send(new ssm.DeleteParameterCommand({ Name })); },
    async getSecret(Name) { return (await pm.send(new ssm.GetParameterCommand({ Name, WithDecryption: true }))).Parameter?.Value; },
    async publishAlert(Subject, Message) { await sns.send(new snsm.PublishCommand({ TopicArn: cfg.alertTopic, Subject, Message })); },
  };
}

let real = null;
export async function handler(event) {
  if (!real) {
    const cfg = loadConfig();
    const aws = await realAws(cfg);
    real = createHandler({ cfg, aws, getParameter: (n) => aws.getSecret(n), fetchFn: (u, o) => fetch(u, o) });
  }
  return real(event);
}
