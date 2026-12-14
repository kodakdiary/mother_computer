// 締め切り後のアプリのログインの凍結（src/freeze.ts）を偽物の Cognito・S3・通知で確かめる。AWS に触らない。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  JUDGE_USER_PREFIX, loadFreezeConfig, participantUsers, runFreeze, stateKey,
  type FreezeConfig, type FreezeDeps,
} from '../src/freeze.ts';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const CFG: FreezeConfig = { env: 'team3', from: '2026-12-17T15:00:00Z', until: '2026-12-18T03:00:00+09:00', pool: 'ap-northeast-1_abc' };
const FROM = Date.parse(CFG.from);
const UNTIL = Date.parse(CFG.until);

// 偽物：プールのユーザー（有効か）・呼ばれた順・置き場・通知・時計（Cognito を1回呼ぶたびに1秒進む。clock.ms で合わせる）
function fake(users: Record<string, boolean>, over: Partial<FreezeDeps> = {}) {
  const pool = new Map(Object.entries(users));
  const calls: string[] = [];
  const clock = { ms: FROM };
  const store = new Map<string, string>();
  const notes: string[] = [];
  const deps: FreezeDeps = {
    getUser: async (u) => { calls.push(`get ${u}`); clock.ms += 1000; return pool.has(u) ? { exists: true, enabled: pool.get(u)! } : { exists: false, enabled: false }; },
    disable: async (u) => { calls.push(`disable ${u}`); clock.ms += 1000; pool.set(u, false); },
    signOut: async (u) => { calls.push(`signout ${u}`); clock.ms += 1000; },
    getObject: async (k) => store.get(k) ?? null,
    putObject: async (k, b) => { store.set(k, b); },
    notify: async (s, t) => { notes.push(`${s}\n${t}`); },
    log: () => {},
    clock: () => new Date(clock.ms),
    ...over,
  };
  return { deps, pool, calls, store, notes, clock };
}
// チームのプールにいるユーザー（参加者11人＋審査用4人＋運営のユーザー）。全員有効
const JUDGES = ['judge-hq', 'judge-veltoria', 'judge-miora', 'judge-pockestay'];
const OPS_USERS = [...JUDGES, 'score-1765-123', 'partner-check-x'];
const ALL = (): Record<string, boolean> => ({
  team03ID: true, veltoria: true, miora: true, aokaji: true, harunagi: true, hodoke: true, kuzunoya: true,
  lindecross: true, pockestay: true, shizuse: true, sotone: true,
  ...Object.fromEntries(OPS_USERS.map((u) => [u, true])),
});
const at = (ms: number) => new Date(ms);

// ---- 一覧 ----
const TEN = ['veltoria', 'miora', 'pockestay', 'aokaji', 'harunagi', 'hodoke', 'kuzunoya', 'lindecross', 'shizuse', 'sotone'];
test('止める一覧は明示の一覧だけ：team1〜5 は本部 team0NID と10事業者全部（pockestay も止める）', () => {
  for (const n of [1, 2, 3, 4, 5]) assert.deepEqual(participantUsers(`team${n}`), [`team0${n}ID`, ...TEN]);
  assert.equal(participantUsers('team3').length, 11);
});

test('team6 は本部の名前がリポジトリに無いので事業者だけ・master は空', () => {
  assert.deepEqual(participantUsers('team6'), TEN);
  assert.deepEqual(participantUsers('master'), []);
  assert.deepEqual(participantUsers('team7'), []);
});

test('一覧の事業者は、アプリの事業者（seed.ts の operator）と同じ（事業者が増えたら気づく）', () => {
  const seed = readFileSync(join(ROOT, 'app/api/src/seed.ts'), 'utf8');
  const ops = new Set([...seed.matchAll(/operator: '([A-Z]+)'/g)].map((m) => m[1]!.toLowerCase()));
  assert.equal(ops.size, 10);
  assert.deepEqual(participantUsers('team6').slice().sort(), [...ops].sort());
});

