import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import './styles-customer.css';
import './styles-catalog.css';
import './styles-admin.css';
import { Home } from './pages/Home';
import { Results } from './pages/Results';
import { HotelPage } from './pages/Hotel';
import { Book } from './pages/Book';
import { Lookup } from './pages/Lookup';
import { Sale } from './pages/Sale';
import { AreaPage, Areas } from './pages/Areas';
import { Company, Help, Privacy, Terms } from './pages/Help';
import { regions } from './content/areas';
import { useFavorites } from './content/favorites';
import { ReviewNew } from './pages/ReviewNew';
import { Contact } from './pages/Contact';
import { Favorites } from './pages/Favorites';
import { Admin } from './admin/Admin';
import { Brand } from './Brand';
import { ErrorBoundary } from './components/ErrorBoundary';
import { SaleTopBanner } from './components/sale';
import { installImageFallback } from './components/imageFallback';
import { Link, useLocation, usePath } from './router';

function App() {
  const path = usePath();
  // 管理画面は専用の枠（ログイン状態で上のメニューが変わる）を Admin 側で持つ
  if (path === '/admin' || path.startsWith('/admin/')) {
    return <Admin page={path.split('/')[2] || 'dashboard'} />;
  }
  return <PublicLayout path={path} />;
}

function PublicLayout({ path }: { path: string }) {
  const fav = useFavorites();
  const search = useLocation().query.toString(); // 戻る・進むで条件だけ変わったときも受け皿を戻す
  const nav = (href: string, label: string, also: string[] = []) => {
    const on = path === href || also.some((p) => path.startsWith(p));
    return <Link href={href} className={on ? 'active' : undefined} aria-current={on ? 'page' : undefined}>{label}</Link>;
  };
  return (
    <div className="site">
      <SaleTopBanner path={path} />
      <header className="site-header">
        <div className="container site-header__inner">
          <Brand href="/" />
          <nav className="site-nav" aria-label="メインメニュー">
            {nav('/', 'ホテルを探す', ['/search', '/hotels/', '/book'])}
            {nav('/areas', 'エリアから探す', ['/areas/'])}
            {nav('/sale', 'タイムセール')}
            {nav('/lookup', '予約の確認・キャンセル')}
            {nav('/help', 'ヘルプ', ['/contact'])}
            <Link href="/favorites" className={`site-nav__fav ${path === '/favorites' ? 'active' : ''}`} aria-current={path === '/favorites' ? 'page' : undefined}
              aria-label={`お気に入り（${fav.list.length}件）`}>♡ お気に入り{fav.list.length > 0 && <span className="site-nav__count">{fav.list.length}</span>}</Link>
          </nav>
        </div>
      </header>
      <main key={path}>
        <ErrorBoundary home="/" homeLabel="トップへ戻る" resetKey={search}><PublicPage path={path} /></ErrorBoundary>
      </main>
      <footer className="site-footer">
        <div className="container site-footer__grid">
          <div className="site-footer__brand">
            <span className="brand-text">MothCom Travel.com</span>
            <span>全国の宿を、比べて選んで、すぐ予約。</span>
          </div>
          <nav aria-label="エリア">
            <h2>エリアから探す</h2>
            <ul>{regions().map((r) => <li key={r.slug}><Link href={`/areas/${r.slug}`}>{r.name}</Link></li>)}</ul>
          </nav>
          <nav aria-label="サポート">
            <h2>サポート</h2>
            <ul>
              <li><Link href="/help">ヘルプ・よくある質問</Link></li>
              <li><Link href="/contact">お問い合わせ</Link></li>
              <li><Link href="/reviews/new">口コミを書く</Link></li>
              <li><Link href="/lookup">予約の確認・キャンセル</Link></li>
              <li><Link href="/sale">タイムセール</Link></li>
            </ul>
          </nav>
          <nav aria-label="会社情報">
            <h2>MothCom Travel.com について</h2>
            <ul>
              <li><Link href="/company">運営会社</Link></li>
              <li><Link href="/terms">利用規約</Link></li>
              <li><Link href="/privacy">プライバシーポリシー</Link></li>
            </ul>
          </nav>
        </div>
        <div className="container site-footer__note">このサイトは社内テックコンテスト用のデモです。ホテル・口コミ・会社はすべて架空で、実際の予約・決済は行われません。</div>
      </footer>
    </div>
  );
}

function PublicPage({ path }: { path: string }) {
  if (path === '/') return <Home />;
  if (path === '/search') return <Results />;
  if (path === '/book') return <Book />;
  if (path === '/sale') return <Sale />;
  if (path === '/lookup') return <Lookup />;
  if (path === '/areas') return <Areas />;
  if (path === '/help') return <Help />;
  if (path === '/terms') return <Terms />;
  if (path === '/privacy') return <Privacy />;
  if (path === '/company') return <Company />;
  if (path === '/reviews/new') return <ReviewNew />;
  if (path === '/contact') return <Contact />;
  if (path === '/favorites') return <Favorites />;
  const a = /^\/areas\/([a-z0-9-]+)$/.exec(path);
  if (a) return <AreaPage slug={a[1]!} />;
  const m = /^\/hotels\/([A-Z0-9-]+)$/.exec(path);
  if (m) return <HotelPage code={m[1]!} />;
  return <NotFound />;
}

function NotFound() {
  return (
    <section className="container page empty">
      <h1 className="page-title">ページが見つかりません</h1>
      <p className="muted">URL が変わったか、削除された可能性があります。</p>
      <Link className="btn" href="/">トップへ戻る</Link>
    </section>
  );
}

installImageFallback();
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {/* 最後の受け皿：ヘッダー・フッター・管理画面のサイドバー等、ページの外側が壊れても真っ白にしない */}
    <ErrorBoundary home={location.pathname.startsWith('/admin') ? '/admin' : '/'} homeLabel={location.pathname.startsWith('/admin') ? 'ダッシュボードへ' : 'トップへ戻る'}>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
