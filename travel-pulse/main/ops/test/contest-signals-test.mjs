// 大会の開始・終了の合図（infra/shared/files/contest-signals.mjs。docs/contest-signals.md）の試験。偽物の AWS・偽物の webhook で。AWS・ネットワークなし・0円。
//   node --test ops/test/contest-signals-test.mjs
// 確かめること：全部 OK → 一般へ1回＋運営の部屋へ「出した」・1チームでも NG → 一般には出さず運営の部屋へ理由・二重に出さない（2回目・同時）・
// 予行は一般の webhook を読みもしない・確かめだけ（check）はどこにも送らない・途中の回は運営の部屋に出さない（開始は最初の回だけ出す）・時刻の前は出さない・
// 4xx は印を消す／5xx・通信の失敗は「分からない」として残す・URL がログにも戻り値にも出ない・本番の呼び出しで予行の値を上書きできない・
// 名簿どおりの全員・凍結の記録で全員の停止とトークンの持ち時間・送信印の見張り（GPT ⑮ の指摘 1〜5 の再現と直った確かめ）
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHandler, loadConfig, parseEvent, checkFreezePolicy, checkFreezeRecord, parseRoster, freezeUsers, TEXT } from '../../infra/shared/files/contest-signals.mjs';

const GENERAL = 'https://example.invalid/general/invoke?sig=GENERAL-SECRET-1';
const OPS = 'https://example.invalid/ops/invoke?sig=OPS-SECRET-2';
const FREEZE = '2026-12-17T15:00:00Z';
const CONTEST_END = '2026-12-17T18:00:00Z';
const SCHEDULE = readFileSync(new URL('../contest/schedule.json', import.meta.url), 'utf8');
const REH_FREEZE = '2026-12-12T05:30:00Z';
const ACCTS = { team1: '800946753883', team2: '591542268389', team3: '496365232094', team4: '754361433276', team5: '248778160121', team6: '496744632741' };
const ENV = {
  GENERAL_PARAM: '/travel-pulse/ops/teams-webhook-general',
  OPS_PARAM: '/travel-pulse/ops/teams-webhook',
  ROSTER_PARAM: '/travel-pulse/ops/contest-roster',
  MARKER_PREFIX: '/travel-pulse/ops/contest-signals',
  BUCKET: 'travel-pulse-watch-481116707014',
  OPS_ACCOUNT: '481116707014',
  ALERT_TOPIC_ARN: 'arn:aws:sns:ap-northeast-1:481116707014:tp-ops-watch',
  TEAM_ACCOUNTS: JSON.stringify(ACCTS),
  CONTEST_TEAMS: 'team1,team2,team3,team4,team5',
  PERMISSION_SET: 'tp-participant',
  REHEARSAL_PERMISSION_SET: 'tp-participant-rehearsal',
  CONTEST_SCHEDULE: SCHEDULE,
  FREEZE_AT: FREEZE,
  START_AT: '2026-12-14T00:00:00Z',
  TEAM_SIZE: '2',
  APP_TOKEN_MIN: '10',
};
const cfg = loadConfig(ENV);
const START = '2026-12-14T00:00:00Z';
const startDeny = (at) => ({ Sid: 'DenyAllBeforeContestStart', Effect: 'Deny', Action: '*', Resource: '*', Condition: { DateLessThan: { 'aws:CurrentTime': at } } });
// 本番の許可セットは開始前の止め具つき・予行の許可セットは止め具なし（ops/lib/freeze.cjs render が外す）
const policy = (at, start = START) => JSON.stringify({ Version: '2012-10-17', Statement: [{ Sid: 'X', Effect: 'Deny', Action: 'iam:*', Resource: '*' }, ...(start ? [startDeny(start)] : []), ...(start && at === FREEZE ? [...cfg.nightLocks.map(({ sid, start: from, end: to }) => ({ Sid: sid, Effect: 'Deny', Action: '*', Resource: '*', Condition: { DateGreaterThanEquals: { 'aws:CurrentTime': from }, DateLessThan: { 'aws:CurrentTime': to } } }))] : []), { Sid: 'DenyAllAfterContestEnd', Effect: 'Deny', Action: '*', Resource: '*', Condition: { DateGreaterThanEquals: { 'aws:CurrentTime': at } } }] });
// 見張りが全員を止めた記録（ops/watch/src/freeze.ts の形。人ごとの disabledAt・signedOutAt）。users で1人ずつ上書きできる
const recordFor = (team, at = '2026-12-17T15:01:00Z', extra = {}, users = {}) => JSON.stringify({
  startNotifiedAt: at,
  actions: freezeUsers(team).map((user) => ({ at, user, action: 'disabled' })),
  users: Object.fromEntries(freezeUsers(team).map((u) => [u, users[u] === undefined ? { disabledAt: at, signedOutAt: at } : users[u]])),
  ...extra,
});
// 名簿（偽物。本物はリポジトリの外）：各チーム2人
const TEAMS = ['team1', 'team2', 'team3', 'team4', 'team5'];
const people = (team) => [`${team}-a`, `${team}-b`];
const ROSTER = TEAMS.map((t) => people(t).map((u) => `${u} ${t}`).join('\n')).join('\n');
const AT_START = new Date('2026-12-14T00:00:05Z');
const AT_END = new Date(CONTEST_END); // 競技終了。参加者操作の締め切りとトークンの持ち時間の後
const START_LAST = { kind: 'start', final: true };

