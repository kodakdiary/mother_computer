// 見張りの通知を Teams へ中継する Lambda（infra/shared/files/teams-relay.mjs。docs/watch.md 14.）の試験。偽物の SSM・fetch で。AWS・ネットワークなし・0円。
//   node --test ops/test/teams-relay-test.mjs
// 確かめること：カードの形（12/11 に本物の webhook で 202 になった形＝1.2・$schema・contentUrl:null・UTF-8）（題・本文・長い本文の切り詰め）・2xx 以外と通信の失敗は例外（Lambda が再試行・失敗の数に出る）・
// パラメータが無いと "teams webhook not configured" で例外（黙って成功にしない）・URL は読み直さない（覚える）・URL がログにもエラーにも出ない
import test from 'node:test';
import assert from 'node:assert/strict';
import { annotate, createHandler, toCard } from '../../infra/shared/files/teams-relay.mjs';

const SECRET = 'https://example.invalid/workflows/abc/triggers/manual/paths/invoke?sig=SECRET-SIG-123';
const ev = (Subject, Message) => ({ Records: [{ EventSource: 'aws:sns', Sns: { Subject, Message } }] });

function setup({ param = SECRET, notFound = false, status = 202, netError = false, immediate } = {}) {
  const logs = [];
  const calls = { ssm: 0, fetch: [] };
  const h = createHandler({
    paramName: '/travel-pulse/ops/teams-webhook',
    ...(immediate ? { immediate } : {}),
    log: (...a) => logs.push(a.join(' ')),
    getParameter: async (name) => {
      calls.ssm++;
      assert.equal(name, '/travel-pulse/ops/teams-webhook');
      if (notFound) {
        const e = new Error(`Parameter ${name} not found.`);
        e.name = 'ParameterNotFound';
        throw e;
      }
      return param;
    },
    fetchFn: async (url, opts) => {
      calls.fetch.push({ url, opts });
      if (netError) {
        const e = new TypeError(`fetch failed for ${url}`);
        e.cause = { code: 'ENOTFOUND', message: `getaddrinfo ENOTFOUND ${url}` };
        throw e;
      }
      return { status };
    },
  });
  return { h, logs, calls };
}

const noSecret = (logs, err) => {
  for (const l of logs) assert.ok(!l.includes('SECRET-SIG') && !l.includes('example.invalid'), `ログに URL が出た: ${l}`);
  if (err) assert.ok(!String(err.message).includes('SECRET-SIG') && !String(err.message).includes('example.invalid'), 'エラーに URL が出た');
};

test('SNS の題と本文を Adaptive Card にして POST する', async () => {
  const { h, logs, calls } = setup();
  const r = await h(ev('[team3] 遅い', 'p95 4.2秒'));
  assert.deepEqual(r, { sent: 1 });
  assert.equal(calls.fetch.length, 1);
  const { url, opts } = calls.fetch[0];
  assert.equal(url, SECRET);
  assert.equal(opts.method, 'POST');
  assert.equal(opts.headers['content-type'], 'application/json; charset=utf-8');
  assert.ok(Buffer.isBuffer(opts.body), '本文は UTF-8 のバイト列');
  const card = JSON.parse(opts.body.toString('utf8'));
  assert.equal(card.type, 'message');
  assert.equal(card.attachments[0].contentType, 'application/vnd.microsoft.card.adaptive');
  assert.equal(card.attachments[0].contentUrl, null);
  const c = card.attachments[0].content;
  assert.equal(c.$schema, 'http://adaptivecards.io/schemas/adaptive-card.json');
  assert.equal(c.type, 'AdaptiveCard');
  assert.equal(c.version, '1.2'); // 12/11 本物の webhook で 202 を確かめた形
  assert.deepEqual(c.body[0], { type: 'TextBlock', text: '要確認：[team3] 遅い', weight: 'Bolder', wrap: true });
  assert.deepEqual(c.body[1], { type: 'TextBlock', text: 'p95 4.2秒', wrap: true });
  assert.ok(logs.some((l) => l.includes('status 202')));
  noSecret(logs);
});