test('審査用ユーザー（judge-*。ops/judge-logins.sh が作り、ops/judge/lib.ts の ROLES が使う）は一覧に決して入らない', () => {
  const lib = readFileSync(join(ROOT, 'ops/judge/lib.ts'), 'utf8');
  const roles = /export const ROLES: Role\[\] = \[([^\]]*)\]/.exec(lib)?.[1];
  assert.ok(roles, 'ops/judge/lib.ts の ROLES が読めない');
  const names = [...roles!.matchAll(/'([A-Z]+)'/g)].map((m) => m[1]!);
  assert.deepEqual(names.slice().sort(), ['HQ', 'MIORA', 'POCKESTAY', 'VELTORIA']);
  const sh = readFileSync(join(ROOT, 'ops/judge-logins.sh'), 'utf8');
  for (const r of names) {
    const u = `${JUDGE_USER_PREFIX}${r.toLowerCase()}`;
    assert.ok(sh.includes(u), `ops/judge-logins.sh が ${u} を作らない`);
    for (const env of ['team1', 'team3', 'team5', 'team6']) assert.ok(!participantUsers(env).includes(u), `${u} が ${env} の凍結の一覧にある`);
  }
});

// ---- 時刻 ----
test('締め切りの1ミリ秒前は何もしない（Cognito も置き場も呼ばない）', async () => {
  const f = fake(ALL());
  assert.deepEqual(await runFreeze(CFG, f.deps, at(FROM - 1)), { phase: 'before' });
  assert.deepEqual(await runFreeze(CFG, f.deps, at(Date.parse('2026-12-17T23:59:59.999+09:00'))), { phase: 'before' });
  assert.deepEqual(f.calls, []);
  assert.equal(f.store.size, 0);
  assert.equal(f.notes.length, 0);
});

test('締め切りちょうど（12/18 00:00:00 JST）から止める：一覧の人だけ・止めてからサインアウト・1回だけ通知', async () => {
  const f = fake(ALL());
  const r = await runFreeze(CFG, f.deps, at(FROM));
  assert.equal(r.phase, 'freeze');
  const want = participantUsers('team3');
  for (const u of want) assert.equal(f.pool.get(u), false, `${u} が止まっていない`);
  for (const u of OPS_USERS) assert.equal(f.pool.get(u), true, `${u} を止めた`);
  for (const u of want) assert.ok(f.calls.indexOf(`disable ${u}`) < f.calls.indexOf(`signout ${u}`), `${u}: サインアウトが止める前`);
  assert.ok(!f.calls.some((c) => /judge-|score-|partner-check/.test(c)), '一覧に無いユーザーを呼んだ');
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0]!, /ログインの凍結/);
  assert.match(f.notes[0]!, /止めない: 審査用（judge-\*）/);
  assert.match(f.notes[0]!, /ops\/app-logins\.sh enable team3 --yes/);
  const st = JSON.parse(f.store.get(stateKey(CFG))!);
  assert.equal(st.actions.length, want.length);
  assert.ok(st.startNotifiedAt);
});

test('何度流しても同じ：2回目は止めない・通知しない', async () => {
  const f = fake(ALL());
  await runFreeze(CFG, f.deps, at(FROM));
  f.calls.length = 0;
  const r = await runFreeze(CFG, f.deps, at(FROM + 300_000));
  assert.equal(r.phase, 'freeze');
  assert.ok(!f.calls.some((c) => c.startsWith('disable') || c.startsWith('signout')));
  assert.equal(f.notes.length, 1);
  if (r.phase === 'freeze') assert.equal(r.already.length, participantUsers('team3').length);
});

test('誰かが戻したら次の回にまた止めて知らせる（3:00 の直前まで）', async () => {
  const f = fake(ALL());
  await runFreeze(CFG, f.deps, at(FROM));
  f.pool.set('team03ID', true);
  const r = await runFreeze(CFG, f.deps, at(UNTIL - 1));
  assert.equal(r.phase, 'freeze');
  assert.equal(f.pool.get('team03ID'), false);
  assert.ok(f.calls.includes('signout team03ID'));
  assert.equal(f.notes.length, 2);
  assert.match(f.notes[1]!, /有効に戻されていたので、また止めた: team03ID/);
});

