// 運営の部屋への一覧表（infra/shared/files/watch-digest.mjs。docs/watch.md 14.）の試験。偽物の S3・SSM・webhook で。AWS・ネットワークなし・0円。
//   node --test ops/test/watch-digest-test.mjs
// 確かめること：表の中身（行＝課題・列＝team1〜5・✅❌⚠?）・前回の表からの変化（直した時刻は runs の記録から・出た時刻は since）・
// 本番の表は参考組も読む・予行は team6 だけで【練習】・記録が古い／無い／壊れていると ?・
// カードの形（1.2・$schema・contentUrl:null・UTF-8・ColumnSet）・2xx 以外は例外で前回の表を置かない・dryRun は送らず置かない・URL がどこにも出ない
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHandler, ROWS, rowOf } from '../../infra/shared/files/watch-digest.mjs';

const SECRET = 'https://example.invalid/workflows/abc/triggers/manual/paths/invoke?sig=SECRET-SIG-999';
const NOW = new Date('2026-12-14T12:00:00Z'); // 12/14 21:00 JST
const min = (m) => new Date(NOW.getTime() - m * 60_000);
const st = (active) => JSON.stringify({ version: 1, runs: 10, active, used: {}, scenariosSent: [] });
const run = (iso, keys, customers = true) => JSON.stringify({ at: iso, customers, conditions: keys.map((key) => ({ key, label: key })) });
// runs のキー（日本時間の日付・時刻）
const runKey = (t, d) => {
  const j = new Date(d.getTime() + 9 * 3600_000).toISOString();
  return `${t}/runs/${j.slice(0, 10)}/${j.slice(11, 19).replaceAll(':', '')}.json`;
};

function setup({ objects = {}, params = {}, status = 202, netError = false, now = NOW } = {}) {
  const logs = [];
  const calls = { get: [], list: [], put: [], fetch: [] };
  const ssm = { '/travel-pulse/ops/teams-webhook': SECRET, ...params };
  const h = createHandler({
    cfg: { teams: ['team1', 'team2', 'team3', 'team4', 'team5', 'team6'], rehearsalTeams: ['team6'], webhookParam: '/travel-pulse/ops/teams-webhook', summaryPrefix: '/travel-pulse/ops/watch-digest', staleMin: 15 },
    now: () => now,
    log: (...a) => logs.push(a.join(' ')),
    s3Get: async (k) => {
      calls.get.push(k);
      const o = objects[k];
      if (o === undefined) return null;
      if (o instanceof Error) throw o;
      return { body: o.body, lastModified: o.lm ?? min(3) };
    },
    s3List: async (p) => { calls.list.push(p); return Object.keys(objects).filter((k) => k.startsWith(p)); },
    ssmGet: async (n) => ssm[n] ?? null,
    ssmPut: async (n, v) => { calls.put.push([n, v]); ssm[n] = v; },
    fetchFn: async (url, opts) => {
      calls.fetch.push({ url, opts });
      if (netError) { const e = new TypeError(`fetch failed ${url}`); e.cause = { code: 'ECONNRESET' }; throw e; }
      return { status };
    },
  });
  return { h, logs, calls, ssm };
}
const noSecret = (logs, ...rest) => {
  for (const s of [...logs, ...rest.map((x) => (typeof x === 'string' ? x : JSON.stringify(x ?? '')))]) {
    assert.ok(!s.includes('SECRET-SIG') && !s.includes('example.invalid'), `URL が出た: ${s.slice(0, 200)}`);
  }
};
const cardOf = (calls, i = 0) => JSON.parse(calls.fetch[i].opts.body.toString('utf8'));
// カードの表 → { 行の名前: [team1..] }
const tableOf = (card) => {
  const body = card.attachments[0].content.body;
  const sets = body.filter((b) => b.type === 'ColumnSet');
  const cols = (s) => s.columns.map((c) => c.items[0].text);
  return { head: cols(sets[0]), rows: Object.fromEntries(sets.slice(1).map((s) => { const [l, ...v] = cols(s); return [l, v]; })) };
};