test('題が無ければ既定の題・長い本文は 3000 文字で切る', () => {
  const c = toCard(null, 'あ'.repeat(5000)).attachments[0].content;
  assert.equal(c.body[0].text, 'TRAVEL-PULSE watch');
  assert.ok(c.body[1].text.startsWith('あ'.repeat(3000)));
  assert.ok(c.body[1].text.endsWith('…（以下省略）'));
  assert.equal(c.body[1].text.length, 3000 + '…（以下省略）'.length);
});

test('2xx 以外は例外（再試行・失敗の数に出る）・URL を覚え直す', async () => {
  const { h, logs, calls } = setup({ status: 400 });
  let err;
  await assert.rejects(h(ev('s', 'm')), (e) => ((err = e), /status 400/.test(e.message)));
  assert.ok(logs.some((l) => l.startsWith('ERROR') && l.includes('status 400')));
  noSecret(logs, err);
  await assert.rejects(h(ev('s', 'm')));
  assert.equal(calls.ssm, 2, '失敗の後は URL を読み直す');
});

test('通信の失敗は例外・送り先はログにもエラーにも出ない', async () => {
  const { h, logs } = setup({ netError: true });
  let err;
  await assert.rejects(h(ev('s', 'm')), (e) => ((err = e), /ENOTFOUND/.test(e.message)));
  noSecret(logs, err);
});

test('パラメータが無いと "teams webhook not configured" で例外（黙って成功にしない）', async () => {
  const { h, logs, calls } = setup({ notFound: true });
  await assert.rejects(h(ev('s', 'm')), /teams webhook not configured/);
  assert.ok(logs.some((l) => l.startsWith('ERROR teams webhook not configured')));
  assert.equal(calls.fetch.length, 0);
});

test('値が https の URL でなければ例外（値そのものは出さない）', async () => {
  const { h, logs } = setup({ param: 'http://example.invalid/SECRET-SIG-123' });
  let err;
  await assert.rejects(h(ev('s', 'm')), (e) => ((err = e), /not configured/.test(e.message)));
  noSecret(logs, err);
});

test('成功が続く間は SSM を1回だけ読む（コンテナの間は覚える）・複数件はそれぞれ送る', async () => {
  const { h, calls, logs } = setup({ status: 200 });
  await h(ev('a', '1'));
  const r = await h({ Records: [ev('b', '2').Records[0], ev('c', '3').Records[0]] });
  assert.deepEqual(r, { sent: 2 });
  assert.equal(calls.ssm, 1);
  assert.equal(calls.fetch.length, 3);
  noSecret(logs);
});

test('SNS の通知が無い呼び出しは例外', async () => {
  const { h } = setup();
  await assert.rejects(h({}), /no SNS records/);
});

test('見張りの文に一言と対応の要否を足す（12/11 の実物の形）', () => {
  const m = '2026-12-11 15:34:57（日本時間）\nteam6: セール開始前なのに予約できる（ホテル詳細）\nteam6: 直った（確認できない（sale_page: 503））\n\n記録: s3://x/team6/runs/a.json';
  const a = annotate('TRAVEL-PULSE watch team6', m);
  assert.equal(a.subject, '【お知らせ・対応不要】team6（参考記録）');
  assert.ok(a.message.startsWith('・team6：タイムセールの課題がまだ直っていない（想定どおり）【対応不要】\n・team6：見張りの確認が戻った【対応不要】'));
  assert.ok(a.message.endsWith(m), '元の文は下に残す');
  const b = annotate('TRAVEL-PULSE watch team3', 'team3: エラーが多い（5xx 9件／100件・9.0%）');
  assert.equal(b.subject, '【要確認】team3');
  const c = annotate('TRAVEL-PULSE watch team2', 'team2: 応答が遅い（API の p95 4.2秒）');
  assert.equal(c.subject, '【お知らせ・対応不要】team2');
  const d = annotate('TRAVEL-PULSE watch team1', 'team1: 何か新しい文');
  assert.equal(d.subject, '【要確認】team1', '知らない文は要確認に倒す');
  const e = annotate('ALARM: "tp-ops-watch-teams-errors"', '{"x":1}');
  assert.equal(e.subject, '要確認：ALARM: "tp-ops-watch-teams-errors"');
  assert.equal(e.message, '{"x":1}');
});