test('もともと止まっていた・いないユーザーはそのまま（無いのは失敗にしない）', async () => {
  const u = ALL(); u.aokaji = false; delete (u as Record<string, boolean>).sotone;
  const f = fake(u);
  const r = await runFreeze(CFG, f.deps, at(FROM));
  assert.equal(r.phase, 'freeze');
  if (r.phase === 'freeze') { assert.deepEqual(r.already, ['aokaji']); assert.deepEqual(r.absent, ['sotone']); assert.deepEqual(r.errors, []); }
  assert.ok(!f.calls.includes('disable aokaji'));
});

test('止められない人がいても他は止め、失敗を知らせ、同じ失敗は続けて知らせない・直ったら知らせる', async () => {
  let broken = true;
  const f = fake(ALL());
  const disable = f.deps.disable;
  f.deps.disable = async (u) => { if (u === 'miora' && broken) throw Object.assign(new Error('Rate exceeded'), { name: 'TooManyRequestsException' }); return disable(u); };
  await runFreeze(CFG, f.deps, at(FROM));
  assert.equal(f.pool.get('veltoria'), false);
  assert.equal(f.pool.get('miora'), true);
  assert.equal(f.notes.length, 1);
  assert.match(f.notes[0]!, /止められなかった.*miora: TooManyRequestsException/);
  await runFreeze(CFG, f.deps, at(FROM + 300_000));
  assert.equal(f.notes.length, 1, '同じ失敗は続けて知らせない');
  broken = false;
  await runFreeze(CFG, f.deps, at(FROM + 600_000));
  assert.equal(f.pool.get('miora'), false);
  assert.equal(f.notes.length, 2);
  assert.match(f.notes[1]!, /また止めた: miora[\s\S]*やり終えた/);
});

// GPT ⑮：止めた後のサインアウトだけが失敗すると、次の回は「止まっている」になりサインアウトが飛ばされ、失敗も消えていた
test('止めた後にサインアウトだけ失敗：失敗を残し、次の回にサインアウトだけやり直す（止め直さない）・済んだら失敗を消す', async () => {
  let broken = true, tries = 0;
  const f = fake(ALL());
  const signOut = f.deps.signOut;
  f.deps.signOut = async (u) => { if (u === 'miora') tries++; if (u === 'miora' && broken) throw Object.assign(new Error('Rate exceeded'), { name: 'TooManyRequestsException' }); return signOut(u); };
  const r1 = await runFreeze(CFG, f.deps, at(FROM));
  assert.equal(f.pool.get('miora'), false, '無効化は済んでいる');
  if (r1.phase === 'freeze') { assert.ok(!r1.disabled.includes('miora')); assert.equal(r1.errors.length, 1); assert.match(r1.errors[0]!, /miora: 止めたがサインアウトできない/); }
  let st = JSON.parse(f.store.get(stateKey(CFG))!);
  assert.ok(st.users.miora.disabledAt, '無効化の時刻が残る');
  assert.equal(st.users.miora.signedOutAt, undefined, 'サインアウトは済んでいない');
  assert.match(st.users.miora.lastError, /^signout: TooManyRequestsException/);
  assert.ok(st.users.veltoria.disabledAt && st.users.veltoria.signedOutAt, 'ほかの人は両方済んでいる');
  assert.match(st.lastError, /miora/, '開始・終了の合図が読む lastError に残る');
  assert.match(f.notes[0]!, /サインアウトできなかった.*miora/);

  // 次の回も失敗：まだ残る（消えない）・同じ失敗は続けて知らせない
  f.calls.length = 0;
  const r2 = await runFreeze(CFG, f.deps, at(FROM + 300_000));
  assert.equal(tries, 2, '次の回にサインアウトをやり直す');
  assert.ok(!f.calls.includes('disable miora'), '止まっている人は止め直さない');
  if (r2.phase === 'freeze') assert.equal(r2.errors.length, 1);
  st = JSON.parse(f.store.get(stateKey(CFG))!);
  assert.match(st.lastError, /miora/);
  assert.equal(f.notes.length, 1);

  // 直った：サインアウトが済み、失敗が消え、済んだことを知らせる
  broken = false; f.calls.length = 0;
  const r3 = await runFreeze(CFG, f.deps, at(FROM + 600_000));
  if (r3.phase === 'freeze') { assert.deepEqual(r3.signedOutRetry, ['miora']); assert.deepEqual(r3.errors, []); }
  st = JSON.parse(f.store.get(stateKey(CFG))!);
  assert.ok(st.users.miora.signedOutAt);
  assert.equal(st.users.miora.lastError, undefined);
  assert.equal(st.lastError, undefined);
  assert.equal(f.notes.length, 2);
  assert.match(f.notes[1]!, /やり終えた/);

  // その後の回：済んだ人はもう呼ばない
  f.calls.length = 0;
  await runFreeze(CFG, f.deps, at(FROM + 900_000));
  assert.ok(!f.calls.some((c) => c.startsWith('signout') || c.startsWith('disable')));
});