// 本番の6組の典型
const base = () => ({
  'team1/state.json': { body: st({ sale_early: { since: '2026-12-14T10:20:00Z', label: 'x' } }) },
  'team2/state.json': { body: st({}) },
  'team3/state.json': { body: st({ errors: { since: '2026-12-14T11:00:00Z', label: 'x' }, 'failed:sale_page': { since: '2026-12-14T11:30:00Z', label: 'x' } }) },
  'team4/state.json': { body: st({ slow: { since: '2026-12-14T09:00:00Z', label: 'x' }, delay: { since: '2026-12-14T09:00:00Z', label: 'x' }, logs: { since: '2026-12-14T09:00:00Z', label: 'x' }, banner_wrong: { since: '2026-12-14T09:00:00Z', label: 'x' } }) },
  'team5/state.json': { body: st({}), lm: min(42) }, // 42分前＝古い
  'team6/state.json': { body: st({ slow: { since: '2026-12-14T11:00:00Z', label: 'x' } }) },
});

test('条件のキーを課題の行にまとめる（decide.ts・run.ts のキー）', () => {
  for (const k of ['sale_early', 'sale_missing', 'sale_late', 'banner_missing', 'banner_wrong', 'sale_period_mismatch']) assert.equal(rowOf(k).id, 'sale', k);
  assert.equal(rowOf('slow').id, 'slow');
  assert.equal(rowOf('errors').id, 'errors');
  assert.equal(rowOf('delay').id, 'delay');
  assert.equal(rowOf('logs').id, 'logs');
  for (const k of ['failed:alb', 'failed:write', 'failed:delivery_write', 'failed:verdict_read']) assert.equal(rowOf(k).id, 'failed', k);
  assert.equal(rowOf('something_new').id, 'other');
  assert.equal(ROWS.find((r) => r.id === 'errors').bad, '⚠');
  assert.equal(ROWS.find((r) => r.id === 'failed').bad, '⚠');
});

test('表の中身：✅❌⚠?・参考組も同じ行で判定する・カードの形・URL が出ない', async () => {
  const { h, logs, calls } = setup({ objects: base() });
  const r = await h({ source: 'schedule' });
  assert.equal(r.result, 'sent');
  assert.equal(calls.fetch.length, 1);
  assert.equal(calls.fetch[0].url, SECRET);
  assert.equal(calls.fetch[0].opts.headers['content-type'], 'application/json; charset=utf-8');
  assert.ok(Buffer.isBuffer(calls.fetch[0].opts.body));
  const card = cardOf(calls);
  assert.equal(card.type, 'message');
  assert.equal(card.attachments[0].contentUrl, null);
  const c = card.attachments[0].content;
  assert.equal(c.$schema, 'http://adaptivecards.io/schemas/adaptive-card.json');
  assert.equal(c.version, '1.2');
  assert.match(c.body[0].text, /^【運営の表】12\/14 21:00 見張りのまとめ（team1・team2・team3・team4・team5・team6は参考記録）$/);
  const t = tableOf(card);
  assert.deepEqual(t.head, ['課題', 'team1', 'team2', 'team3', 'team4', 'team5', 'team6']);
  assert.deepEqual(t.rows['タイムセールの課題'], ['❌', '✅', '✅', '❌', '?', '✅']);
  assert.deepEqual(t.rows['アプリが遅い（障害）'], ['✅', '✅', '✅', '❌', '?', '❌']);
  assert.deepEqual(t.rows['エラーが多い'], ['✅', '✅', '⚠', '✅', '?', '✅']);
  assert.deepEqual(t.rows['予約の集計の遅れ'], ['✅', '✅', '✅', '❌', '?', '✅']);
  assert.deepEqual(t.rows['ログが多い'], ['✅', '✅', '✅', '❌', '?', '✅']);
  assert.deepEqual(t.rows['見張りが確かめられない'], ['✅', '✅', '⚠', '✅', '?', '✅']);
  assert.equal(t.rows['その他（中身を見る）'], undefined, '知らないキーが無ければ行を出さない');
  const text = JSON.stringify(card);
  assert.ok(text.includes('team6'), 'team6 を本番の表に出す');
  assert.ok(calls.get.includes('team6/state.json') && calls.list.some((k) => k.startsWith('team6/')), 'team6 も読み取る');
  assert.match(c.body.at(-1).text, /前回の表が無い（初めての表）/);
  assert.match(c.body.at(-1).text, /team5：記録が42分前で古い/);
  assert.equal(calls.put.length, 1);
  assert.equal(calls.put[0][0], '/travel-pulse/ops/watch-digest/last-prod');
  assert.deepEqual(JSON.parse(calls.put[0][1]).cells.team4.slow, '❌');
  noSecret(logs, r);
});

