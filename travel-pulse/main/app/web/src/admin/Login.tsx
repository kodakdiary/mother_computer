// 管理画面のログイン（dev＝固定トークン／cognito＝Cognito）。画面中央のカードで表示
import { useEffect, useState } from 'react';
import { adminToken, api, ApiError } from '../api';
import { Brand } from '../Brand';
import { type AuthConfig, CognitoError, login, type LoginResult, setNewPassword as respondNewPassword, signOut } from './cognito';

export function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="auth">
      <div className="auth-card">
        <Brand href="/admin" sub="管理" />
        {children}
      </div>
    </div>
  );
}

// ログイン方式（dev＝固定トークン／cognito）はサーバーに聞く。同じ画面を全環境で使うため
// 読めないときに dev へ倒さない（AWS で使えない画面を出して混乱させない）
export function useAuthConfig(): AuthConfig | 'error' | null {
  const [cfg, setCfg] = useState<AuthConfig | 'error' | null>(null);
  useEffect(() => {
    api<AuthConfig>('/api/auth-config').then(setCfg).catch(() => setCfg('error'));
  }, []);
  return cfg;
}

export function Login({ cfg, onDone }: { cfg: AuthConfig; onDone: () => void }) {
  return cfg.mode === 'cognito' ? <CognitoLogin cfg={cfg} onDone={onDone} /> : <DevLogin onDone={onDone} />;
}

function DevLogin({ onDone }: { onDone: () => void }) {
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    adminToken.set(token);
    try {
      await api('/api/admin/me', { admin: true }); // 本部でも事業者でも通る確かめ（特定のホテルに頼らない）
      onDone();
    } catch (err) {
      adminToken.clear();
      setError((err as Error).message);
    }
  }
  return (
    <>
      <h1>スタッフログイン</h1>
      <form className="stack" onSubmit={submit}>
        <label>管理者トークン（開発用）<input type="password" value={token} onChange={(e) => setToken(e.target.value)} required autoComplete="off" /></label>
        {error && <p className="error">{error}</p>}
        <button type="submit" className="btn-block">ログイン</button>
      </form>
      <p className="auth-foot">ローカル開発用のログインです。AWS では Cognito のログインになります。</p>
    </>
  );
}

function CognitoLogin({ cfg, onDone }: { cfg: AuthConfig; onDone: () => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [challenge, setChallenge] = useState<{ session: string; username: string } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function finish(r: LoginResult) {
    if (r.kind === 'new_password') {
      setChallenge({ session: r.session, username: r.username });
      setPassword('');
      return;
    }
    adminToken.set(r.accessToken);
    if (r.refreshToken && cfg.region && cfg.clientId) adminToken.setRefresh({ region: cfg.region, clientId: cfg.clientId, token: r.refreshToken });
    try {
      // 管理者グループに入っているかはサーバーが確かめる
      await api('/api/admin/me', { admin: true }); // 本部でも事業者でも通る確かめ（特定のホテルに頼らない）
      onDone();
    } catch (err) {
      adminToken.clear();
      void signOut(cfg, r.accessToken);
      setError(err instanceof ApiError && err.status === 401 ? 'このユーザーには管理画面の権限がありません' : (err as Error).message);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setBusy(true);
    try {
      await finish(challenge
        ? await respondNewPassword(cfg, challenge.username, challenge.session, newPassword)
        : await login(cfg, username, password));
    } catch (err) {
      const type = err instanceof CognitoError ? err.type : '';
      setError(err instanceof CognitoError ? err.message : 'ログインに失敗しました');
      if (challenge && type !== 'InvalidPasswordException') {
        // 仮パスワード変更の途中の失敗は最初からやり直す（Session は約3分で切れ、使い回せない）
        if (type === 'NotAuthorizedException') setError('時間切れです。最初からログインし直してください');
        setChallenge(null);
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <h1>{challenge ? '新しいパスワードの設定' : 'スタッフログイン'}</h1>
      <p className="auth-lead">
        {challenge ? '初回ログインです。ご自身のパスワードを決めてください。' : 'ホテルスタッフ専用の管理画面です。'}
      </p>
      <form className="stack" onSubmit={submit}>
        {challenge ? (
          <>
            {/* ブラウザがパスワードを保存するとき、ユーザー名も一緒に覚えられるようにする */}
            <label>ユーザー名<input value={challenge.username} readOnly autoComplete="username" /></label>
            <label>新しいパスワード<input type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} required minLength={12} autoComplete="new-password" autoFocus /></label>
            <p className="muted" style={{ margin: 0 }}>12文字以上で、英大文字・英小文字・数字・記号をそれぞれ1つ以上含めてください。</p>
          </>
        ) : (
          <>
            <label>ユーザー名<input value={username} onChange={(e) => setUsername(e.target.value)} required autoComplete="username" autoFocus /></label>
            <label>パスワード<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="current-password" /></label>
          </>
        )}
        {error && <p className="error">{error}</p>}
        <button type="submit" className="btn-block" disabled={busy}>{busy ? '確認中…' : challenge ? 'パスワードを設定してログイン' : 'ログイン'}</button>
      </form>
      <p className="auth-foot">パスワードを忘れた場合は、運営にお問い合わせください。</p>
    </>
  );
}