// 偽物の AWS（全部 OK の状態から、opt で1か所ずつ壊す）
function fakeAws(opt = {}) {
  const markers = new Map(opt.markers || []);
  const calls = [];
  const alerts = [];
  const psArn = (n) => `arn:aws:sso:::permissionSet/ssoins-1/ps-${n}`;
  const sets = { 'tp-participant': policy(FREEZE), 'tp-participant-rehearsal': policy(REH_FREEZE, null), ...(opt.sets || {}) };
  let readFailLeft = opt.readFailTimes ?? Infinity;
  const aws = {
    calls,
    markers,
    alerts,
    async ssoInstance() { calls.push('ssoInstance'); return { instanceArn: 'arn:aws:sso:::instance/ssoins-1', identityStoreId: 'd-1' }; },
    async findPermissionSet(_i, name) { return sets[name] === undefined ? null : psArn(name); },
    async inlinePolicy(_i, arn) { return sets[arn.split('/ps-')[1]]; },
    async provisionedAccounts() { return Object.values(ACCTS).filter((a) => !(opt.notProvisioned || []).includes(a)); },
    async staleAccounts() { return opt.stale || []; },
    async groupId(_s, name) { return (opt.noGroup || []).includes(name) ? null : `g-${name}`; },
    async groupMembers(_s, gid) {
      const team = gid.replace('g-tp-', '');
      if ((opt.emptyGroup || []).includes(gid)) return [];
      if (opt.members && team in opt.members) return opt.members[team];
      return (team === 'team6' ? ['fujihara'] : people(team)).map((userName) => ({ userName, status: 'ENABLED' }));
    },
    async getRoster() {
      if (opt.rosterFail) { const e = new Error('x'); e.name = 'AccessDeniedException'; throw e; }
      return opt.roster === undefined ? ROSTER : opt.roster;
    },
    async assignedGroups(_i, acct) {
      const team = Object.keys(ACCTS).find((t) => ACCTS[t] === acct);
      if ((opt.readFail || []).includes(team) && readFailLeft-- > 0) { const e = new Error('denied'); e.name = 'ThrottlingException'; throw e; }
      return (opt.unassigned || []).includes(team) ? [] : [`g-tp-${team}`];
    },
    async getObject(key) {
      calls.push(`get ${key}`);
      if (opt.records && key in opt.records) return opt.records[key];
      const m = /^(team\d)\/freeze-logins\//.exec(key);
      return m ? recordFor(m[1]) : null;
    },
    async latestRun(env) { return opt.runs && env in opt.runs ? opt.runs[env] : JSON.stringify({ at: '2026-12-14T00:00:00Z', conditions: [] }); },
    async getMarker(n) { calls.push(`getMarker ${n}`); return markers.has(n) ? markers.get(n) : null; },
    async claimMarker(n, v) { calls.push(`claim ${n}`); if (markers.has(n)) return false; markers.set(n, v); return true; },
    async setMarker(n, v) { calls.push(`set ${n}`); markers.set(n, v); },
    async deleteMarker(n) { calls.push(`delete ${n}`); markers.delete(n); },
    async publishAlert(subject, text) { if (opt.snsFail) throw Object.assign(new Error('x'), { name: 'AuthorizationError' }); alerts.push({ subject, text }); },
  };
  return aws;
}

function setup({ now = AT_START, status = {}, netError = {}, ...opt } = {}) {
  const logs = [];
  const posts = [];
  const params = [];
  const aws = fakeAws(opt);
  const h = createHandler({
    cfg,
    aws,
    now: () => now,
    log: (...a) => logs.push(a.join(' ')),
    getParameter: async (name) => { params.push(name); return name === ENV.GENERAL_PARAM ? GENERAL : name === ENV.OPS_PARAM ? OPS : null; },
    fetchFn: async (url, o) => {
      const to = url === GENERAL ? 'general' : url === OPS ? 'ops' : 'other';
      const card = JSON.parse(Buffer.from(o.body).toString('utf8'));
      posts.push({ to, card, text: card.attachments[0].content.body.map((b) => b.text).join('\n'), headers: o.headers });
      if (netError[to]) { const e = new TypeError(`fetch failed ${url}`); e.cause = { code: 'ETIMEDOUT', message: `connect ${url}` }; throw e; }
      return { status: status[to] ?? 202 };
    },
  });
  return { h, logs, posts, params, aws };
}
const noSecret = (s) => { const t = typeof s === 'string' ? s : JSON.stringify(s); assert.ok(!t.includes('SECRET') && !t.includes('example.invalid'), `URL が出ている: ${t.slice(0, 200)}`); };
const marker = (aws, kind = 'start') => JSON.parse(aws.markers.get(`/travel-pulse/ops/contest-signals/prod/${kind}`));

test('開始：全部 OK → 一般へ決めた文面を1回・運営の部屋へ「出した」・印は sent（結果つき）', async () => {
  const { h, posts, logs, aws, params } = setup();
  const r = await h({ kind: 'start' });
  assert.equal(r.result, 'sent');
  assert.deepEqual(posts.map((p) => p.to), ['general', 'ops']);
  assert.equal(posts[0].text, TEXT.start); // 題を足さない（運営の名前を参加者に見せない）
  assert.ok(!posts[0].text.includes('TRAVEL-PULSE'));
  const c = posts[0].card.attachments[0];
  assert.equal(c.contentType, 'application/vnd.microsoft.card.adaptive');
  assert.equal(c.contentUrl, null);
  assert.equal(c.content.version, '1.2');
  assert.equal(c.content.$schema, 'http://adaptivecards.io/schemas/adaptive-card.json');
  assert.equal(posts[0].headers['content-type'], 'application/json; charset=utf-8');
  assert.match(posts[1].text, /開始の合図を出した/);
  assert.match(posts[1].text, /team1・team2・team3・team4・team5/);
  assert.deepEqual(marker(aws), { state: 'sent', at: AT_START.toISOString(), general: 'status 202', opsReport: 'ok' });
  assert.ok(params.includes(ENV.GENERAL_PARAM));
  logs.forEach(noSecret); noSecret(r);
});

test('開始：1チームだけ割り当てが無い → 一般には出さず、運営の部屋へ理由（チーム名つき）・印は作らない', async () => {
  const { h, posts, aws, params, logs } = setup({ unassigned: ['team3'] });
  const r = await h(START_LAST);
  assert.equal(r.result, 'ng');
  assert.deepEqual(posts.map((p) => p.to), ['ops']);
  assert.match(posts[0].text, /開始の合図を止めた/);
  assert.match(posts[0].text, /team3 の割り当てが無い/);
  assert.match(posts[0].text, /bash ops\/contest-signals.sh send start --yes/);
  assert.ok(!params.includes(ENV.GENERAL_PARAM), '一般の webhook を読んだ');
  assert.equal(aws.markers.size, 0);
  logs.forEach(noSecret);
});

test('開始：NG の種類を全部列挙（グループが無い・人がいない・反映待ち・拒否の時刻違い・読めない）', async () => {
  const { h, posts } = setup({ noGroup: ['tp-team1'], emptyGroup: ['g-tp-team2'], stale: [ACCTS.team4], readFail: ['team5'], sets: { 'tp-participant': policy('2026-12-18T15:00:00Z') } });
  const r = await h(START_LAST);
  assert.equal(r.result, 'ng');
  assert.equal(posts.length, 1);
  const t = posts[0].text;
  for (const re of [/team1 のグループ tp-team1 が無い/, /team2 のグループ tp-team2 に人がいない/, /team4 のアカウントの許可セットが最新でない/, /team5 の割り当て・グループを読めない（ThrottlingException）/, /DenyAllAfterContestEnd の時刻が 2026-12-18T15:00:00Z（決めた値は 2026-12-17T15:00:00Z）/]) assert.match(t, re);
});