// 12/11 藤原さん：即時に送るのは【要確認】だけ（対応不要・直ったは決まった時刻の一覧表 watch-digest.mjs にまとめる）。既定（環境変数なし）は全部送る＝前のまま
test('immediate=needs：要確認だけ送る・対応不要だけなら URL も読まない・既定は全部送る', async () => {
  const fine = ev('TRAVEL-PULSE watch team2', 'team2: 応答が遅い（API の p95 4.2秒）\nteam2: 直った（エラーが多い（5xx 9件））');
  const needs = ev('TRAVEL-PULSE watch team3', 'team3: エラーが多い（5xx 9件／100件・9.0%）\nteam3: 直った（応答が遅い）');
  const alarm = ev('ALARM: "tp-ops-watch-teams-errors"', '{"x":1}');
  const unknown = ev('TRAVEL-PULSE watch team1', 'team1: 何か新しい文');
  const referenceFine = ev('TRAVEL-PULSE watch team6', 'team6: セール開始前なのに予約できる（ホテル詳細）');

  const a = setup({ immediate: 'needs' });
  assert.deepEqual(await a.h(fine), { sent: 0, skipped: 1 });
  assert.deepEqual(await a.h(referenceFine), { sent: 0, skipped: 1 });
  assert.equal(a.calls.ssm, 0, '送らないなら URL を読まない');
  assert.equal(a.calls.fetch.length, 0);
  assert.ok(a.logs.some((l) => l.startsWith('teams skipped') && l.includes('【お知らせ・対応不要】team2')));
  assert.deepEqual(await a.h({ Records: [needs.Records[0], fine.Records[0], alarm.Records[0], unknown.Records[0]] }), { sent: 3, skipped: 1 });
  const subjects = a.calls.fetch.map((f) => JSON.parse(f.opts.body.toString('utf8')).attachments[0].content.body[0].text);
  assert.deepEqual(subjects, ['【要確認】team3', '要確認：ALARM: "tp-ops-watch-teams-errors"', '【要確認】team1']);
  noSecret(a.logs);

  const b = setup(); // 既定（IMMEDIATE なし）
  assert.deepEqual(await b.h({ Records: [fine.Records[0], needs.Records[0]] }), { sent: 2 });
  assert.throws(() => setup({ immediate: 'some' }), /IMMEDIATE/);
});

test('T23 参考組の障害も単独・混在とも運営へ即時通知する', async () => {
  const a = setup({ immediate: 'needs' });
  for (const failure of ['開始失敗', '停止失敗', '台帳欠落', '採点失敗']) {
    assert.deepEqual(await a.h(ev('TRAVEL-PULSE watch team6', 'team6: ' + failure)), { sent: 1 });
  }
  assert.deepEqual(await a.h(ev('ALARM: tp-team6-api-5xx', '{}')), { sent: 1 });
  assert.deepEqual(await a.h(ev('TRAVEL-PULSE watch', 'team1: 直った（遅れ）\nteam6: エラーが多い')), { sent: 1 });
  const titles = a.calls.fetch.map(f => JSON.parse(f.opts.body).attachments[0].content.body[0].text);
  assert.equal(titles.length, 6);
  assert.ok(titles.every(t => t.includes('要確認') && t.includes('team6') && !t.includes('無視')));
  assert.ok(titles[0].includes('参考記録'));
  noSecret(a.logs);
});
