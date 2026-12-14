// 管理画面のログイン確認。dev＝固定トークン（ローカル用）／cognito＝Cognito のアクセストークン（AWS 用）
import { timingSafeEqual } from 'node:crypto';
import { CognitoJwtVerifier } from 'aws-jwt-verify';
import {
  JwtExpiredError,
  JwtInvalidClaimError,
  JwtInvalidSignatureError,
  JwtNotBeforeError,
  JwtParseError,
  JwtWithoutValidKidError,
  KidNotFoundInJwksError,
  FailedAssertionError,
} from 'aws-jwt-verify/error';
import type { Config } from './config.ts';
import { AppError } from './errors.ts';
import { HQ, type Principal } from './authz.ts';

// 管理画面に入れるのはこのグループに入っている人だけ（プールに別の利用者が増えても管理者にならない）
export const ADMIN_GROUP = 'staff';
// ホテル事業者（事業者別の管理画面が on のときだけ入れる）。所属は op-<事業者コード> のグループで表す（例 op-VELTORIA）
export const PARTNER_GROUP = 'partner';
export const OPERATOR_GROUP_PREFIX = 'op-';

// 戻り値はログインした人（本部か事業者か）。テストの差し替えで何も返さないときは本部とみなす
export type AdminCheck = (token: string) => Promise<Principal | void>;
type Log = { error: (obj: object, msg: string) => void };

const TOKEN_PROBLEMS = [
  JwtParseError, JwtExpiredError, JwtNotBeforeError, JwtInvalidSignatureError, JwtInvalidClaimError,
  JwtWithoutValidKidError, KidNotFoundInJwksError, FailedAssertionError,
];
const isTokenProblem = (err: unknown) => TOKEN_PROBLEMS.some((C) => err instanceof C);

const unauthorized = () => new AppError(401, 'unauthorized', 'ログインが必要です');

// Cognito のグループから「本部か、どの事業者か」を決める。staff が付いていれば本部。partner なら op- のグループがちょうど1つ要る
export function principalFromGroups(groups: unknown): Principal | null {
  const g = Array.isArray(groups) ? groups.filter((x): x is string => typeof x === 'string') : [];
  if (g.includes(ADMIN_GROUP)) return HQ;
  if (!g.includes(PARTNER_GROUP)) return null;
  const ops = g.filter((x) => x.startsWith(OPERATOR_GROUP_PREFIX)).map((x) => x.slice(OPERATOR_GROUP_PREFIX.length)).filter(Boolean);
  return ops.length === 1 ? { role: 'partner', operator: ops[0]! } : null;
}

export function createCognitoVerifier(userPoolId: string, clientId: string | string[], groups: string | string[] = ADMIN_GROUP) {
  return CognitoJwtVerifier.create({
    userPoolId,
    clientId,
    tokenUse: 'access', // ID トークンは受け付けない（API の認可にはアクセストークンを使う）
    groups,
  });
}

type Verifier = Pick<ReturnType<typeof createCognitoVerifier>, 'verify'>;

export function createAdminCheck(config: Config, log: Log, verifier?: Verifier): AdminCheck {
  const same = (a: Buffer, b: Buffer) => a.length > 0 && b.length > 0 && a.length === b.length && timingSafeEqual(a, b);
  if (config.authMode === 'dev') {
    const expected = Buffer.from(config.adminDevToken ?? '');
    // 手元（dev）の事業者用の固定トークン。事業者別の機能が on のときだけ使える
    const partners = config.partnerPortal ? Object.entries(config.devPartnerTokens ?? {}).map(([op, t]) => [op, Buffer.from(t)] as const) : [];
    return async (token) => {
      const a = Buffer.from(token);
      if (same(a, expected)) return HQ;
      for (const [op, t] of partners) if (same(a, t)) return { role: 'partner', operator: op };
      throw unauthorized();
    };
  }
  // off（既定）のときは今までどおり staff だけを受け付ける。on のときは partner も受け付ける
  const v = verifier ?? createCognitoVerifier(config.cognitoUserPoolId!, [config.cognitoClientId!, ...(config.cognitoExtraClientIds ?? [])], config.partnerPortal ? [ADMIN_GROUP, PARTNER_GROUP] : ADMIN_GROUP);
  return async (token) => {
    if (!token) throw unauthorized();
    let payload: unknown;
    try {
      // 署名・発行元・有効期限・用途・クライアント・グループをまとめて確かめる。理由は返さない
      payload = await v.verify(token);
    } catch (err) {
      // トークンの中身が原因（偽造・期限切れ・別アプリ向け等）は利用者側なので記録しない。
      // それ以外（鍵が取れない・鍵の一覧がおかしい等）はこちらの障害なので記録する（記録しないと「全員ログインできない」原因が見えない）
      if (!isTokenProblem(err)) log.error({ err }, 'cognito verify failed');
      throw unauthorized();
    }
    const groups = (payload as Record<string, unknown> | undefined)?.['cognito:groups'];
    const p = config.partnerPortal ? principalFromGroups(groups) : HQ;
    if (!p) throw new AppError(403, 'forbidden', 'この管理画面を使う権限がありません');
    return p;
  };
}