test('記録が無い・壊れている・読めないと ?（理由を注意に）', async () => {
  const o = base();
  delete o['team1/state.json'];
  o['team2/state.json'] = { body: '{壊れ' };
  o['team3/state.json'] = Object.assign(new Error('denied'), { name: 'AccessDenied' });
  const { h } = setup({ objects: o });
  const r = await h({ dryRun: true });
  assert.match(r.text, /タイムセールの課題：team1 \? \/ team2 \? \/ team3 \? \/ team4 ❌ \/ team5 \?/);
  assert.match(r.text, /team1：記録が無い/);
  assert.match(r.text, /team2：記録（state\.json）が壊れている/);
  assert.match(r.text, /team3：記録を読めない（無いか読めない）/);
});

test('前回の表からの変化：直した（時刻は runs から）・出た（since）・記録が見えなくなった・戻った', async () => {
  const o = base();
  // 前回（18:00 JST）：team3 は遅い・team2 は ? ・team1 は何も無い・team5 は ✅
  const prevCells = {
    team1: Object.fromEntries(ROWS.map((r) => [r.id, '✅'])),
    team2: Object.fromEntries(ROWS.map((r) => [r.id, '?'])),
    team3: { ...Object.fromEntries(ROWS.map((r) => [r.id, '✅'])), slow: '❌', errors: '⚠', failed: '⚠' },
    team4: { ...Object.fromEntries(ROWS.map((r) => [r.id, '✅'])), sale: '❌', slow: '❌', delay: '❌', logs: '❌' },
    team5: Object.fromEntries(ROWS.map((r) => [r.id, '✅'])),
  };
  const prev = { v: 1, at: '2026-12-14T09:00:00Z', teams: Object.keys(prevCells), cells: prevCells };
  // team3 の runs：11:30Z まで遅い、11:35Z から直った（20:35 JST）
  for (const [iso, keys] of [['2026-12-14T11:25:00Z', ['slow', 'errors']], ['2026-12-14T11:30:00Z', ['slow', 'errors']], ['2026-12-14T11:35:00Z', ['errors']], ['2026-12-14T11:55:00Z', ['errors', 'failed:sale_page']]]) {
    o[runKey('team3', new Date(iso))] = { body: run(iso, keys) };
  }
  const { h, calls } = setup({ objects: o, params: { '/travel-pulse/ops/watch-digest/last-prod': JSON.stringify(prev) } });
  await h({});
  const foot = cardOf(calls).attachments[0].content.body.at(-1).text;
  assert.match(foot, /前回の表（12\/14 18:00）からの変化：/);
  assert.match(foot, /・team3 が「アプリが遅い（障害）」を直した 20:35/);
  assert.match(foot, /・team1 に「タイムセールの課題」が出た 19:20/);
  assert.match(foot, /・team2 の記録が戻った/);
  assert.match(foot, /・team5 の記録が見えなくなった（記録が42分前で古い/);
  assert.ok(!/team4/.test(foot.split('注意')[0].replace(/^.*?からの変化：/s, '')), '変わっていない team4 は変化に出さない');
  assert.ok(!/team2 に/.test(foot), '? から戻ったチームの行ごとの「出た」は出さない');
});

test('変化が無ければ「なし」・お客様がいない回は注意に書く', async () => {
  const o = base();
  o[runKey('team2', min(2))] = { body: run(min(2).toISOString(), [], false) };
  const s1 = setup({ objects: o });
  await s1.h({});
  const s2 = setup({ objects: o, params: { '/travel-pulse/ops/watch-digest/last-prod': s1.ssm['/travel-pulse/ops/watch-digest/last-prod'] } });
  const r = await s2.h({});
  assert.match(r.text, /からの変化：なし/);
  assert.match(r.text, /team2：今はお客様がいない/);
});