test('開始：拒否の文が無い・許可セットが無い → NG', async () => {
  let s = setup({ sets: { 'tp-participant': JSON.stringify({ Statement: [] }) } });
  assert.equal((await s.h(START_LAST)).result, 'ng');
  assert.match(s.posts[0].text, /DenyAllAfterContestEnd の文が 0 個/);
  s = setup({ sets: { 'tp-participant': undefined } });
  assert.equal((await s.h(START_LAST)).result, 'ng');
  assert.match(s.posts[0].text, /許可セット tp-participant が無い/);
});

// ---- 指摘1：グループに1人いれば通っていた → 名簿どおりの全員 ----
test('指摘1：グループに名簿の2人のうち1人しかいない → NG（前は「人がいる」で通った）', async () => {
  const s = setup({ members: { team2: [{ userName: 'team2-a', status: 'ENABLED' }] } });
  const r = await s.h(START_LAST);
  assert.equal(r.result, 'ng');
  assert.match(s.posts[0].text, /team2 のグループ tp-team2 に名簿の人がいない 1人/);
  assert.ok(!s.posts.some((p) => p.to === 'general'));
});

test('指摘1：名簿に無い人がグループにいる・無効のユーザー・名簿の人数違い → NG。大文字小文字の違いは同じ人', async () => {
  let s = setup({ members: { team3: [...people('team3'), 'team5-a'].map((userName) => ({ userName, status: 'ENABLED' })), team4: [{ userName: 'team4-a', status: 'ENABLED' }, { userName: 'team4-b', status: 'DISABLED' }] } });
  await s.h(START_LAST);
  assert.match(s.posts[0].text, /team3 のグループ tp-team3 に名簿に無い人がいる 1人/);
  assert.match(s.posts[0].text, /team4 のグループ tp-team4 に無効のユーザー 1人/);
  s = setup({ roster: ROSTER.replace('team1-b team1', ''), members: { team1: [{ userName: 'team1-a', status: 'ENABLED' }] } });
  await s.h(START_LAST);
  assert.match(s.posts[0].text, /team1 の名簿が 1人（決めた人数は 2人）/);
  s = setup({ members: { team5: [{ userName: 'TEAM5-A', status: 'ENABLED' }, { userName: 'team5-b' }] } });
  assert.equal((await s.h({ kind: 'start' })).result, 'sent');
});

// ---- GPT ⑯ 3：名簿と違う人のユーザー名（参加者の個人の名前）を Lambda のログ・運営の部屋に出していた → チームと人数だけ。名前は check の戻り値だけ ----
test('GPT ⑯ 3：名簿の食い違いはログ・運営の部屋・送る呼び出しの戻り値にユーザー名を出さない（チームと人数だけ）・check の戻り値の detail だけに名前', async () => {
  const opt = { members: { team2: [{ userName: 'team2-a', status: 'ENABLED' }, { userName: 'outsider-x', status: 'ENABLED' }], team4: [{ userName: 'team4-a', status: 'ENABLED' }, { userName: 'team4-b', status: 'DISABLED' }] } };
  const names = /team2-b|outsider-x|team4-b/;
  for (const ev of [START_LAST, { kind: 'start', first: true, final: false }, { kind: 'start', source: 'manual' }]) {
    const s = setup(opt);
    const r = await s.h(ev);
    assert.ok(['ng', 'ng-retry'].includes(r.result));
    assert.ok(s.posts.length >= 1, '運営の部屋に知らせていない');
    for (const p of s.posts) assert.doesNotMatch(p.text, names, `運営の部屋にユーザー名: ${p.text}`);
    for (const l of s.logs) assert.doesNotMatch(l, names, `ログにユーザー名: ${l}`);
    assert.doesNotMatch(JSON.stringify(r), names, '送る呼び出しの戻り値（Lambda の結果）にユーザー名');
    assert.match(s.posts[0].text, /team2 のグループ tp-team2 に名簿の人がいない 1人/);
    assert.match(s.posts[0].text, /team2 のグループ tp-team2 に名簿に無い人がいる 1人/);
  }
  const s = setup(opt);
  assert.match((await s.h(START_LAST)).result, /ng/);
  assert.match(s.posts[0].text, /名前は bash ops\/contest-signals.sh check start で見る/);
  const c = setup(opt);
  const r = await c.h({ kind: 'start', mode: 'check' });
  assert.equal(r.result, 'ng');
  assert.deepEqual(r.detail, ['team2 名簿の人がいない: team2-b', 'team2 名簿に無い人: outsider-x', 'team4 無効のユーザー: team4-b']);
  for (const l of c.logs) assert.doesNotMatch(l, names, `check でもログにはユーザー名を出さない: ${l}`);
  assert.equal(c.posts.length, 0);
});

test('指摘1：名簿が無い・読めない・形が違う → NG（名簿なしでは通さない）', async () => {
  for (const [opt, re] of [[{ roster: null }, /名簿（SSM \/travel-pulse\/ops\/contest-roster）が無い/], [{ rosterFail: true }, /名簿を読めない（AccessDeniedException）/], [{ roster: 'a team1 extra' }, /名簿の 1 行目の形が違う/]]) {
    const s = setup(opt);
    assert.equal((await s.h(START_LAST)).result, 'ng');
    assert.match(s.posts[0].text, re);
    assert.ok(!s.posts.some((p) => p.to === 'general'));
  }
});

test('名簿の読み方：注釈・空行・CRLF・重複', () => {
  assert.deepEqual(parseRoster('# 名簿\r\nalice team1  # 注釈\r\n\r\nbob team1\r\n'), { team1: ['alice', 'bob'] });
  assert.throws(() => parseRoster('a team1\nA team2'), /2回/);
  assert.throws(() => parseRoster('a team7'), /形が違う/);
});

test('二重に出さない：2回目は何も送らない・同時に2つ来ても一般は1回', async () => {
  const s = setup();
  assert.equal((await s.h({ kind: 'start' })).result, 'sent');
  assert.equal((await s.h({ kind: 'start', source: 'manual' })).result, 'already-sent');
  assert.equal(s.posts.filter((p) => p.to === 'general').length, 1);
  assert.equal(s.posts.length, 2); // 2回目は運営の部屋にも出さない
  const s2 = setup();
  const rs = await Promise.all([s2.h({ kind: 'start' }), s2.h({ kind: 'start' })]);
  assert.deepEqual(rs.map((r) => r.result).sort(), ['already-sent', 'sent']);
  assert.equal(s2.posts.filter((p) => p.to === 'general').length, 1);
});

