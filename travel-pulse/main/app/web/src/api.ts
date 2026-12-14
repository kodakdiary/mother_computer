import { refresh } from './admin/cognito';

// API 呼び出しの共通部分。エラーはサーバーが返した日本語メッセージをそのまま使う
export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const OFFLINE_MESSAGE = '通信できませんでした。インターネットの接続を確かめて、もう一度お試しください。';
export const UNAVAILABLE_MESSAGE = 'ただいまサービスを利用できません。しばらくしてからもう一度お試しください。';

const ADMIN_KEY = 'tp-admin-token';
const REFRESH_KEY = 'tp-admin-refresh';
// 更新のトークン（Cognito のログインのときだけ）。アクセストークンは短い（10分）ので、切れる前にこれで取り直す
interface RefreshInfo { region: string; clientId: string; token: string }
export const adminToken = {
  get: () => sessionStorage.getItem(ADMIN_KEY) ?? '',
  set: (t: string) => sessionStorage.setItem(ADMIN_KEY, t),
  setRefresh: (r: RefreshInfo) => sessionStorage.setItem(REFRESH_KEY, JSON.stringify(r)),
  clear: () => { sessionStorage.removeItem(ADMIN_KEY); sessionStorage.removeItem(REFRESH_KEY); },
};

// アクセストークンの期限（秒）。読めなければ null（dev の固定トークンなど）
function expiresAt(token: string): number | null {
  try {
    const b64 = token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/');
    const exp = (JSON.parse(atob(b64)) as { exp?: unknown }).exp;
    return typeof exp === 'number' ? exp : null;
  } catch {
    return null;
  }
}

// 更新のトークンでアクセストークンを取り直す（同時に何本呼ばれても1回だけ）。できなければ false（呼び出し側は 401 のまま＝ログイン画面へ）
let refreshing: Promise<boolean> | null = null;
export function refreshAdminToken(): Promise<boolean> {
  if (refreshing) return refreshing;
  const p = (async () => {
    try {
      const raw = sessionStorage.getItem(REFRESH_KEY);
      if (!raw) return false;
      const info = JSON.parse(raw) as RefreshInfo;
      adminToken.set(await refresh({ mode: 'cognito', region: info.region, clientId: info.clientId }, info.token));
      return true;
    } catch {
      sessionStorage.removeItem(REFRESH_KEY); // 断られた（止められた・サインアウトされた・期限切れ）。何度も試さない
      return false;
    }
  })();
  // 終わったら空ける（中の finally で空けると、待たずに終わったときに空けた後で入れてしまい、ずっと古い結果を返す）
  refreshing = p.finally(() => { if (refreshing === q) refreshing = null; });
  const q = refreshing;
  return q;
}
// 期限の1分前になったら、送る前に取り直す
const REFRESH_BEFORE_SEC = 60;

export async function api<T>(path: string, init: RequestInit & { admin?: boolean; json?: unknown } = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.json !== undefined) headers.set('content-type', 'application/json');
  if (init.admin) {
    const exp = expiresAt(adminToken.get());
    if (exp !== null && exp - Date.now() / 1000 < REFRESH_BEFORE_SEC) await refreshAdminToken();
    headers.set('authorization', `Bearer ${adminToken.get()}`);
  }
  const send = async () => {
    try {
      return await fetch(path, { ...init, headers, body: init.json !== undefined ? JSON.stringify(init.json) : init.body });
    } catch {
      // 回線が切れている・サーバーに届かない。ブラウザの英語のメッセージ（Failed to fetch）をそのまま出さない
      throw new ApiError(0, 'network', OFFLINE_MESSAGE);
    }
  };
  let res = await send();
  // 期限切れ（時計のずれ等で先に切れた）なら1回だけ取り直して送り直す。取り直せなければ 401 のまま（画面がログインに戻す）
  if (res.status === 401 && init.admin && (await refreshAdminToken())) {
    headers.set('authorization', `Bearer ${adminToken.get()}`);
    res = await send();
  }
  let parsed = true;
  const body: unknown = await res.json().catch(() => { parsed = false; return {}; });
  // 成功の番号なのに JSON でない（ホテルの Wi-Fi のログイン画面・経路の設定ミスで index.html が返った等）。
  // 空の {} を正常な結果として渡すと、画面が英語の内部エラーを出したり、管理画面が真っ白になる（④敵対的レビュー）
  if (res.ok && !parsed) throw new ApiError(res.status, 'unavailable', UNAVAILABLE_MESSAGE);
  if (!res.ok) {
    const e = (body as { error?: { code?: string; message?: string } }).error;
    // サーバーの日本語メッセージが無い 5xx（API が止まっていて手前の nginx/ALB が返した等）は、止まっている旨の案内にする
    const fallback = res.status >= 500 ? UNAVAILABLE_MESSAGE : `通信に失敗しました（${res.status}）`;
    throw new ApiError(res.status, e?.code ?? (res.status >= 500 ? 'unavailable' : 'error'), e?.message ?? fallback);
  }
  return body as T;
}

// 二重送信を見分ける使い捨ての番号（32桁の16進）。crypto.randomUUID は HTTPS か localhost でしか使えず、
// HTTP の AWS 環境では予約画面が「表示できませんでした」になった（11/30。手元は 127.0.0.1 なので気づけなかった）。
// getRandomValues は HTTP でも使える。HTTPS でしか使えない機能は scripts/secure-context-check.cjs がビルドで止める
export function newRequestKey(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

export const yen = (n: number) => `¥${n.toLocaleString('ja-JP')}`;

export function todayJst(): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date());
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

export interface Reservation {
  code: string;
  hotelCode: string;
  hotelName: string;
  roomTypeName: string;
  checkIn: string;
  checkOut: string;
  nights: number;
  guests: number;
  guestName: string;
  email: string;
  phone: string;
  totalAmount: number;
  status: 'confirmed' | 'checked_in' | 'cancelled';
  campaignCode: string | null;
  createdAt: string;
}

export const STATUS_LABEL: Record<Reservation['status'], string> = {
  confirmed: '予約確定',
  checked_in: 'チェックイン済み',
  cancelled: 'キャンセル',
};
