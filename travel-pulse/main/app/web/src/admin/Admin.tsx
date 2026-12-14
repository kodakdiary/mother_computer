// 管理画面の枠：左のメニュー（ホテルの切り替え・ログイン中のユーザー）＋本文
import { ErrorBoundary } from '../components/ErrorBoundary';
import { useEffect, useState, type ReactNode } from 'react';
import { adminToken, api, ApiError } from '../api';
import { Brand } from '../Brand';
import { Icon } from '../components/ui';
import { Link } from '../router';
import { signOut } from './cognito';
import { Dashboard } from './Dashboard';
import { useAdminMe, useHotelsLoad } from './hotels';
import { Inventory } from './Inventory';
import { AdminReviews } from './AdminReviews';
import { Inbox } from './Inbox';
import { Messages } from './Messages';
import { AuthLayout, Login, useAuthConfig } from './Login';
import { Reservations } from './Reservations';
import { AdminHotelProvider, ToastProvider, useAdminHotel } from './shared';

const PAGES = [
  { key: 'dashboard', label: '経営ダッシュボード', icon: 'calendar' },
  { key: 'reservations', label: '予約一覧', icon: 'people' },
  { key: 'inventory', label: '在庫・料金', icon: 'bed' },
  { key: 'reviews', label: '口コミ', icon: 'pen' },
  { key: 'inquiries', label: 'お問い合わせ', icon: 'mail' },
  { key: 'messages', label: '施設からの連絡', icon: 'mail' }, // 事業者のログインでは「本部への連絡」
] as const;

// ログイン中のユーザー名（Cognito のトークンに入っている名前。dev は固定）
function currentUser(mode: string | undefined): string {
  if (mode === undefined) return ''; // ログイン方式を読み込む前は何も出さない
  if (mode !== 'cognito') return '開発用ユーザー';
  try {
    const b64 = adminToken.get().split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/');
    // atob はバイト列を返すので、日本語の名前は UTF-8 として読み直す
    const payload = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))));
    return String(payload.username ?? 'スタッフ');
  } catch {
    return 'スタッフ';
  }
}

export function Admin({ page }: { page: string }) {
  const [authed, setAuthed] = useState(adminToken.get() !== '');
  const cfg = useAuthConfig();
  // 未対応のお問い合わせの件数（左メニューに出す）。画面を移るたびに数え直す
  const [openCount, setOpenCount] = useState<number | null>(null);
  // 未対応の施設からの連絡の件数（同じく左メニューに出す）
  const [msgCount, setMsgCount] = useState<number | null>(null);
  useEffect(() => {
    if (!authed) return;
    api<{ counts: { open: number } }>('/api/admin/inquiries?status=open&limit=1', { admin: true })
      .then((r) => setOpenCount(r.counts.open)).catch(() => {});
    api<{ counts: { open: number } }>('/api/admin/messages?status=open&limit=1', { admin: true })
      .then((r) => setMsgCount(r.counts.open)).catch(() => {});
  }, [authed, page]);
  if (!authed) {
    return (
      <AuthLayout>
        {cfg === 'error' && <p className="error">ログイン方式を読み込めませんでした。再読み込みしてください</p>}
        {cfg === null && <p className="muted" style={{ textAlign: 'center' }}>読み込み中…</p>}
        {cfg && cfg !== 'error' && <Login cfg={cfg} onDone={() => setAuthed(true)} />}
      </AuthLayout>
    );
  }
  const logout = () => {
    const t = adminToken.get();
    adminToken.clear();
    setAuthed(false);
    if (cfg && cfg !== 'error' && cfg.mode === 'cognito' && t) void signOut(cfg, t);
  };
  const onAuthError = (e: unknown) => { if (e instanceof ApiError && e.status === 401) logout(); };
  const user = currentUser(cfg && cfg !== 'error' ? cfg.mode : undefined);

  return (
    <AdminHotelProvider>
      <ToastProvider>
        <div className="admin">
          <Sidebar page={page} user={user} onLogout={logout} openCount={openCount} msgCount={msgCount} />
          <main className="admin-main" key={page}>
            <PageBoundary>
            {page === 'dashboard' && <Dashboard onAuthError={onAuthError} />}
            {page === 'reservations' && <Reservations onAuthError={onAuthError} />}
            {page === 'inventory' && <Inventory onAuthError={onAuthError} />}
            {page === 'reviews' && <AdminReviews onAuthError={onAuthError} />}
            {page === 'inquiries' && <Inbox onAuthError={onAuthError} onCount={setOpenCount} />}
            {page === 'messages' && <Messages onAuthError={onAuthError} onCount={setMsgCount} />}
            {!PAGES.some((p) => p.key === page) && (
              <section className="empty">
                <h1>ページが見つかりません</h1>
                <Link className="btn" href="/admin/dashboard">ダッシュボードへ</Link>
              </section>
            )}
            </PageBoundary>
          </main>
        </div>
      </ToastProvider>
    </AdminHotelProvider>
  );
}