test('もともと止まっていた人も、この凍結でサインアウトが済んだ記録が無ければ1回だけサインアウトする', async () => {
  const u = ALL(); u.aokaji = false;
  const f = fake(u);
  await runFreeze(CFG, f.deps, at(FROM));
  assert.ok(f.calls.includes('signout aokaji') && !f.calls.includes('disable aokaji'));
  let st = JSON.parse(f.store.get(stateKey(CFG))!);
  assert.equal(st.users.aokaji.foundDisabled, true, '見張りが止めたのではない（もともと止まっていた）');
  assert.ok(st.users.aokaji.disabledAt, '止まっているのを確かめた時刻が残る（終了の合図が読む）');
  assert.ok(st.users.aokaji.signedOutAt);
  assert.ok(!st.actions.some((a: { user: string }) => a.user === 'aokaji'), '見張りが止めた証拠（actions）には入れない');
  const first = st.users.aokaji.disabledAt;
  f.calls.length = 0;
  await runFreeze(CFG, f.deps, at(FROM + 300_000));
  assert.ok(!f.calls.includes('signout aokaji'));
  st = JSON.parse(f.store.get(stateKey(CFG))!);
  assert.equal(st.users.aokaji.disabledAt, first, '確かめた最初の時刻のまま');
});

// GPT ⑯：人ごとの時刻が回の始まりの時刻だった（Cognito が遅い・人数が多いと、記録のサインアウトの時刻が本当より早い＝終了の合図がトークンの切れる前に出うる）
test('人ごとの時刻は Cognito の呼び出しが済んだ直後の時刻（回の始まりではない）：止めた＜サインアウト・遅い呼び出しは遅い時刻', async () => {
  const f = fake(ALL());
  const signOut = f.deps.signOut;
  f.deps.signOut = async (u) => { await signOut(u); if (u === 'sotone') f.clock.ms += 120_000; }; // 最後の人のサインアウトに2分
  await runFreeze(CFG, f.deps, at(FROM));
  const st = JSON.parse(f.store.get(stateKey(CFG))!);
  for (const u of participantUsers('team3')) {
    const r = st.users[u];
    assert.ok(Date.parse(r.disabledAt) > FROM, `${u}: 止めた時刻が回の始まりのまま`);
    assert.ok(Date.parse(r.signedOutAt) > Date.parse(r.disabledAt), `${u}: サインアウトの時刻が止めた時刻より後でない`);
    assert.equal(st.actions.find((a: { user: string }) => a.user === u).at, r.disabledAt, `${u}: actions と users の時刻が違う`);
  }
  assert.ok(Date.parse(st.users.sotone.signedOutAt) >= FROM + 120_000, '遅いサインアウトの済んだ時刻が残っていない');
});

test('人が手で前もって止めていた人だけのチーム：全員「止まっている」を確かめた時刻とサインアウトが残り、actions は空', async () => {
  const u = ALL(); for (const x of participantUsers('team3')) u[x] = false;
  const f = fake(u);
  await runFreeze(CFG, f.deps, at(FROM));
  const st = JSON.parse(f.store.get(stateKey(CFG))!);
  assert.equal(st.actions.length, 0);
  for (const x of participantUsers('team3')) {
    const r = st.users[x];
    assert.ok(r.disabledAt && r.signedOutAt && r.foundDisabled === true && !r.lastError, `${x}: ${JSON.stringify(r)}`);
  }
  // その後に誰かが戻した → 見張りが止め直し、foundDisabled は消える（見張りが止めた時刻になる）
  f.pool.set('miora', true);
  await runFreeze(CFG, f.deps, at(FROM + 300_000));
  const st2 = JSON.parse(f.store.get(stateKey(CFG))!);
  assert.equal(st2.users.miora.foundDisabled, undefined);
  assert.ok(Date.parse(st2.users.miora.disabledAt) > Date.parse(st.users.miora.disabledAt));
});