// ---- 指摘2：手の本番の送信が 2 分の早出しで出せた → 9:00 より前は出さない（check は結果を返す） ----
test('指摘2：手で 8:59 に send しても出さない（前は2分の早出しを許していた）・前の晩も出さない', async () => {
  for (const at of ['2026-12-13T23:59:00Z', '2026-12-13T23:59:59Z', '2026-12-13T14:00:00Z']) {
    const s = setup({ now: new Date(at) });
    const r = await s.h({ kind: 'start', source: 'manual' });
    assert.equal(r.result, 'ng', at);
    assert.ok(!s.posts.some((p) => p.to === 'general'));
    assert.match(s.posts[0].text, /まだ時刻の前（2026-12-14T00:00:00Z から出せる）/);
  }
  const s = setup({ now: new Date('2026-12-14T00:00:00Z') });
  assert.equal((await s.h({ kind: 'start', source: 'manual' })).result, 'sent');
});

test('指摘2：確かめだけ（check）は時刻の前でも OK・NG を返す（時刻は参考）', async () => {
  let s = setup({ now: new Date('2026-12-13T14:00:00Z') });
  let r = await s.h({ kind: 'start', mode: 'check' });
  assert.equal(r.result, 'ok');
  assert.ok(r.info.some((x) => /まだ時刻の前/.test(x)));
  s = setup({ now: new Date('2026-12-13T14:00:00Z'), unassigned: ['team2'] });
  r = await s.h({ kind: 'start', mode: 'check' });
  assert.equal(r.result, 'ng');
  assert.deepEqual(r.ng, ['team2 の割り当てが無い（tp-team2 → team2 のアカウント）']);
});

test('開始は締め切りの後に出さない・終了は締め切り前に出さない', async () => {
  let s = setup({ now: new Date('2026-12-17T14:59:00Z') });
  assert.equal((await s.h({ kind: 'end', final: true })).result, 'ng');
  s = setup({ now: new Date('2026-12-17T15:10:00Z') });
  assert.equal((await s.h(START_LAST)).result, 'ng');
  assert.ok(!s.posts.some((p) => p.to === 'general'));
});

// ---- 指摘3：9:00 の1回で NG だと戻らなかった → 9:00〜9:15 に確かめ直す。運営の部屋は最初の回と最後の回だけ ----
test('指摘3：9:00 に一時的な読み取りの失敗 → 運営の部屋へ1回知らせて、9:02 の回で出す', async () => {
  const s = setup({ readFail: ['team5'], readFailTimes: 1 });
  const r1 = await s.h({ kind: 'start', source: 'schedule', first: true, final: false });
  assert.equal(r1.result, 'ng-retry');
  assert.deepEqual(s.posts.map((p) => p.to), ['ops']);
  assert.match(s.posts[0].text, /開始の合図はまだ出していない.*自動で確かめ直す/);
  assert.equal(s.aws.markers.size, 0);
  const r2 = await s.h({ kind: 'start', source: 'schedule', first: false, final: false });
  assert.equal(r2.result, 'sent');
  assert.equal(s.posts.filter((p) => p.to === 'general').length, 1);
});

test('指摘3：途中の回（9:02〜9:10）の NG は運営の部屋に出さない・最後の回（9:15）は理由を出す', async () => {
  let s = setup({ unassigned: ['team1'] });
  assert.equal((await s.h({ kind: 'start', source: 'schedule', first: false, final: false })).result, 'ng-retry');
  assert.equal(s.posts.length, 0);
  s = setup({ unassigned: ['team1'] });
  assert.equal((await s.h({ kind: 'start', source: 'schedule', first: false, final: true })).result, 'ng');
  assert.match(s.posts[0].text, /開始の合図を止めた/);
});

test('指摘3：送信印の見張り（9:20・0:40）：印が無い・途中なら運営の部屋と SNS へ【要確認】、sent なら何もしない', async () => {
  let s = setup({ now: new Date('2026-12-14T00:20:00Z') });
  let r = await s.h({ kind: 'start', source: 'schedule', watchdog: true });
  assert.equal(r.result, 'watch-missing');
  assert.deepEqual(s.posts.map((p) => p.to), ['ops']);
  assert.match(s.posts[0].text, /【要確認】開始の合図の送信印が無い/);
  assert.match(s.posts[0].text, /ops\/contest-signals.sh status.*send start --yes.*藤原さんが判断/);
  assert.equal(s.aws.alerts.length, 1);
  assert.match(s.aws.alerts[0].text, /【要確認】/);
  assert.ok(!s.params.includes(ENV.GENERAL_PARAM));
  s = setup({ markers: [['/travel-pulse/ops/contest-signals/prod/end', JSON.stringify({ state: 'in-doubt' })]] });
  r = await s.h({ kind: 'end', watchdog: true });
  assert.equal(r.result, 'watch-missing');
  assert.match(s.aws.alerts[0].text, /終了の合図の送信印が in-doubt/);
  s = setup({ markers: [['/travel-pulse/ops/contest-signals/prod/start', JSON.stringify({ state: 'sent' })]] });
  r = await s.h({ kind: 'start', watchdog: true });
  assert.equal(r.result, 'watch-ok');
  assert.equal(s.posts.length + s.aws.alerts.length, 0);
  // SNS へ送れなくても運営の部屋には出し、失敗として終わる（監視が鳴る）
  s = setup({ snsFail: true });
  await assert.rejects(() => s.h({ kind: 'start', watchdog: true }), /見張りの警報を送れない/);
  assert.equal(s.posts.length, 1);
  assert.throws(() => parseEvent({ kind: 'start', mode: 'check', watchdog: true }, cfg), /watchdog/);
});

// ---- 指摘4：凍結の記録に「通知した時刻」だけで停止0件でも通った → 全員の停止＋トークンの持ち時間 ----
test('指摘4：凍結の記録に通知の時刻だけで止めた人が0人 → NG（前は通った）', async () => {
  const empty = JSON.stringify({ startNotifiedAt: '2026-12-17T15:01:00Z', actions: [], users: {} });
  const s = setup({ now: new Date('2026-12-17T18:35:00Z'), records: { 'team3/freeze-logins/2026-12-17T150000Z.json': empty } });
  const r = await s.h({ kind: 'end', final: true });
  assert.equal(r.result, 'ng');
  assert.match(s.posts[0].text, /team3 のアプリのログイン: 止まった記録が無い 11人（team03ID・veltoria/);
  assert.ok(!s.posts.some((p) => p.to === 'general'));
});

test('指摘4：対象のうち1人だけ止まった記録が無い・締め切り前の記録は数えない → NG', async () => {
  const users = freezeUsers('team2');
  const partial = recordFor('team2', '2026-12-17T15:01:00Z', {}, { sotone: { disabledAt: '2026-12-17T14:59:00Z', signedOutAt: '2026-12-17T15:01:00Z' } });
  const why = checkFreezeRecord(partial, { users, from: FREEZE, now: AT_END, tokenMin: 10 });
  assert.deepEqual(why, ['止まった記録が無い 1人（sotone）']);
});

