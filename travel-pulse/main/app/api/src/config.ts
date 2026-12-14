// 環境変数の読み込み。秘密情報はコードに書かず、ここで環境変数から受け取る。

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`環境変数 ${name} が未設定です`);
  return v;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`環境変数 ${name} は0以上の整数にしてください`);
  return n;
}

// DB の接続先。ローカルは DATABASE_URL をそのまま使う。
// AWS（ECS）では接続先と秘密を分けて受け取る：DB_HOST 等は環境変数、DB_PASSWORD は Secrets Manager から注入。
// DB_SSL_ROOT_CERT を指定すると証明書を検証して暗号化接続する（RDS は暗号化必須）
function databaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const u = new URL('postgres://placeholder');
  u.hostname = required('DB_HOST');
  u.port = String(int('DB_PORT', 5432));
  u.pathname = '/' + required('DB_NAME');
  u.username = encodeURIComponent(required('DB_USER'));
  u.password = encodeURIComponent(required('DB_PASSWORD'));
  const ca = process.env.DB_SSL_ROOT_CERT;
  if (ca) {
    u.searchParams.set('sslmode', 'verify-full');
    u.searchParams.set('sslrootcert', ca);
  }
  return u.toString();
}

export type AuthMode = 'dev' | 'cognito';

export interface Config {
  env: string;
  port: number;
  databaseUrl: string;
  redisUrl: string;
  sqsQueueUrl: string;
  sqsEndpoint: string | undefined;
  awsRegion: string;
  authMode: AuthMode;
  adminDevToken: string | undefined;
  cognitoUserPoolId: string | undefined;
  cognitoClientId: string | undefined;
  // 同じユーザープールの別のクライアント（画面以外の道具用）。そのトークンも受け付ける。画面には出さない（/api/auth-config は cognitoClientId だけ）
  cognitoExtraClientIds?: string[];
  lookupRateLimitPerMin: number;
  bookingRateLimitPerMin: number;
  feedbackRateLimitPerMin: number; // 口コミ投稿・お問い合わせ（IP ごと・1分）
  // ホテル事業者別の管理画面（12/4 A 案）。既定は off（本部の管理画面だけ＝今と同じ）
  partnerPortal?: boolean;
  // 手元（AUTH_MODE=dev）の事業者用の固定トークン（事業者コード→トークン）。DEV_PARTNER_TOKENS="VELTORIA:xxxx,MIORA:yyyy"
  devPartnerTokens?: Record<string, string>;
  trustProxyHops: number;
}

export function loadConfig(): Config {
  const env = process.env.NODE_ENV ?? 'development';
  const authMode = (process.env.AUTH_MODE ?? 'dev') as AuthMode;
  if (authMode !== 'dev' && authMode !== 'cognito') {
    throw new Error('AUTH_MODE は dev か cognito にしてください');
  }
  // 本番で開発用ログインが有効なまま起動する事故を止める
  if (env === 'production' && authMode === 'dev') {
    throw new Error('NODE_ENV=production では AUTH_MODE=dev を使えません');
  }
  const adminDevToken = process.env.ADMIN_DEV_TOKEN;
  if (authMode === 'dev' && (!adminDevToken || adminDevToken.length < 16)) {
    throw new Error('AUTH_MODE=dev には16文字以上の ADMIN_DEV_TOKEN が必要です');
  }
  const pp = process.env.PARTNER_PORTAL ?? 'off';
  if (pp !== 'on' && pp !== 'off') throw new Error('PARTNER_PORTAL は on か off にしてください');
  const devPartnerTokens: Record<string, string> = {};
  if (process.env.DEV_PARTNER_TOKENS) {
    if (authMode !== 'dev') throw new Error('DEV_PARTNER_TOKENS は AUTH_MODE=dev（手元）でだけ使えます');
    for (const pair of process.env.DEV_PARTNER_TOKENS.split(',')) {
      const [op, t] = pair.split(':');
      if (!op || !/^[A-Z0-9_-]+$/.test(op) || !t || t.length < 16) throw new Error('DEV_PARTNER_TOKENS は「事業者コード:16文字以上のトークン」をカンマ区切り');
      devPartnerTokens[op] = t;
    }
  }
  const cognitoUserPoolId = process.env.COGNITO_USER_POOL_ID || undefined;
  const cognitoClientId = process.env.COGNITO_CLIENT_ID || undefined;
  if (authMode === 'cognito') {
    if (!cognitoUserPoolId || !/^[a-z]{2}-[a-z]+-\d_[0-9A-Za-z]+$/.test(cognitoUserPoolId)) {
      throw new Error('AUTH_MODE=cognito には正しい COGNITO_USER_POOL_ID（例: ap-northeast-1_xxxx）が必要です');
    }
    if (!cognitoClientId || !/^[0-9a-z]+$/.test(cognitoClientId)) {
      throw new Error('AUTH_MODE=cognito には正しい COGNITO_CLIENT_ID が必要です');
    }
  }
  const cognitoExtraClientIds = (process.env.COGNITO_EXTRA_CLIENT_IDS ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (cognitoExtraClientIds.some((x) => !/^[0-9a-z]+$/.test(x))) throw new Error('COGNITO_EXTRA_CLIENT_IDS はクライアント ID のカンマ区切り');
  return {
    env,
    port: int('PORT', 3000),
    databaseUrl: databaseUrl(),
    redisUrl: required('REDIS_URL'),
    sqsQueueUrl: required('SQS_QUEUE_URL'),
    sqsEndpoint: process.env.SQS_ENDPOINT || undefined,
    awsRegion: process.env.AWS_REGION ?? 'ap-northeast-1',
    authMode,
    // cognito のときは固定トークンを持たない（残っていても使わせない）
    adminDevToken: authMode === 'dev' ? adminDevToken : undefined,
    cognitoUserPoolId,
    cognitoClientId,
    cognitoExtraClientIds,
    lookupRateLimitPerMin: int('LOOKUP_RATE_LIMIT_PER_MIN', 20),
    bookingRateLimitPerMin: int('BOOKING_RATE_LIMIT_PER_MIN', 0),
    feedbackRateLimitPerMin: int('FEEDBACK_RATE_LIMIT_PER_MIN', 5),
    partnerPortal: pp === 'on',
    devPartnerTokens,
    trustProxyHops: int('TRUST_PROXY_HOPS', 0),
  };
}