test('記録の形（docs/watch.md 13.）：actions・users（人ごとの disabledAt・signedOutAt・lastError）・lastError・startNotifiedAt', async () => {
  const f = fake(ALL());
  await runFreeze(CFG, f.deps, at(FROM));
  const st = JSON.parse(f.store.get(stateKey(CFG))!);
  assert.deepEqual(Object.keys(st).sort(), ['actions', 'startNotifiedAt', 'users']);
  assert.deepEqual(Object.keys(st.users).sort(), participantUsers('team3').slice().sort());
  for (const r of Object.values(st.users) as Record<string, string>[]) assert.deepEqual(Object.keys(r).sort(), ['disabledAt', 'signedOutAt']);
  assert.ok(st.actions.every((a: { action: string }) => a.action === 'disabled'));
  const doc = readFileSync(join(ROOT, 'docs/watch.md'), 'utf8');
  for (const k of ['users', 'disabledAt', 'signedOutAt', 'lastError', 'startNotifiedAt', 'actions']) assert.ok(doc.includes(`\`${k}\``), `docs/watch.md に ${k} が無い`);
});

test('前の形の記録（users が無い）も読める・users の形が違えば読めない扱い（上書きしない）', async () => {
  const f = fake(ALL());
  f.store.set(stateKey(CFG), JSON.stringify({ actions: [], startNotifiedAt: 'x' }));
  await runFreeze(CFG, f.deps, at(FROM));
  assert.ok(JSON.parse(f.store.get(stateKey(CFG))!).users.miora.signedOutAt);
  const g = fake(ALL());
  const bad = JSON.stringify({ actions: [], users: [] });
  g.store.set(stateKey(CFG), bad);
  await runFreeze(CFG, g.deps, at(FROM));
  assert.equal(g.store.get(stateKey(CFG)), bad);
});

test('記録が読めない回も止める（上書きはしない＝前の証拠を消さない）', async () => {
  const f = fake(ALL());
  await runFreeze(CFG, f.deps, at(FROM));
  const before = f.store.get(stateKey(CFG));
  f.pool.set('hodoke', true);
  f.deps.getObject = async () => { throw new Error('AccessDenied'); };
  await runFreeze(CFG, f.deps, at(FROM + 300_000));
  assert.equal(f.pool.get('hodoke'), false);
  assert.equal(f.store.get(stateKey(CFG)), before);
});

test('3:00 から：何もしない（戻さない・止め直さない・Cognito も置き場も呼ばない）＝採点の後に人が戻すまで止めたまま', async () => {
  const f = fake(ALL());
  await runFreeze(CFG, f.deps, at(FROM));
  f.calls.length = 0;
  const notes = f.notes.length;
  for (const t of [UNTIL, UNTIL + 300_000, UNTIL + 3_600_000]) assert.deepEqual(await runFreeze(CFG, f.deps, at(t)), { phase: 'after' });
  assert.deepEqual(f.calls, []);
  assert.equal(f.notes.length, notes);
  for (const u of participantUsers('team3')) assert.equal(f.pool.get(u), false, `${u} が戻った`);
  for (const u of JUDGES) assert.equal(f.pool.get(u), true, `${u} が止まった`);
});

test('3:00 以降に初めて動いた（0:00〜3:00 に見張りが動かなかった）ときも止めない（通知も無い。凍結の始まりの通知が無いことで気づく）', async () => {
  const f = fake(ALL());
  assert.deepEqual(await runFreeze(CFG, f.deps, at(UNTIL + 60_000)), { phase: 'after' });
  assert.deepEqual(f.calls, []);
});

