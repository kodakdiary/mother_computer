// 運営の見張りの通知（SNS tp-ops-watch）を Teams の運営の部屋（Workflows の webhook）へ中継する Lambda（docs/watch.md 14.）。
// webhook の URL は秘密：SSM Parameter Store の SecureString（既定 /travel-pulse/ops/teams-webhook）から読み、ログ・エラーに出さない。
// 送れなかったとき（2xx 以外・通信の失敗・URL が未登録）は例外を投げる＝Lambda が再試行し、失敗の数（Errors）とログに残る（黙って成功にしない）。
// 外部の依存なし（SSM は Lambda の Node.js に入っている AWS SDK v3 を使う。試験は偽物を渡す＝ops/test/teams-relay-test.mjs）。

import { roster } from './team-roster.mjs';
const MAX_MESSAGE = 3000;
const MAX_SUBJECT = 200;
const DEFAULT_SUBJECT = 'TRAVEL-PULSE watch';

export const cut = (s, n) => (s.length > n ? s.slice(0, n) + '…（以下省略）' : s);

// SNS の1件 → Teams の Adaptive Card
export function toCard(subject, message) {
  const title = cut(String(subject || DEFAULT_SUBJECT), MAX_SUBJECT);
  const body = cut(String(message ?? ''), MAX_MESSAGE);
  return {
    type: 'message',
    attachments: [
      {
        contentType: 'application/vnd.microsoft.card.adaptive',
        contentUrl: null,
        content: {
          $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
          type: 'AdaptiveCard',
          version: '1.2', // 12/11 本物の webhook で 202 を確かめた形（1.2・$schema・contentUrl:null）
          body: [
            { type: 'TextBlock', text: title, weight: 'Bolder', wrap: true },
            { type: 'TextBlock', text: body, wrap: true },
          ],
        },
      },
    ],
  };
}

// ■ 読みやすくする（12/11 藤原さん：見張りの文だけでは何のことか・何をすればよいか分からない）
// 見張りの1行（「teamN: …」）ごとに、普通の言葉の一言と「対応不要／要確認」を先頭に足す。元の文は「詳しく」として下に残す。
// 全実行環境で同じ重要度判定。参考組の障害も運営に通知する。
const RULES = [
  // [見張りの文の頭, 一言, 要確認か]
  [/^直った（確認できない/, '見張りの確認が戻った', false],
  [/^直った（/, '直った', false],
  [/^確認できない/, '見張りがアプリを確かめられない（アプリが止まっていないか）', true],
  [/^応答が遅い/, 'アプリが遅い（仕込んだ障害のとおりなら想定内）', false],
  [/^エラーが多い/, 'アプリのエラーが多い（チームの変更で壊れた可能性）', true],
  [/^予約の集計が遅れている/, '予約の集計が遅れている（課題の一部。長く続くなら見る）', false],
  [/^ログ量が/, 'ログが多い（採点のログ部門に効く）', false],
  [/^セール開始前なのに予約できる/, 'タイムセールの課題がまだ直っていない（想定どおり）', false],
  [/^セール(開始から|終了後)/, 'タイムセールの不具合（チームの課題）', false],
  [/^セールの帯/, 'タイムセールの帯の表示がおかしい（チームの課題）', false],
  [/^チームの DB のセールの期間/, 'タイムセールの期間がずれている（チームの課題）', false],
  [/^書き込み失敗/, '見張りが問い合わせ・口コミを届けられない（運営側の不調）', true],
];
export function annotate(subject, message) {
  const msg = String(message ?? '');
  const lines = msg.split('\n').map((l) => l.match(/^(team\d+|master): (.*)$/)).filter(Boolean);
  const isWatch = /watch/i.test(String(subject || '')) && lines.length > 0;
  if (!isWatch) return { subject: `要確認：${subject || 'TRAVEL-PULSE の通知'}`, message: msg, needs: true };
  let needs = false;
  const teams = new Set();
  const out = lines.map(([, team, text]) => {
    teams.add(team);
    const r = RULES.find(([re]) => re.test(text));
    const want = r ? r[2] : true;
    needs ||= want;
    return `・${team}：${r ? r[1] : 'その他のお知らせ（中身を見る）'}【${want ? '要確認' : '対応不要'}】`;
  });
  const who = [...teams].map(t => roster.referenceTeams.includes(t) ? t + '（参考記録）' : t).join('・');
  const head = needs ? '【要確認】' : '【お知らせ・対応不要】';
  return { subject: `${head}${who}`, message: `${out.join('\n')}\n\n詳しく：\n${msg}`, needs };
}