// ---- GPT ⑯ 2：終了の確かめが前の actions（見張りが止めた人だけ）を読んでいた → 人ごとの記録（users）を読む ----
test('GPT ⑯ 2：人が手で前もって止めていた人（actions に無い・users に foundDisabled）も、止まった・サインアウト済みなら OK（前は NG で終了を出せなかった）', async () => {
  const users = freezeUsers('team1');
  const raw = JSON.stringify({ startNotifiedAt: '2026-12-17T15:00:30Z', actions: [], users: Object.fromEntries(users.map((u) => [u, { disabledAt: '2026-12-17T15:00:10Z', foundDisabled: true, signedOutAt: '2026-12-17T15:00:20Z' }])) });
  assert.deepEqual(checkFreezeRecord(raw, { users, from: FREEZE, now: AT_END, tokenMin: 10 }), []);
  const s = setup({ now: AT_END, records: { 'team1/freeze-logins/2026-12-17T150000Z.json': raw } });
  assert.equal((await s.h({ kind: 'end' })).result, 'sent');
});

test('GPT ⑯ 2：サインアウトが済んでいない・止める前のサインアウト・人ごとの失敗が残る・users が無い（古い見張り）→ NG', async () => {
  const users = freezeUsers('team3');
  const o = { users, from: FREEZE, now: new Date('2026-12-17T15:40:00Z'), tokenMin: 10 };
  const r1 = recordFor('team3', '2026-12-17T15:01:00Z', {}, { miora: { disabledAt: '2026-12-17T15:01:00Z', lastError: 'signout: TooManyRequestsException: Rate exceeded' } });
  assert.deepEqual(checkFreezeRecord(r1, o), ['止めた後のサインアウトが済んだ記録が無い 1人（miora）', '凍結で失敗が残っている 1人（miora（signout））']);
  const r2 = recordFor('team3', '2026-12-17T15:01:00Z', {}, { hodoke: { disabledAt: '2026-12-17T15:05:00Z', signedOutAt: '2026-12-17T15:02:00Z' } });
  assert.deepEqual(checkFreezeRecord(r2, o), ['止めた後のサインアウトが済んだ記録が無い 1人（hodoke）']);
  assert.match(checkFreezeRecord(JSON.stringify({ actions: users.map((user) => ({ at: '2026-12-17T15:01:00Z', user, action: 'disabled' })) }), o)[0], /users）が無い/);
  // 前の actions だけ（見張りが止めた）では通さない＝サインアウトが分からない
});

test('GPT ⑯ 2：待ちは人ごとの最後のサインアウト＋10分＋2分（止めた時刻・回の始まりではない）', () => {
  const users = freezeUsers('team5');
  const raw = recordFor('team5', '2026-12-17T15:00:05Z', {}, { sotone: { disabledAt: '2026-12-17T15:00:06Z', signedOutAt: '2026-12-17T15:03:30Z' } });
  const o = (now) => ({ users, from: FREEZE, now: new Date(now), tokenMin: 10 });
  assert.deepEqual(checkFreezeRecord(raw, o('2026-12-17T15:15:29Z')), ['ログインのトークンの持ち時間がまだ切れていない（最後のサインアウト 2026-12-17T15:03:30.000Z＋10分＋2分＝2026-12-17T15:15:30.000Z から）']);
  assert.deepEqual(checkFreezeRecord(raw, o('2026-12-17T15:15:30Z')), []);
});

test('指摘4：競技終了かつ最後のサインアウトから12分が過ぎるまで出さない', async () => {
  const late = { 'team4/freeze-logins/2026-12-17T150000Z.json': recordFor('team4', '2026-12-17T18:05:00Z') };
  let s = setup({ now: new Date('2026-12-17T18:15:00Z'), records: late });
  assert.equal((await s.h({ kind: 'end', final: true })).result, 'ng');
  assert.match(s.posts[0].text, /team4 のアプリのログイン: ログインのトークンの持ち時間がまだ切れていない（最後のサインアウト 2026-12-17T18:05:00.000Z＋10分＋2分＝2026-12-17T18:17:00.000Z から）/);
  s = setup({ now: new Date('2026-12-17T18:17:00Z'), records: late });
  assert.equal((await s.h({ kind: 'end' })).result, 'sent');
  // 手でも 03:00 より前は出さない（全員を 00:00 に止めていても）
  s = setup({ now: new Date('2026-12-17T17:59:59Z'), records: Object.fromEntries(TEAMS.map((t) => [`${t}/freeze-logins/2026-12-17T150000Z.json`, recordFor(t, '2026-12-17T15:00:00Z')])) });
  assert.equal((await s.h({ kind: 'end', source: 'manual' })).result, 'ng');
  assert.match(s.posts[0].text, /まだ時刻の前（2026-12-17T18:00:00Z から出せる）/);
  assert.ok(!s.posts.some((p) => p.to === 'general'));
});

test('夜間拒否を欠く本番ポリシーは開始通知を止める', async () => {
  const incomplete = JSON.parse(policy(FREEZE));
  incomplete.Statement = incomplete.Statement.filter((statement) => statement.Sid !== 'DenyAllDuringNight3');
  const { h, posts } = setup({ sets: { 'tp-participant': JSON.stringify(incomplete) } });
  const result = await h({ kind: 'start', final: true });
  assert.equal(result.result, 'ng');
  assert.ok(!posts.some((post) => post.to === 'general'));
  assert.match(result.ng.join(' / '), /夜間拒否/);
});

test('終了：全部 OK → 一般へ終了の文面', async () => {
  const s = setup({ now: AT_END });
  const r = await s.h({ kind: 'end' });
  assert.equal(r.result, 'sent');
  assert.equal(s.posts[0].to, 'general');
  assert.equal(s.posts[0].text, TEXT.end);
  assert.ok(s.aws.calls.includes('get team1/freeze-logins/2026-12-17T150000Z.json')); // 見張りの stateKey（ops/watch/src/freeze.ts）と同じ場所
});