test('記録は凍結の回（始まりの時刻）ごと：予行の記録が本番の最初の通知を邪魔しない', async () => {
  assert.equal(stateKey(CFG), 'team3/freeze-logins/2026-12-17T150000Z.json');
  const f = fake(ALL());
  const rehearsal = { ...CFG, from: '2026-12-12T05:30:00Z', until: '2026-12-12T05:50:00Z' };
  await runFreeze(rehearsal, f.deps, at(Date.parse(rehearsal.from)));
  await runFreeze(rehearsal, f.deps, at(Date.parse(rehearsal.until)));
  for (const u of participantUsers('team3')) f.pool.set(u, true);
  await runFreeze(CFG, f.deps, at(FROM));
  assert.equal(f.notes.length, 2, '本番の最初の通知が出ない');
  assert.match(f.notes[1]!, /参加者のアプリのログインを止めた/);
});

test('凍結が off（master など）なら何もしない', async () => {
  const f = fake(ALL());
  assert.deepEqual(await runFreeze(null, f.deps, at(FROM + 1)), { phase: 'off' });
  assert.deepEqual(f.calls, []);
});

// ---- 設定 ----
const ENV = { WATCH_FREEZE: 'on', WATCH_ENV: 'team3', WATCH_FREEZE_FROM: '2026-12-17T15:00:00Z', WATCH_FREEZE_UNTIL: '2026-12-18T03:00:00+09:00', WATCH_FREEZE_POOL: 'ap-northeast-1_abc' };
test('設定：on は時刻とプールが要る・off は null・無い／形が違うは止める（黙って凍結しないことを防ぐ）', () => {
  assert.deepEqual(loadFreezeConfig(ENV), CFG);
  assert.equal(loadFreezeConfig({ WATCH_FREEZE: 'off', WATCH_ENV: 'master' }), null);
  assert.throws(() => loadFreezeConfig({ ...ENV, WATCH_FREEZE: undefined }), /WATCH_FREEZE は on か off/);
  assert.throws(() => loadFreezeConfig({ ...ENV, WATCH_ENV: 'master' }), /team1〜6 だけ/);
  assert.throws(() => loadFreezeConfig({ ...ENV, WATCH_FREEZE_FROM: '2026-12-18 00:00' }), /RFC3339/);
  assert.throws(() => loadFreezeConfig({ ...ENV, WATCH_FREEZE_FROM: '2026-12-18T04:00:00+09:00' }), /より後/);
  assert.throws(() => loadFreezeConfig({ ...ENV, WATCH_FREEZE_POOL: '' }), /ユーザープール/);
});

test('時刻は1か所：凍結の始まり＝参加者の許可セットの DenyAllAfterContestEnd＝最後の夜の始まり、終わり＝最後の夜の終わり（Terraform が同じファイルから渡す）', () => {
  const pol = JSON.parse(readFileSync(join(ROOT, 'ops/policy/participant-permset.json'), 'utf8')) as { Statement: { Sid?: string; Condition?: Record<string, Record<string, string>> }[] };
  const deny = pol.Statement.filter((s) => s.Sid === 'DenyAllAfterContestEnd');
  assert.equal(deny.length, 1);
  const policyAt = deny[0]!.Condition!.DateGreaterThanEquals!['aws:CurrentTime']!;
  const sch = JSON.parse(readFileSync(join(ROOT, 'ops/contest/schedule.json'), 'utf8')) as { window: { from: string; to: string }; nights: string[] };
  const last = sch.nights.at(-1)!;
  assert.equal(Date.parse(policyAt), Date.parse(`${last}T${sch.window.from}:00+09:00`), '締め切り（許可セット）と最後の売上の流し込みの始まりが違う');
  assert.equal(policyAt, CFG.from);
  assert.equal(Date.parse(`${last}T${sch.window.to}:00+09:00`), UNTIL);
  const tf = readFileSync(join(ROOT, 'infra/modules/app-env/watch-freeze.tf'), 'utf8');
  assert.match(tf, /ops\/policy\/participant-permset\.json/);
  assert.match(tf, /ops\/contest\/schedule\.json/);
  assert.doesNotMatch(tf.replace(/^\s*#.*$/gm, ''), /2026-12-1[78]T/, 'watch-freeze.tf に時刻を書き写している');
});