// ■ 即時に送るもの（12/11 藤原さん：1件ずつだと点でしか分からない。対応不要・直ったは決まった時刻の一覧表〔watch-digest.mjs〕にまとめる）
// immediate：'all'＝全部送る（前のまま・既定）／'needs'＝annotate が「要確認」とした通知（1行でも要確認・見張り以外の通知）だけ送る。
// Terraform は一覧表（watch_digest）を on にしたときだけ環境変数 IMMEDIATE=needs を渡す（一覧表が無いのに黙って減らさない）。
// 戻すときは watch_digest.immediate = "all"（docs/watch.md 14.）
export const IMMEDIATE_MODES = ['all', 'needs'];

// getParameter(name) → URL の文字列（無ければ code/name が ParameterNotFound の例外）。fetchFn は fetch と同じ形。log は console.log と同じ形
export function createHandler({ getParameter, fetchFn, log = console.log, paramName, timeoutMs = 10000, immediate = 'all' }) {
  if (!IMMEDIATE_MODES.includes(immediate)) throw new Error(`IMMEDIATE は ${IMMEDIATE_MODES.join('・')} のどれか`);
  let cached = null; // コンテナが生きている間だけ覚える
  async function url() {
    if (cached) return cached;
    let v;
    try {
      v = await getParameter(paramName);
    } catch (e) {
      const code = (e && (e.name || e.code)) || 'Error';
      if (code === 'ParameterNotFound') {
        log(`ERROR teams webhook not configured (${paramName} が無い)`);
        throw new Error('teams webhook not configured');
      }
      log(`ERROR teams webhook を読めない: ${code}`); // e.message は出さない（念のため）
      throw new Error(`teams webhook を読めない: ${code}`);
    }
    if (typeof v !== 'string' || !/^https:\/\/\S+$/.test(v.trim())) {
      log('ERROR teams webhook not configured (値が https の URL でない)');
      throw new Error('teams webhook not configured');
    }
    cached = v.trim();
    return cached;
  }

  return async function handler(event) {
    const records = (event && Array.isArray(event.Records) ? event.Records : []).filter((r) => r && r.Sns);
    if (records.length === 0) {
      log('ERROR SNS の通知が入っていない');
      throw new Error('no SNS records');
    }
    const items = records.map((r) => annotate(r.Sns.Subject, r.Sns.Message));
    const send = items.filter((a) => immediate === 'all' || a.needs);
    for (const a of items) if (!send.includes(a)) log(`teams skipped (対応不要。一覧表にまとめる): ${a.subject}`);
    if (send.length === 0) return { sent: 0, skipped: items.length }; // 送らないなら URL も読まない
    const target = await url();
    for (const a of send) {
      const card = toCard(a.subject, a.message);
      let res;
      try {
        res = await fetchFn(target, {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8' }, // UTF-8 でない本文は 400 InvalidRequestContent（12/11 確認）
          body: Buffer.from(JSON.stringify(card), 'utf8'),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        // 通信の失敗のメッセージには送り先が入ることがあるので、種類だけを出す
        const code = (e && ((e.cause && e.cause.code) || e.name)) || 'Error';
        log(`ERROR teams への送信に失敗（通信）: ${code}`);
        cached = null; // 次は読み直す（URL を差し替えたとき）
        throw new Error(`teams send failed: ${code}`);
      }
      if (!res || res.status < 200 || res.status >= 300) {
        const st = res ? res.status : 'none';
        log(`ERROR teams への送信に失敗: status ${st}`);
        cached = null;
        throw new Error(`teams send failed: status ${st}`);
      }
      log(`teams sent: status ${res.status}`);
    }
    const skipped = items.length - send.length;
    return skipped ? { sent: send.length, skipped } : { sent: send.length };
  };
}

let real = null;
export async function handler(event) {
  if (!real) {
    const { SSMClient, GetParameterCommand } = await import('@aws-sdk/client-ssm');
    const ssm = new SSMClient({});
    real = createHandler({
      paramName: process.env.WEBHOOK_PARAM || '/travel-pulse/ops/teams-webhook',
      immediate: process.env.IMMEDIATE || 'all',
      getParameter: async (Name) => (await ssm.send(new GetParameterCommand({ Name, WithDecryption: true }))).Parameter?.Value,
      fetchFn: (u, o) => fetch(u, o),
    });
  }
  return real(event);
}