function Sidebar({ page, user, onLogout, openCount, msgCount }: { page: string; user: string; onLogout: () => void; openCount: number | null; msgCount: number | null }) {
  const { hotels, failed: hotelsFailed } = useHotelsLoad();
  const me = useAdminMe();
  const partner = me && me !== 'error' && me.role === 'partner' ? me.operator : null;
  const { hotel, setHotel } = useAdminHotel();
  const [open, setOpen] = useState(false); // スマホではメニューを開閉
  useEffect(() => setOpen(false), [page]);
  // 覚えていたホテルが無くなっていたら（見られない施設なら）先頭に戻す。表示は1施設ずつ
  useEffect(() => { if (hotels.length && !hotels.some((h) => h.code === hotel)) setHotel(hotels[0]!.code); }, [hotels]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <aside className={`sidebar ${open ? 'is-open' : ''}`}>
      <div className="sidebar__top">
        <Brand href="/admin/dashboard" sub={partner ? '掲載施設向け' : '管理'} />
        <button className="sidebar__toggle btn-ghost" onClick={() => setOpen(!open)} aria-expanded={open} aria-label="メニュー">{open ? '閉じる' : 'メニュー'}</button>
      </div>
      <div className="sidebar__body">
        <label className="sidebar__hotel">
          <span>{partner ? `表示中の施設（${partner}）` : '表示中のホテル'}</span>
          <select value={hotel} onChange={(e) => setHotel(e.target.value)}>
            {/* 一覧が読めるまでは今の値の仮の行だけ */}
            {hotels.length === 0 ? <option value={hotel}>{hotelsFailed ? '読み込めませんでした' : '読み込み中…'}</option>
              : hotels.map((h) => <option key={h.code} value={h.code}>{h.name}</option>)}
          </select>
        </label>
        <nav className="sidebar__nav" aria-label="管理メニュー">
          {PAGES.map((p) => (
            <Link key={p.key} href={`/admin/${p.key}`} className={page === p.key ? 'active' : undefined} aria-current={page === p.key ? 'page' : undefined}>
              <Icon name={p.icon} size={18} />{p.key === 'messages' && partner ? '本部への連絡' : p.label}
              {p.key === 'inquiries' && !!openCount && <span className="sidebar__badge" aria-label={`未対応 ${openCount}件`}>{openCount}</span>}
              {p.key === 'messages' && !!msgCount && <span className="sidebar__badge" aria-label={`未対応 ${msgCount}件`}>{msgCount}</span>}
            </Link>
          ))}
        </nav>
        <div className="sidebar__foot">
          <a href="/" target="_blank" rel="noopener" className="sidebar__site"><Icon name="arrow" size={14} />お客様サイトを開く</a>
          <div className="sidebar__user">
            <span className="sidebar__avatar" aria-hidden="true">{user ? Array.from(user)[0]!.toUpperCase() : ''}</span>
            <span className="sidebar__name">{user}</span>
            <button className="btn-ghost" onClick={onLogout}>ログアウト</button>
          </div>
        </div>
      </div>
    </aside>
  );
}

// ページの受け皿。ホテルを切り替えたら、壊れた表示から戻す（ページの中身は作り直さない＝入力中の状態は残る）
function PageBoundary({ children }: { children: ReactNode }) {
  const { hotel } = useAdminHotel();
  return <ErrorBoundary home="/admin" homeLabel="ダッシュボードへ" resetKey={hotel}>{children}</ErrorBoundary>;
}