test('予行：team6 だけ・題に【練習】・前回の表は本番と別の名前', async () => {
  const { h, calls } = setup({ objects: base() });
  await h({ mode: 'rehearsal' });
  const card = cardOf(calls);
  assert.match(card.attachments[0].content.body[0].text, /^【練習】.*（team6）$/);
  assert.deepEqual(tableOf(card).head, ['課題', 'team6']);
  assert.deepEqual(tableOf(card).rows['アプリが遅い（障害）'], ['❌']);
  assert.ok(!calls.get.some((k) => /^team[1-5]\//.test(k)), '予行は team1〜5 を読まない');
  assert.equal(calls.put[0][0], '/travel-pulse/ops/watch-digest/last-rehearsal');
});

test('最後の表（final）は題が【最後の表】', async () => {
  const { h, calls } = setup({ objects: base() });
  await h({ final: true });
  assert.match(cardOf(calls).attachments[0].content.body[0].text, /^【最後の表】/);
});

test('dryRun は送らない・前回の表を置かない・URL を読まない', async () => {
  const { h, calls, logs } = setup({ objects: base() });
  const r = await h({ dryRun: true });
  assert.equal(r.result, 'dry-run');
  assert.equal(calls.fetch.length, 0);
  assert.equal(calls.put.length, 0);
  assert.match(r.text, /^【運営の表】/);
  noSecret(logs, r);
});

test('2xx 以外・通信の失敗は例外で、前回の表を置かない・URL が出ない', async () => {
  for (const opt of [{ status: 400 }, { netError: true }]) {
    const { h, calls, logs } = setup({ objects: base(), ...opt });
    let err;
    await assert.rejects(h({}), (e) => ((err = e), /teams send failed/.test(e.message)));
    assert.equal(calls.put.length, 0);
    noSecret(logs, err.message);
  }
});

test('webhook が無い・https でなければ例外（黙って成功にしない）', async () => {
  for (const v of [null, 'http://example.invalid/SECRET-SIG-999']) {
    const { h, calls, logs } = setup({ objects: base(), params: { '/travel-pulse/ops/teams-webhook': v } });
    let err;
    await assert.rejects(h({}), (e) => ((err = e), /not configured/.test(e.message)));
    assert.equal(calls.fetch.length, 0);
    noSecret(logs, err.message);
  }
});

test('本番の実行対象の欠落・重複と知らない mode は断る', async () => {
  for (const teams of [['team1', 'team2', 'team3', 'team4', 'team5'], ['team1', 'team2', 'team3', 'team4', 'team5', 'team5']]) {
    assert.throws(() => createHandler({ cfg: { teams, rehearsalTeams: ['team6'], staleMin: 15 } }), /日程正本/);
  }
  const { h } = setup({ objects: base() });
  await assert.rejects(h({ mode: 'all' }), /mode は prod か rehearsal/);
});

// ---- 12/13 藤原さん：むだの資源（waste.json）・ログの個人情報（pii/ の1時間ごと）の行 ----
const wasteRec = ({ removed = {}, never = [], all = null, checked = min(3).toISOString() } = {}) => JSON.stringify({
  version: 1, env: 'x', allRemovedAt: all, firstCheckedAt: '2026-12-14T00:00:00Z', lastCheckedAt: checked, checks: 9,
  resources: Object.fromEntries(['eip', 'volume', 'snapshot'].map((k) => [k, { name: k, ids: ['i'], firstSeenAt: never.includes(k) ? null : '2026-12-14T00:00:00Z', lastSeenAt: null, removedAt: removed[k] ?? null, seenAgainAt: null }])),
});
// 日本時間の時（12/14 の h 時）の記録
const piiKey = (t, h, d = 14) => `${t}/pii/2026-12-${d}T${String(h).padStart(2, '0')}.json`;
const piiRec = (pii) => JSON.stringify({ version: 1, env: 'x', logBytes: 10, logEvents: 1, groups: {}, pii, scanned: { bytes: 0, records: 0 } });
const zero = { seedEmail: 0, seedName: 0, otherEmail: 0 };
const withExtras = () => {
  const o = base();
  const allGone = { eip: '2026-12-14T01:05:00Z', volume: '2026-12-14T01:15:00Z', snapshot: '2026-12-14T01:25:00Z' };
  o['team1/waste.json'] = { body: wasteRec({ removed: allGone, all: '2026-12-14T01:25:00Z' }) };
  o['team2/waste.json'] = { body: wasteRec({ removed: { eip: '2026-12-14T01:05:00Z' } }) };
  // team3 は waste.json が無い
  o['team4/waste.json'] = { body: wasteRec({ checked: min(60).toISOString() }) }; // 古い
  o['team5/waste.json'] = { body: '{壊れ' };
  // 個人情報：範囲は 12/14 9:00〜。今（21:00）までに閉じた 9〜20 時（20 時は閉じたばかり＝数え待ち）
  for (let h = 9; h <= 19; h++) {
    o[piiKey('team1', h)] = { body: piiRec(zero) };
    o[piiKey('team2', h)] = { body: piiRec(h === 12 ? { seedEmail: 0, seedName: 2, otherEmail: 1 } : zero) };
    if (h !== 15) o[piiKey('team3', h)] = { body: piiRec(zero) }; // 15 時が欠けた
    o[piiKey('team4', h)] = { body: piiRec(h === 10 ? null : zero) }; // 10 時はログが消えていて数えられない
  }
  o[piiKey('team1', 8)] = { body: piiRec({ seedEmail: 9, seedName: 0, otherEmail: 0 }) }; // 範囲の前＝数えない・読まない
  o[piiKey('team1', 20, 13)] = { body: piiRec({ seedEmail: 9, seedName: 0, otherEmail: 0 }) };
  return o;
};

test('むだの資源・ログの個人情報の行：✅（時刻・0行）❌（残り・行数）⚠ ? と注意・範囲の外は読まない', async () => {
  const { h, calls, logs } = setup({ objects: withExtras() });
  const r = await h({});
  const t = tableOf(cardOf(calls));
  assert.deepEqual(t.rows['むだの資源'], ['✅ 10:25', '❌ 残り2', '?', '?', '?', '?']);
  assert.deepEqual(t.rows['ログの個人情報'], ['✅ 0行', '❌ 3行', '⚠ 0行', '⚠ 0行', '?', '?']);
  // 前からの行はそのまま
  assert.deepEqual(t.rows['タイムセールの課題'], ['❌', '✅', '✅', '❌', '?', '✅']);
  assert.match(r.text, /むだの資源：team1 ✅ 10:25 \/ team2 ❌ 残り2/);
  assert.match(r.text, /team3：むだの資源：記録（waste\.json）が無い/);
  assert.match(r.text, /team4：むだの資源：記録が60分前で古い/);
  assert.match(r.text, /team5：むだの資源：記録（waste\.json）が壊れている/);
  assert.match(r.text, /team3：ログの個人情報：0行だが 記録が無い 1 時間（12\/14 15:00）/);
  assert.match(r.text, /team4：ログの個人情報：0行だが ログが消えていて数えられない 1 時間（12\/14 10:00）/);
  assert.match(r.text, /team5：ログの個人情報：記録が無い 11 時間（12\/14 09:00/);
  assert.ok(!calls.get.includes(piiKey('team1', 8)) && !calls.get.includes(piiKey('team1', 20, 13)), '範囲の前の時間は読まない');
  assert.equal(calls.list.filter((p) => p === 'team1/pii/').length, 1, '一覧は1チーム1回');
  assert.ok(calls.get.filter((k) => k.startsWith('team1/pii/')).length <= 100);
  const sum = JSON.parse(calls.put[0][1]);
  assert.deepEqual(sum.extra.team1, { waste: '✅', pii: '✅' });
  assert.deepEqual(sum.extra.team2, { waste: '❌', pii: '❌' });
  noSecret(logs, r);
});

test('前回の表からの変化：むだの資源を全部消した・個人情報が出た（前回の要約に extra が無ければ出さない）', async () => {
  const o = withExtras();
  const cells = Object.fromEntries(['team1', 'team2', 'team3', 'team4', 'team5', 'team6'].map((t) => [t, Object.fromEntries(ROWS.map((r) => [r.id, '✅']))]));
  const prevOld = { v: 1, at: '2026-12-14T09:00:00Z', teams: Object.keys(cells), cells };
  const s1 = setup({ objects: o, params: { '/travel-pulse/ops/watch-digest/last-prod': JSON.stringify(prevOld) } });
  const r1 = await s1.h({ dryRun: true });
  assert.ok(!/むだの資源を全部消した/.test(r1.text), '足す前の要約からは出さない');
  const prev = { ...prevOld, extra: { team1: { waste: '❌', pii: '✅' }, team2: { waste: '❌', pii: '✅' } } };
  const s2 = setup({ objects: o, params: { '/travel-pulse/ops/watch-digest/last-prod': JSON.stringify(prev) } });
  const r2 = await s2.h({ dryRun: true });
  assert.match(r2.text, /・team1 がむだの資源を全部消した 10:25/);
  assert.match(r2.text, /・team2 のログに個人情報が出た（範囲の合計 3行）/);
  assert.ok(!/team2 がむだの資源/.test(r2.text));
});

test('新しい行の読み取りが失敗しても ? にして表は出す（表全体を止めない）', async () => {
  const o = withExtras();
  o['team1/waste.json'] = Object.assign(new Error('x'), { name: 'AccessDenied' });
  o[piiKey('team2', 12)] = Object.assign(new Error('x'), { name: 'InternalError' });
  const { h, calls } = setup({ objects: o });
  const r = await h({});
  assert.equal(r.result, 'sent');
  const t = tableOf(cardOf(calls));
  assert.equal(t.rows['むだの資源'][0], '?');
  assert.equal(t.rows['ログの個人情報'][1], '⚠ 0行', '読めない時間は 0 にしない');
  assert.match(r.text, /team1：むだの資源：記録を読めない（無いか読めない）/);
  assert.match(r.text, /team2：ログの個人情報：0行だが 記録を読めない 1 時間（12\/14 12:00）/);

  // 一覧（s3List）が投げる
  const h2 = createHandler({
    cfg: { teams: ['team1', 'team2', 'team3', 'team4', 'team5', 'team6'], rehearsalTeams: ['team6'], webhookParam: 'w', summaryPrefix: '/p', staleMin: 15 },
    now: () => NOW, log: () => {},
    s3Get: async () => null,
    s3List: async (p) => { if (p.includes('/pii/')) throw Object.assign(new Error('x'), { name: 'AccessDenied' }); return []; },
    ssmGet: async () => null, ssmPut: async () => {}, fetchFn: async () => ({ status: 202 }),
  });
  const r2 = await h2({ dryRun: true });
  assert.match(r2.text, /ログの個人情報：team1 \?/);
  assert.match(r2.text, /記録の一覧を読めない（無いか読めない）/);
});

test('個人情報：範囲の前は ? ・範囲の時刻は schedule.ts の CONTEST_TIME.p3 と同じ', async () => {
  const { piiCell, PII_RANGE } = await import('../../infra/shared/files/watch-digest.mjs');
  const c = piiCell(new Set(), {}, new Date('2026-12-14T00:30:00Z'));
  assert.equal(c.mark, '?');
  assert.match(c.note, /まだ1つも閉じていない/);
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../watch/src/schedule.ts', import.meta.url), 'utf8');
  const m = /p3:\s*\{\s*from:\s*'([^']+)',\s*to:\s*'([^']+)'\s*\}/.exec(src);
  assert.ok(m, 'schedule.ts の p3 を見つけられない');
  assert.deepEqual(PII_RANGE, { from: m[1], to: m[2] }, 'watch-digest.mjs の PII_RANGE が CONTEST_TIME.p3 とずれた');
});
