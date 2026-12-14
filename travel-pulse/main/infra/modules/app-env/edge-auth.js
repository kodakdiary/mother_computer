// 入口のパスワード（edge_auth）：CloudFront Functions（cloudfront-js-2.0・viewer-request）
// チームごとの共通パスワード（Basic 認証）を確かめる。正解は KeyValueStore のキー "cred" に
// 「ユーザー名:パスワード」の sha256（16進）で置く（ops/edge-pass.sh set <環境>）。平文はどこにも置かない。
// 止まる側に倒す：KVS に値が無い・読めない・形が違う → 401（開けない）。
// 例外：管理画面の API（/api/admin/...）に Bearer を付けた要求だけは通す。画面の fetch が Authorization を
//       Bearer で上書きするため（app/web/src/api.ts）。中身の検証は API 側（app/api/src/auth.ts：Cognito の署名・期限・グループ）。
// 下の cf.kvs の引数（KVS_ID の印）は Terraform（templatefile）が KVS の ID に置き換える。試験（ops/test/edge-auth-test.mjs）は偽物を差す。
import cf from 'cloudfront';
import crypto from 'crypto';

const kvs = cf.kvs('${KVS_ID}');
const contest = ${CONTEST_TIMES};
const customerPosts = [
  '/api/reservations',
  '/api/reservations/lookup',
  '/api/reservations/cancel',
  '/api/reviews',
  '/api/inquiries',
];

function deny() {
  return {
    statusCode: 401,
    statusDescription: 'Unauthorized',
    headers: {
      'www-authenticate': { value: 'Basic realm="TRAVEL-PULSE", charset="UTF-8"' },
      'cache-control': { value: 'no-store' },
      'content-type': { value: 'text/plain; charset=utf-8' },
    },
    body: 'Unauthorized',
  };
}

// 参加者の公開入口の通信をエッジで止める。運営の ALB 直経路と稼働タスクには適用しない。
function operationsLocked(now) {
  return contest !== null && !(
    now >= Date.parse(contest.start) && now < Date.parse(contest.end) &&
    contest.nightLocks.every((night) => now < Date.parse(night.start) || now >= Date.parse(night.end))
  );
}

function maintenance() {
  return {
    statusCode: 403,
    statusDescription: 'Contest maintenance',
    headers: {
      'cache-control': { value: 'no-store' },
      'content-type': { value: 'text/plain; charset=utf-8' },
    },
    body: 'Contest maintenance',
  };
}

async function handler(event) {
  const req = event.request;
  const h = req.headers.authorization;
  const auth = h && typeof h.value === 'string' ? h.value : '';

  const isAdmin = req.uri === '/api/admin' || req.uri.indexOf('/api/admin/') === 0;
  const isReadOnly = req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS';
  const isCustomerPost = req.method === 'POST' && customerPosts.indexOf(req.uri) !== -1;
  if (operationsLocked(Date.now()) && (isAdmin || (!isReadOnly && !isCustomerPost) || /^Bearer /i.test(auth))) return maintenance();
  if (/^Bearer [^\s]+$/.test(auth) && isAdmin) return req;

  const m = /^Basic ([A-Za-z0-9+/]+={0,2})$/.exec(auth);
  if (!m) return deny();
  let pair;
  try {
    pair = Buffer.from(m[1], 'base64').toString('utf8');
  } catch (e) {
    return deny();
  }
  if (pair.indexOf(':') < 1) return deny();

  let want;
  try {
    want = await kvs.get('cred');
  } catch (e) {
    return deny(); // 値が無い・読めない＝開けない
  }
  if (typeof want !== 'string' || !/^[0-9a-f]{64}$/.test(want)) return deny();

  const got = crypto.createHash('sha256').update(pair).digest('hex');
  let diff = 0;
  for (let i = 0; i < 64; i++) diff |= got.charCodeAt(i) ^ want.charCodeAt(i);
  if (diff !== 0) return deny();

  // アプリへは Basic を渡さない（API の管理の関門が Basic を Bearer と取り違えないように・ログにも残さない）
  delete req.headers.authorization;
  return req;
}