test('終了：途中の回は NG でも運営の部屋に出さない（次の回）・最後の回は理由を出す', async () => {
  const rec = { 'team2/freeze-logins/2026-12-17T150000Z.json': null, 'team4/freeze-logins/2026-12-17T150000Z.json': recordFor('team4', '2026-12-17T15:01:00Z', { lastError: 'veltoria: TooManyRequests' }, { veltoria: { disabledAt: '2026-12-17T15:01:00Z', lastError: 'disable: TooManyRequests' } }) };
  let s = setup({ now: AT_END, records: rec });
  assert.equal((await s.h({ kind: 'end', first: false })).result, 'ng-retry');
  assert.equal(s.posts.length, 0);
  s = setup({ now: new Date('2026-12-17T18:35:00Z'), records: rec });
  const r = await s.h({ kind: 'end', final: true });
  assert.equal(r.result, 'ng');
  assert.deepEqual(s.posts.map((p) => p.to), ['ops']);
  assert.match(s.posts[0].text, /終了の合図を止めた/);
  assert.match(s.posts[0].text, /team2 のアプリのログイン: 凍結の記録が無い/);
  assert.match(s.posts[0].text, /team4 のアプリのログイン: 凍結で失敗が残っている 1人（veltoria（disable））/);
  // 手で流したときは最後の回と同じ（理由を返す）
  s = setup({ now: AT_END, records: rec });
  assert.equal((await s.h({ kind: 'end', source: 'manual' })).result, 'ng');
  assert.equal(s.posts.length, 1);
});

test('終了：拒否が外されていた・アカウントから許可セットが消えていた → NG', async () => {
  const s = setup({ now: AT_END, notProvisioned: [ACCTS.team5], sets: { 'tp-participant': JSON.stringify({ Statement: [] }) } });
  await s.h({ kind: 'end', final: true });
  assert.match(s.posts[0].text, /team5 のアカウントに許可セットが入っていない/);
  assert.match(s.posts[0].text, /DenyAllAfterContestEnd の文が 0 個/);
  assert.ok(!s.posts.some((p) => p.to === 'general'));
});

// ---- GPT ⑯ 1：開始・送る前の確かめが開始前の止め具（DenyAllBeforeContestStart）を見ていなかった ----
test('GPT ⑯ 1：開始前の止め具が無い・時刻違い・向き違い・2つ → 開始も終了も NG（9:00 を過ぎて効かなくても、決めた時刻のまま入っているかを見る）', async () => {
  const end = { Sid: 'DenyAllAfterContestEnd', Effect: 'Deny', Action: '*', Resource: '*', Condition: { DateGreaterThanEquals: { 'aws:CurrentTime': FREEZE } } };
  const pol = (...st) => JSON.stringify({ Statement: [...st, end] });
  const cases = [
    [pol(), /DenyAllBeforeContestStart が無い（開始前の止め具。決めた値は 2026-12-14T00:00:00Z）/],
    [pol(startDeny('2026-12-14T01:00:00Z')), /DenyAllBeforeContestStart の時刻が 2026-12-14T01:00:00Z（決めた値は 2026-12-14T00:00:00Z）/],
    [pol({ ...startDeny(START), Condition: { DateGreaterThanEquals: { 'aws:CurrentTime': START } } }), /DenyAllBeforeContestStart の条件は DateLessThan 1つだけ/],
    [pol({ ...startDeny(START), Effect: 'Allow' }), /DenyAllBeforeContestStart が Deny でない/],
    [pol({ ...startDeny(START), Action: 'iam:*' }), /DenyAllBeforeContestStart の Action が "\*" でない/],
    [pol(startDeny(START), startDeny(START)), /DenyAllBeforeContestStart の文が 2 個/],
  ];
  for (const [p, re] of cases) {
    for (const [now, ev] of [[AT_START, START_LAST], [AT_END, { kind: 'end', final: true }], [new Date('2026-12-13T12:00:00Z'), { kind: 'start', mode: 'check' }]]) {
      const s = setup({ now, sets: { 'tp-participant': p } });
      const r = await s.h(ev);
      assert.equal(r.result, 'ng', `${re} ${ev.kind}`);
      assert.ok(!s.posts.some((x) => x.to === 'general'));
      assert.ok(r.ng.some((x) => re.test(x)), `${re}: ${r.ng.join(' / ')}`);
    }
  }
  // 本番の許可セット（ops/policy/participant-permset.json）そのものは通る
  const real = readFileSync(new URL('../policy/participant-permset.json', import.meta.url), 'utf8');
  assert.equal(checkFreezePolicy(real, { freezeAt: cfg.freezeAt, startAt: cfg.startAt, nightLocks: cfg.nightLocks }), null);
});

test('GPT ⑯ 1：予行の許可セットは止め具が無いこと（残っていれば予行が 12/14 まで全部拒否）', async () => {
  assert.equal(checkFreezePolicy(policy(REH_FREEZE, null), { freezeAt: REH_FREEZE, startAt: null }), null);
  assert.match(checkFreezePolicy(policy(REH_FREEZE), { freezeAt: REH_FREEZE, startAt: null }), /より前でない/);
  assert.match(checkFreezePolicy(policy('2026-12-15T00:00:00Z'), { freezeAt: '2026-12-15T00:00:00Z', startAt: null }), /予行の許可セットに残っている/);
  const s = setup({ now: new Date('2026-12-12T03:00:00Z'), sets: { 'tp-participant-rehearsal': policy(REH_FREEZE) } });
  const r = await s.h({ kind: 'start', mode: 'rehearsal', tag: 'x', freezeAt: REH_FREEZE, final: true });
  assert.equal(r.result, 'ng');
});

