// 画面の切り替え（普通の URL：/、/sale、/admin/... を使う。部品は増やさない）
// 以前の「#/admin」形式の URL で来た人も、同じ画面に案内する
import { useEffect, useState, type AnchorHTMLAttributes } from 'react';

const EVENT = 'tp:navigate';

function current(): string {
  // 旧形式（#/...）を新形式へ置き換える
  if (location.hash.startsWith('#/')) {
    history.replaceState(null, '', location.hash.slice(1));
  }
  return location.pathname.replace(/\/+$/, '') || '/';
}

// path には ?以降（検索条件）を含めてよい
export function navigate(path: string, opts: { replace?: boolean } = {}) {
  if (path === location.pathname + location.search) return;
  if (opts.replace) history.replaceState(null, '', path);
  else history.pushState(null, '', path);
  dispatchEvent(new Event(EVENT));
  scrollTo(0, 0);
}

export function usePath(): string {
  return useLocation().path;
}

// 画面の場所と検索条件（?checkIn=...）。条件が変わっても再描画される
export function useLocation(): { path: string; query: URLSearchParams } {
  const read = () => ({ path: current(), search: location.search });
  const [loc, setLoc] = useState(read);
  useEffect(() => {
    const on = () => setLoc(read());
    addEventListener('popstate', on);
    addEventListener(EVENT, on);
    return () => {
      removeEventListener('popstate', on);
      removeEventListener(EVENT, on);
    };
  }, []);
  return { path: loc.path, query: new URLSearchParams(loc.search) };
}

// 画面内リンク。新しいタブで開く操作（Ctrl/⌘+クリック等）はブラウザに任せる
export function Link({ href, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  return (
    <a
      href={href}
      onClick={(e) => {
        onClick?.(e);
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        navigate(href);
      }}
      {...rest}
    />
  );
}
