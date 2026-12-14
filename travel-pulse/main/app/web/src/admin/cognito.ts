// Cognito へのログイン（ブラウザから Cognito に直接問い合わせる。部品は使わず fetch だけ）
// Hosted UI を使わない理由：戻り先 URL に HTTPS が必須で、AWS 環境はまだ HTTP のため（HTTPS 化は要決定）
// パスワードは Cognito にだけ送る（TLS）。この API サーバーには届かない

export interface AuthConfig {
  mode: 'dev' | 'cognito';
  region?: string;
  clientId?: string;
}

export type LoginResult =
  | { kind: 'ok'; accessToken: string; refreshToken?: string }
  | { kind: 'new_password'; session: string; username: string };

export class CognitoError extends Error {
  type: string;
  constructor(type: string, message: string) {
    super(message);
    this.type = type;
  }
}

const MESSAGES: Record<string, string> = {
  NotAuthorizedException: 'ユーザー名かパスワードが違います',
  UserNotFoundException: 'ユーザー名かパスワードが違います',
  PasswordResetRequiredException: 'パスワードの再設定が必要です。運営に連絡してください',
  UserNotConfirmedException: 'このユーザーはまだ有効になっていません。運営に連絡してください',
  InvalidPasswordException: 'パスワードが条件を満たしていません（12文字以上・大文字・小文字・数字・記号を含む）',
  TooManyRequestsException: '試行が多すぎます。少し待ってからお試しください',
  LimitExceededException: '試行が多すぎます。少し待ってからお試しください',
};

async function call<T>(cfg: AuthConfig, target: string, body: unknown): Promise<T> {
  const res = await fetch(`https://cognito-idp.${cfg.region}.amazonaws.com/`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': `AWSCognitoIdentityProviderService.${target}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000), // 応答が無いままボタンが押せなくなるのを防ぐ
  }).catch(() => {
    throw new CognitoError('network', 'ログインサーバーに接続できません。時間をおいてお試しください');
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const type = String((json as { __type?: string }).__type ?? '').split('#').pop() ?? '';
    throw new CognitoError(type, MESSAGES[type] ?? 'ログインに失敗しました');
  }
  return json as T;
}

interface AuthResponse {
  AuthenticationResult?: { AccessToken: string; RefreshToken?: string };
  ChallengeName?: string;
  Session?: string;
}

function toResult(r: AuthResponse, username: string): LoginResult {
  if (r.AuthenticationResult?.AccessToken) return { kind: 'ok', accessToken: r.AuthenticationResult.AccessToken, refreshToken: r.AuthenticationResult.RefreshToken };
  // 運営が作ったばかりのユーザーは、初回ログインで仮パスワードを自分のものに変える
  if (r.ChallengeName === 'NEW_PASSWORD_REQUIRED' && r.Session) return { kind: 'new_password', session: r.Session, username };
  throw new CognitoError('unsupported', `このログイン方法には対応していません（${r.ChallengeName ?? '不明'}）。運営に連絡してください`);
}

export async function login(cfg: AuthConfig, username: string, password: string): Promise<LoginResult> {
  const r = await call<AuthResponse>(cfg, 'InitiateAuth', {
    AuthFlow: 'USER_PASSWORD_AUTH',
    ClientId: cfg.clientId,
    AuthParameters: { USERNAME: username, PASSWORD: password },
  });
  return toResult(r, username);
}

export async function setNewPassword(cfg: AuthConfig, username: string, session: string, newPassword: string): Promise<LoginResult> {
  const r = await call<AuthResponse>(cfg, 'RespondToAuthChallenge', {
    ChallengeName: 'NEW_PASSWORD_REQUIRED',
    ClientId: cfg.clientId,
    Session: session,
    ChallengeResponses: { USERNAME: username, NEW_PASSWORD: newPassword },
  });
  return toResult(r, username);
}

// 更新のトークンで、新しいアクセストークンをもらう（ログインし直さずに続ける。api.ts が期限の前と 401 のときに呼ぶ）。
// 止められた・全端末でサインアウトされたユーザーの更新のトークンは Cognito が断る（NotAuthorizedException）→ 呼び出し側がログイン画面に戻す
export async function refresh(cfg: AuthConfig, refreshToken: string): Promise<string> {
  const r = await call<AuthResponse>(cfg, 'InitiateAuth', {
    AuthFlow: 'REFRESH_TOKEN_AUTH',
    ClientId: cfg.clientId,
    AuthParameters: { REFRESH_TOKEN: refreshToken },
  });
  const t = r.AuthenticationResult?.AccessToken;
  if (!t) throw new CognitoError('unsupported', 'ログインを続けられませんでした');
  return t;
}

// ログアウト時に Cognito 側のセッションも終わらせる（失敗しても手元のトークンは消す）。更新のトークンもここで使えなくなる。
// ただし API はトークンの署名と期限で確かめるので、盗まれたアクセストークンは期限（10分）までは使える
export async function signOut(cfg: AuthConfig, accessToken: string): Promise<void> {
  await call(cfg, 'GlobalSignOut', { AccessToken: accessToken }).catch(() => {});
}