test('GPT ⑯ 1：形の決まりは1か所（Lambda と ops/lib/freeze.cjs が同じ permset-times.cjs を使う・Lambda の zip に入る）', () => {
  const root = new URL('../../', import.meta.url);
  const lib = readFileSync(new URL('ops/lib/freeze.cjs', root), 'utf8');
  const mjs = readFileSync(new URL('infra/shared/files/contest-signals.mjs', root), 'utf8');
  const tf = readFileSync(new URL('infra/shared/contest-signals.tf', root), 'utf8');
  assert.match(lib, /require\('\.\.\/\.\.\/infra\/shared\/files\/permset-times\.cjs'\)/);
  assert.doesNotMatch(lib, /function checkStmt/, 'ops/lib/freeze.cjs に決まりを書き写している');
  assert.match(mjs, /from '\.\/permset-times\.cjs'/);
  assert.match(tf, /files\/permset-times\.cjs"\)\s*\n\s*filename = "permset-times\.cjs"/);
  assert.doesNotMatch(tf.replace(/^\s*#.*$/gm, ''), /2026-12-1[47]T/, 'contest-signals.tf に開始・締め切りの時刻を書き写している');
});

test('予行：一般の webhook を読みもせず、合図は【予行】つきで運営の部屋へ・対象は team6・印は予行の名前ごと', async () => {
  const s = setup({ now: new Date('2026-12-12T05:45:00Z'), records: { 'team6/freeze-logins/2026-12-12T053000Z.json': recordFor('team6', '2026-12-12T05:31:00Z') } });
  const r = await s.h({ kind: 'end', mode: 'rehearsal', tag: 'r1212', freezeAt: REH_FREEZE });
  assert.equal(r.result, 'sent');
  assert.deepEqual(r.teams, ['team6']);
  assert.ok(!s.params.includes(ENV.GENERAL_PARAM), '予行で一般の webhook を読んだ');
  assert.ok(s.posts.every((p) => p.to === 'ops'));
  assert.match(s.posts[0].text, /^【予行・一般には出していない】【終了】/);
  assert.ok(s.aws.markers.has('/travel-pulse/ops/contest-signals/rehearsal/r1212/end'));
  assert.ok(!s.aws.markers.has('/travel-pulse/ops/contest-signals/prod/end'));
  // 予行の開始（時刻の制限なし）も一般へは行かない。team6 は名簿に無いので人数だけ（参考）
  const s2 = setup({ now: new Date('2026-12-12T03:00:00Z') });
  const r2 = await s2.h({ kind: 'start', mode: 'rehearsal', tag: 'r1212', freezeAt: REH_FREEZE, teams: ['team1', 'team6'] });
  assert.equal(r2.result, 'sent');
  assert.ok(r2.info.some((x) => /team6: 名簿に無いので人数（1人）だけ見た/.test(x)));
  assert.ok(!s2.params.includes(ENV.GENERAL_PARAM));
  assert.ok(s2.posts.every((p) => p.to === 'ops'));
  // 予行の送信印の見張りも一般へは行かない
  const s3 = setup();
  assert.equal((await s3.h({ kind: 'end', mode: 'rehearsal', tag: 'r1212', freezeAt: REH_FREEZE, watchdog: true })).result, 'watch-missing');
  assert.match(s3.posts[0].text, /【要確認】【予行】終了の合図/);
  assert.ok(!s3.params.includes(ENV.GENERAL_PARAM));
});

test('予行：webhook の名前を一般と同じにされても動かない（設定で止める）・本番の時刻は使えない', () => {
  assert.throws(() => loadConfig({ ...ENV, OPS_PARAM: ENV.GENERAL_PARAM }), /同じ/);
  assert.throws(() => loadConfig({ ...ENV, ROSTER_PARAM: ENV.GENERAL_PARAM }), /同じ/);
  assert.throws(() => parseEvent({ kind: 'end', mode: 'rehearsal', tag: 'a', freezeAt: FREEZE }, cfg), /本番と同じ/);
  assert.throws(() => parseEvent({ kind: 'end', mode: 'rehearsal', freezeAt: REH_FREEZE }, cfg), /tag/);
});

test('本番の呼び出しで対象・時刻・印を上書きできない', () => {
  for (const extra of [{ teams: ['team6'] }, { freezeAt: REH_FREEZE }, { tag: 'x' }, { loginsFrom: REH_FREEZE }]) {
    assert.throws(() => parseEvent({ kind: 'start', ...extra }, cfg), /予行/);
    assert.throws(() => parseEvent({ kind: 'end', mode: 'check', ...extra }, cfg), /予行/);
  }
  assert.throws(() => parseEvent({ kind: 'both' }, cfg));
  assert.throws(() => parseEvent({ kind: 'start', mode: 'general' }, cfg));
});

test('確かめだけ（check）：OK でも NG でもどこにも送らない・印を作らない・webhook を読まない', async () => {
  for (const opt of [{}, { unassigned: ['team2'] }]) {
    const s = setup(opt);
    const r = await s.h({ kind: 'start', mode: 'check' });
    assert.equal(r.result, opt.unassigned ? 'ng' : 'ok');
    assert.equal(s.posts.length, 0);
    assert.equal(s.params.length, 0);
    assert.equal(s.aws.markers.size, 0);
    assert.ok(!s.aws.calls.some((c) => c.startsWith('getMarker')));
  }
});

// ---- 指摘5：送りかけた後の「分からない」結果で印を消して再送しえた → 4xx だけ消す。印に結果を書く ----
test('指摘5：一般に 4xx で断られた → 印を消して運営の部屋へ「出せなかった」・もう一度流せば出る', async () => {
  for (const st of [400, 404, 429]) {
    const s = setup({ status: { general: st } });
    const r = await s.h({ kind: 'start' });
    assert.equal(r.result, 'failed');
    assert.equal(s.aws.markers.size, 0);
    assert.match(s.posts.at(-1).text, new RegExp(`出せなかった（status ${st}`));
    s.logs.forEach(noSecret); noSecret(r);
  }
});

test('指摘5：一般が 5xx・応答が想定外 → 「届いたか分からない」の印を残し、もう一度流しても出し直さない（前は 5xx で印を消した）', async () => {
  for (const st of [500, 502, 503, 504, 302]) {
    const s = setup({ status: { general: st } });
    const r = await s.h({ kind: 'start' });
    assert.equal(r.result, 'in-doubt', String(st));
    assert.deepEqual(marker(s.aws), { state: 'in-doubt', at: AT_START.toISOString(), general: `status ${st}` });
    assert.equal((await s.h({ kind: 'start', source: 'manual' })).result, 'in-doubt');
    assert.equal(s.posts.filter((p) => p.to === 'general').length, 1);
  }
});

test('指摘5：一般への通信の失敗・時間切れ → 「届いたか分からない」の印を残し、自動では出し直さない', async () => {
  const s = setup({ netError: { general: true } });
  const r = await s.h({ kind: 'start' });
  assert.equal(r.result, 'in-doubt');
  assert.equal(marker(s.aws).state, 'in-doubt');
  assert.match(marker(s.aws).general, /通信の失敗 ETIMEDOUT/);
  assert.match(s.posts.at(-1).text, /届いたか分からない/);
  const again = await s.h({ kind: 'start', source: 'manual' });
  assert.equal(again.result, 'in-doubt');
  assert.equal(s.posts.filter((p) => p.to === 'general').length, 1);
  s.logs.forEach(noSecret); noSecret(r);
  assert.ok(!s.logs.join('\n').includes('connect'), '通信の失敗の文（送り先が入りうる）をそのまま出した');
});

test('指摘5：一般には出たが運営の部屋への「出した」が失敗 → 印は sent のまま結果（opsReport failed）を残し、再送しない', async () => {
  const s = setup({ status: { ops: 500 } });
  await assert.rejects(() => s.h({ kind: 'start' }), /運営の部屋へ送れない/);
  assert.deepEqual(marker(s.aws), { state: 'sent', at: AT_START.toISOString(), general: 'status 202', opsReport: 'failed' });
  // Lambda のやり直し（非同期の1回）が来ても一般へ二重に出さない
  assert.equal((await s.h({ kind: 'start' })).result, 'already-sent');
  assert.equal(s.posts.filter((p) => p.to === 'general').length, 1);
});

test('運営の部屋へ送れない → 例外（Lambda の失敗の数で監視が鳴る）。URL は例外にも出ない', async () => {
  const s = setup({ unassigned: ['team1'], status: { ops: 500 } });
  await assert.rejects(() => s.h(START_LAST), (e) => { noSecret(e.message); return /運営の部屋へ送れない/.test(e.message); });
  assert.ok(!s.posts.some((p) => p.to === 'general'));
  s.logs.forEach(noSecret);
});

test('アプリの様子は参考（合図は止めない）：見張りの記録が古い・症状あり', async () => {
  const s = setup({ runs: { team2: JSON.stringify({ at: '2026-12-13T20:00:00Z', conditions: [] }), team3: JSON.stringify({ at: '2026-12-13T23:58:00Z', conditions: [{ label: '応答が遅い' }] }), team4: null } });
  const r = await s.h({ kind: 'start' });
  assert.equal(r.result, 'sent');
  const t = s.posts[1].text;
  assert.match(t, /team2: 見張りの最新の記録が 240分前/);
  assert.match(t, /team3: 見張り 2分前 症状 応答が遅い/);
  assert.match(t, /team4: 見張りの記録が今日は無い/);
});

test('部品：拒否の文の形・凍結の記録の読み方', () => {
  const o = { users: freezeUsers('team1'), from: FREEZE, now: AT_END, tokenMin: 10 };
  const want = { freezeAt: FREEZE, startAt: START, nightLocks: cfg.nightLocks };
  assert.equal(checkFreezePolicy(policy(FREEZE), want), null);
  assert.match(checkFreezePolicy('{', want), /JSON/);
  assert.match(checkFreezePolicy(JSON.stringify({ Statement: [{ Sid: 'DenyAllAfterContestEnd', Effect: 'Allow', Action: '*', Resource: '*', Condition: {} }] }), want), /DenyAllAfterContestEnd が Deny でない/);
  assert.match(checkFreezePolicy(policy(FREEZE, '2026-12-18T00:00:00Z'), want), /より前でない/);
  assert.deepEqual(checkFreezeRecord(recordFor('team1'), o), []);
  assert.match(checkFreezeRecord(null, o)[0], /無い/);
  assert.match(checkFreezeRecord('{"actions":[],"users":{}}', o)[0], /止まった記録が無い 11人/);
});

test('凍結の記録の場所・対象の一覧が見張り（ops/watch/src/freeze.ts）と同じ', async () => {
  const { stateKey, participantUsers } = await import('../watch/src/freeze.ts');
  for (const env of ['team1', 'team2', 'team3', 'team4', 'team5', 'team6', 'master']) assert.deepEqual(freezeUsers(env), participantUsers(env), `${env} の止める一覧がずれている`);
  for (const [env, from, now, ev] of [['team1', FREEZE, AT_END, { kind: 'end', mode: 'check' }], ['team6', REH_FREEZE, new Date('2026-12-12T05:45:00Z'), { kind: 'end', mode: 'rehearsal', tag: 'k', freezeAt: REH_FREEZE }]]) {
    const s = setup({ now });
    await s.h(ev);
    assert.ok(s.aws.calls.includes(`get ${stateKey({ env, from })}`), `${env} の記録の場所がずれている`);
  }
});

test('書き写した値が元とそろう：トークンの持ち時間（cognito.tf の web）・名簿の置き場と人数（tf と sh）', () => {
  const root = new URL('../../', import.meta.url);
  const cognito = readFileSync(new URL('infra/modules/app-env/cognito.tf', root), 'utf8');
  const web = /resource "aws_cognito_user_pool_client" "web" \{([\s\S]*?)\n\}/.exec(cognito)[1];
  const tf = readFileSync(new URL('infra/shared/contest-signals.tf', root), 'utf8');
  const sh = readFileSync(new URL('ops/contest-signals.sh', root), 'utf8');
  const tokenMin = Number(/cs_token_min\s*=\s*(\d+)/.exec(tf)[1]);
  assert.equal(Number(/access_token_validity\s*=\s*(\d+)/.exec(web)[1]), tokenMin);
  assert.ok(Number(/id_token_validity\s*=\s*(\d+)/.exec(web)[1]) <= tokenMin);
  assert.match(web, /access_token\s*=\s*"minutes"/);
  assert.equal(/cs_roster_param\s*=\s*"([^"]+)"/.exec(tf)[1], /^ROSTER=(\S+)/m.exec(sh)[1]);
  assert.equal(/cs_team_size\s*=\s*(\d+)/.exec(tf)[1], /^TEAM_SIZE=(\d+)/m.exec(sh)[1]);
});

test('終了は締め切りの時刻より1秒でも前には出さない（開始のような時刻のゆれを許さない）', async () => {
  const s = setup({ now: new Date('2026-12-17T14:59:59Z') });
  assert.equal((await s.h({ kind: 'end', source: 'manual' })).result, 'ng');
  assert.ok(!s.posts.some((p) => p.to === 'general'));
});

test('参考組のSSOは求めず、凍結の記録は全実行環境で確認する', async () => {
  const opts = { noGroup: ['tp-team6'], notProvisioned: [ACCTS.team6], unassigned: ['team6'] };
  const start = await setup(opts).h({ kind: 'start', mode: 'check' });
  assert.equal(start.result, 'ok');
  assert.ok(start.info.some(line => line.startsWith('team6:')));
  assert.deepEqual(start.executionTeams, [...TEAMS, 'team6']);
  assert.deepEqual(start.teams, TEAMS);
  const extra = await setup({ roster: ROSTER + '\nextra team6' }).h({ kind: 'start', mode: 'check' });
  assert.equal(extra.result, 'ng');
  assert.ok(extra.ng.some(line => line.includes('参加対象外')));
  const key = 'team6/freeze-logins/2026-12-17T150000Z.json';
  const end = setup({ ...opts, now: AT_END, records: { [key]: null } });
  const check = await end.h({ kind: 'end', mode: 'check' });
  assert.equal(check.result, 'ng');
  assert.ok(check.ng.some(line => line.startsWith('team6 のアプリ')));
  assert.equal(end.posts.length, 0);
  assert.equal((await setup({ ...opts, now: AT_END }).h({ kind: 'end', mode: 'check' })).result, 'ok');
  assert.throws(() => loadConfig({ ...ENV, CONTEST_TEAMS: ENV.CONTEST_TEAMS + ',team6' }), /CONTEST_TEAMS/);
  assert.throws(() => loadConfig({ ...ENV, TEAM_ACCOUNTS: JSON.stringify({ ...ACCTS, team6: ACCTS.team1 }) }), /重複/);
});
