// 管理画面の共通部品：選択中のホテル（全画面で共有）・確認ダイアログ・完了のお知らせ・見出し
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from '../components/ui';

// ---------- 選択中のホテル（画面を移っても同じホテルのまま。ブラウザにも覚えさせる） ----------
const KEY = 'tp-admin-hotel';
const HotelCtx = createContext<{ hotel: string; setHotel: (h: string) => void }>({ hotel: 'TP-TOKYO', setHotel: () => {} });

export function AdminHotelProvider({ children }: { children: ReactNode }) {
  const [hotel, setHotelState] = useState(() => {
    try { return localStorage.getItem(KEY) || 'TP-TOKYO'; } catch { return 'TP-TOKYO'; }
  });
  const setHotel = (h: string) => {
    setHotelState(h);
    try { localStorage.setItem(KEY, h); } catch { /* 保存できなくても動く */ }
  };
  return <HotelCtx.Provider value={{ hotel, setHotel }}>{children}</HotelCtx.Provider>;
}
export const useAdminHotel = () => useContext(HotelCtx);

// ---------- 完了のお知らせ（右下に数秒だけ出す） ----------
type Toast = { id: number; text: string; kind: 'ok' | 'error' };
const ToastCtx = createContext<(text: string, kind?: Toast['kind']) => void>(() => {});
export function ToastProvider({ children }: { children: ReactNode }) {
  const [list, setList] = useState<Toast[]>([]);
  const seq = useRef(0);
  const push = useCallback((text: string, kind: Toast['kind'] = 'ok') => {
    const id = ++seq.current;
    // 成功の通知は新しい2件だけ残す（続けて操作すると積み上がり、入力欄や保存ボタンを覆っていた）。失敗は消さない
    setList((l) => {
      const next = [...l, { id, text, kind }];
      const oks = next.filter((t) => t.kind === 'ok');
      return oks.length <= 2 ? next : next.filter((t) => t.kind !== 'ok' || oks.slice(-2).includes(t));
    });
    // 失敗は見落とすと困るので長めに出し、×で閉じるまで残す時間を確保する
    setTimeout(() => setList((l) => l.filter((t) => t.id !== id)), kind === 'error' ? 12000 : 4000);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts">
        <div role="status" aria-live="polite">
          {list.filter((t) => t.kind === 'ok').map((t) => <div key={t.id} className="toast toast--ok"><Icon name="check" size={16} />{t.text}</div>)}
        </div>
        <div role="alert">
          {list.filter((t) => t.kind === 'error').map((t) => (
            <div key={t.id} className="toast toast--error"><Icon name="clock" size={16} />{t.text}
              <button className="toast__close" onClick={() => setList((l) => l.filter((x) => x.id !== t.id))} aria-label="閉じる">×</button>
            </div>
          ))}
        </div>
      </div>
    </ToastCtx.Provider>
  );
}
export const useToast = () => useContext(ToastCtx);

// ---------- 確認ダイアログ（取り消しなど、戻せない操作の前に出す） ----------
export function ConfirmDialog({ title, body, okLabel, danger, busy, onOk, onCancel }: {
  title: string; body: ReactNode; okLabel: string; danger?: boolean; busy?: boolean; onOk: () => void; onCancel: () => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const cancel = useRef(onCancel);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  // 処理中は閉じない（閉じて押し直すと、処理中のまま押せないダイアログが出る）
  cancel.current = () => { if (!busyRef.current) onCancel(); };
  // Esc はいちばん上のダイアログだけが受け取る（先に捕まえて、下の詳細パネルには渡さない）。
  // 受け口は開いている間ずっと同じものを使う（再描画のたびに付け替えると、その入力を取りこぼす）
  // Tab はダイアログの中だけを回る（後ろの表のボタンへ出ない）。閉じたら元の場所へ戻す
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    const on = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        cancel.current();
        return;
      }
      if (e.key !== 'Tab' || !box.current) return;
      const items = [...box.current.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input, select, textarea')];
      if (!items.length) { e.preventDefault(); return; }
      const first = items[0]!, last = items[items.length - 1]!;
      const inside = box.current.contains(document.activeElement);
      if (e.shiftKey && (document.activeElement === first || !inside)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (document.activeElement === last || !inside)) { e.preventDefault(); first.focus(); }
    };
    addEventListener('keydown', on, true);
    return () => { removeEventListener('keydown', on, true); back?.focus?.(); };
  }, []);
  return (
    <div className="modal" role="dialog" aria-modal="true" aria-labelledby="dlg-title" onClick={() => cancel.current()}>
      <div className="modal__box" ref={box} onClick={(e) => e.stopPropagation()}>
        <h2 id="dlg-title">{title}</h2>
        <div className="modal__body">{body}</div>
        <div className="modal__actions">
          <button ref={ref} className="secondary" onClick={onCancel} disabled={busy}>やめる</button>
          <button className={danger ? 'danger-solid' : undefined} onClick={onOk} disabled={busy}>{busy ? '処理中…' : okLabel}</button>
        </div>
      </div>
    </div>
  );
}

// ---------- 画面の見出し（題名・説明・右側の操作） ----------
export function PageHeader({ title, sub, children }: { title: string; sub?: ReactNode; children?: ReactNode }) {
  return (
    <header className="admin-page-head">
      <div>
        <h1>{title}</h1>
        {sub && <p className="muted">{sub}</p>}
      </div>
      {children && <div className="admin-page-head__actions">{children}</div>}
    </header>
  );
}

// 表では年を省いて短く（例：2026-11-28 → 11/28）
export const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
export const wd = (d: string) => '日月火水木金土'[new Date(`${d}T00:00:00Z`).getUTCDay()]!;
