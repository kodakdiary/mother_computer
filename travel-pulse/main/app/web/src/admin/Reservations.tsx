// 予約一覧：状態のタブ（件数つき）・検索・並べ替え・ページ送り・詳細パネル（チェックイン／取消）
// 「有効」（確定・チェックイン済み）はサーバーで絞り、新しい順に最大500件を受け取る（取消の分で500件の枠を使わない）。
// ほかのタブは全部の状態を新しい順に最大500件受け取り、絞り込み・並べ替えは画面側で行う
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, STATUS_LABEL, todayJst, yen, type Reservation } from '../api';
import { Icon, jpDate } from '../components/ui';
import { ConfirmDialog, md, PageHeader, useAdminHotel, useToast } from './shared';

type Status = 'active' | '' | Reservation['status'];
type SortKey = 'createdAt' | 'checkIn' | 'totalAmount' | 'guestName';
const PER_PAGE = 25;
const LIMIT = 500;

// サーバーの決まりと同じ：チェックインは宿泊期間中のみ／管理者の取消はチェックイン日まで（できない操作のボタンは出さない）
const canCheckIn = (r: Reservation, today: string) => r.status === 'confirmed' && r.checkIn <= today && today < r.checkOut;
const canCancel = (r: Reservation, today: string) => r.status === 'confirmed' && today <= r.checkIn;

export function Reservations({ onAuthError }: { onAuthError: (e: unknown) => void }) {
  const { hotel } = useAdminHotel();
  const toast = useToast();
  const [rows, setRows] = useState<Reservation[] | null>(null);
  const [active, setActive] = useState<Reservation[] | null>(null);
  const [error, setError] = useState('');
  const [status, setStatus] = useState<Status>('active');
  const [date, setDate] = useState('');
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'createdAt', desc: true });
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Reservation | null>(null);
  const [confirm, setConfirm] = useState<{ r: Reservation; action: 'checkin' | 'cancel' } | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0); // 素早く切り替えた時、古い応答で上書きしない
  const today = todayJst();

  async function load() {
    const my = ++seq.current;
    setError('');
    const qs = new URLSearchParams({ hotel, limit: String(LIMIT) });
    if (date) qs.set('date', date);
    const qa = new URLSearchParams(qs);
    qa.set('status', 'active');
    try {
      const [list, act] = await Promise.all([
        api<{ reservations: Reservation[] }>(`/api/admin/reservations?${qs}`, { admin: true }),
        api<{ reservations: Reservation[] }>(`/api/admin/reservations?${qa}`, { admin: true }),
      ]).then((r) => r.map((x) => x.reservations));
      if (my !== seq.current) return;
      setRows(list);
      setActive(act);
      // 開いている詳細は最新の内容に差し替える
      setSelected((s) => (s ? list.find((x) => x.code === s.code) ?? act.find((x) => x.code === s.code) ?? s : s));
    } catch (e) {
      if (my !== seq.current) return;
      onAuthError(e);
      setError((e as Error).message);
    }
  }
  useEffect(() => { setRows(null); setActive(null); setPage(1); load(); }, [hotel, date]);
  // ホテルを替えたら、前のホテルの予約の詳細は閉じる（開いたままだと別ホテルの予約を操作できてしまう）
  useEffect(() => { setSelected(null); setConfirm(null); }, [hotel]); // eslint-disable-line react-hooks/exhaustive-deps

  const counts = useMemo(() => {
    const c = { active: active?.length ?? 0, '': 0, confirmed: 0, checked_in: 0, cancelled: 0 } as Record<Status, number>;
    rows?.forEach((r) => { c['']++; c[r.status]++; });
    return c;
  }, [rows, active]);

  const view = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const base = status === 'active' ? active : rows;
    const list = (base ?? []).filter((r) => (!status || status === 'active' || r.status === status)
      && (!needle || r.code.toLowerCase().includes(needle) || r.guestName.toLowerCase().includes(needle) || r.email.toLowerCase().includes(needle) || r.phone.includes(needle)));
    const dir = sort.desc ? -1 : 1;
    return [...list].sort((a, b) => {
      const x = a[sort.key], y = b[sort.key];
      return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), 'ja')) * dir;
    });
  }, [rows, active, status, q, sort]);
  const source = status === 'active' ? active : rows; // いま開いているタブが受け取った一覧
  const pages = Math.max(1, Math.ceil(view.length / PER_PAGE));
  const shown = view.slice((page - 1) * PER_PAGE, page * PER_PAGE);
  useEffect(() => { if (page > pages) setPage(pages); }, [pages, page]);

  async function act() {
    if (!confirm) return;
    setBusy(true);
    try {
      await api(`/api/admin/reservations/${confirm.r.code}/${confirm.action}`, { method: 'POST', admin: true });
      toast(confirm.action === 'checkin' ? `${confirm.r.guestName} 様をチェックインしました` : `予約 ${confirm.r.code} を取り消しました`);
      setConfirm(null);
      await load();
    } catch (e) {
      onAuthError(e);
      toast((e as Error).message, 'error');
      setConfirm(null);
    } finally {
      setBusy(false);
    }
  }

  const th = (key: SortKey, label: string, cls?: string) => (
    <th className={cls} aria-sort={sort.key === key ? (sort.desc ? 'descending' : 'ascending') : 'none'}>
      <button className="th-sort" onClick={() => { setSort((s) => ({ key, desc: s.key === key ? !s.desc : key !== 'guestName' })); setPage(1); }}>
        {label}<span className="th-sort__arrow">{sort.key === key ? (sort.desc ? '▼' : '▲') : ''}</span>
      </button>
    </th>
  );

  return (
    <>
      <PageHeader title="予約一覧" sub={`新しい順に最大${LIMIT}件を表示・宿泊日で絞ると、その夜に泊まる予約だけを表示`}>
        <button className="secondary" onClick={load}><Icon name="clock" size={16} />再読み込み</button>
      </PageHeader>

      <div className="toolbar">
        <div className="tabs" role="tablist" aria-label="状態">
          {(['active', '', 'confirmed', 'checked_in', 'cancelled'] as Status[]).map((s) => (
            <button key={s || 'all'} role="tab" aria-selected={status === s} className={status === s ? 'is-on' : ''} onClick={() => { setStatus(s); setPage(1); }}>
              {s === 'active' ? '有効' : s ? STATUS_LABEL[s] : 'すべて'}<span className="tabs__count">{(s === 'active' ? active : rows) ? counts[s] : '–'}</span>
            </button>
          ))}
        </div>
        <div className="toolbar__filters">
          <label className="search-field"><Icon name="search" size={16} />
            <input type="search" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} placeholder="予約番号・氏名・メール・電話で検索" aria-label="検索" />
          </label>
          <label className="inline-field">宿泊日<input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label>
          {date && <button className="btn-ghost" onClick={() => setDate('')}>日付を外す</button>}
        </div>
      </div>

      {error && <p className="error" role="alert">{error}</p>}
      {source && source.length >= LIMIT && (
        <p className="info" role="status">新しい順に{LIMIT}件までを表示しています。それより古い予約は、件数・検索の対象に入っていません。宿泊日で絞ると、その夜の予約をすべて表示できます。</p>
      )}
      <section className="panel panel--flush">
        <div className="scroll">
          <table className="table">
            <thead>
              <tr>
                {th('createdAt', '予約日時')}
                <th>予約番号</th>
                <th>状態</th>
                {th('guestName', 'お客様')}
                <th>部屋</th>
                {th('checkIn', '宿泊')}
                {th('totalAmount', '金額', 'num')}
                <th aria-label="操作" />
              </tr>
            </thead>
            <tbody>
              {!rows && Array.from({ length: 6 }, (_, i) => <tr key={i} className="row-skeleton"><td colSpan={8}><span /></td></tr>)}
              {shown.map((r) => (
                <tr key={r.code} className={`clickable ${selected?.code === r.code ? 'is-selected' : ''}`} onClick={() => setSelected(r)}>
                  <td className="muted">{new Date(r.createdAt).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td>
                  <td className="mono">
                    {/* キーボードでも開けるように、予約番号をボタンにする */}
                    <button className="link-button mono" onClick={(e) => { e.stopPropagation(); setSelected(r); }} aria-label={`予約 ${r.code} の詳細を開く`}>{r.code}</button>
                    {r.campaignCode && <span className="badge sale-badge">セール</span>}
                  </td>
                  <td><span className={`badge ${r.status}`}>{STATUS_LABEL[r.status]}</span></td>
                  <td>{r.guestName}</td>
                  <td>{r.roomTypeName}</td>
                  <td>{md(r.checkIn)}〜{md(r.checkOut)}<span className="muted">（{r.nights}泊）</span></td>
                  <td className="num">{yen(r.totalAmount)}</td>
                  <td onClick={(e) => e.stopPropagation()}>
                    {(canCheckIn(r, today) || canCancel(r, today)) && (
                      <span className="row-actions">
                        {canCheckIn(r, today) && <button className="secondary small" onClick={() => setConfirm({ r, action: 'checkin' })}>チェックイン</button>}
                        {canCancel(r, today) && <button className="danger small" onClick={() => setConfirm({ r, action: 'cancel' })}>取消</button>}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
              {rows && shown.length === 0 && <tr><td colSpan={8} className="empty-cell">条件に合う予約はありません</td></tr>}
            </tbody>
          </table>
        </div>
        {rows && view.length > 0 && (
          <div className="pager">
            <span className="muted">{view.length}件中 {(page - 1) * PER_PAGE + 1}〜{Math.min(page * PER_PAGE, view.length)}件</span>
            <div className="pager__btns">
              <button className="secondary small" disabled={page <= 1} onClick={() => setPage(page - 1)} aria-label="前のページ"><Icon name="back" size={14} /></button>
              <span className="pager__num">{page} / {pages}</span>
              <button className="secondary small" disabled={page >= pages} onClick={() => setPage(page + 1)} aria-label="次のページ"><Icon name="arrow" size={14} /></button>
            </div>
          </div>
        )}
      </section>

      {selected && <Detail r={selected} today={today} onClose={() => setSelected(null)} onAction={(action) => setConfirm({ r: selected, action })} />}
      {confirm && (
        <ConfirmDialog
          title={confirm.action === 'checkin' ? 'チェックインしますか？' : 'この予約を取り消しますか？'}
          body={<p>{confirm.r.guestName} 様・{confirm.r.roomTypeName}・{jpDate(confirm.r.checkIn)}〜{jpDate(confirm.r.checkOut)}（予約番号 {confirm.r.code}）
            {confirm.action === 'cancel' && <><br /><strong>取り消すと元に戻せません。</strong>売上からも差し引かれます。</>}</p>}
          okLabel={confirm.action === 'checkin' ? 'チェックインする' : '取り消す'}
          danger={confirm.action === 'cancel'}
          busy={busy}
          onOk={act}
          onCancel={() => setConfirm(null)}
        />
      )}
    </>
  );
}

// 右から出る詳細パネル
function Detail({ r, today, onClose, onAction }: { r: Reservation; today: string; onClose: () => void; onAction: (a: 'checkin' | 'cancel') => void }) {
  const box = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  // 開いたらパネルへ入力位置を移し、閉じたら元の場所へ戻す
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    box.current?.focus();
    // 検索欄や日付欄で押した Esc（入力を消す・選択を閉じる）では閉じない
    const on = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const t = e.target as HTMLElement | null;
      if (t && t.closest('input, select, textarea') && !box.current?.contains(t)) return;
      close.current();
    };
    addEventListener('keydown', on);
    return () => { removeEventListener('keydown', on); back?.focus?.(); };
  }, []);
  const ci = canCheckIn(r, today), cc = canCancel(r, today);
  return (
    <aside className="drawer" role="dialog" aria-label={`予約 ${r.code} の詳細`} ref={box} tabIndex={-1}>
      <div className="drawer__head">
        <div>
          <span className="muted">予約番号</span>
          <h2 className="mono">{r.code}</h2>
        </div>
        <button className="btn-ghost" onClick={onClose} aria-label="閉じる">閉じる</button>
      </div>
      <span className={`badge ${r.status}`}>{STATUS_LABEL[r.status]}</span>
      <dl className="confirm-list">
        <dt>お客様</dt><dd>{r.guestName} 様</dd>
        <dt>メール</dt><dd>{r.email}</dd>
        <dt>電話</dt><dd>{r.phone}</dd>
        <dt>施設</dt><dd>{r.hotelName}</dd>
        <dt>部屋</dt><dd>{r.roomTypeName}</dd>
        <dt>宿泊</dt><dd>{jpDate(r.checkIn)} 〜 {jpDate(r.checkOut)}（{r.nights}泊・{r.guests}名）</dd>
        <dt>金額</dt><dd className="price">{yen(r.totalAmount)}</dd>
        {r.campaignCode && <><dt>セール</dt><dd>{r.campaignCode}</dd></>}
        <dt>予約日時</dt><dd>{new Date(r.createdAt).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })}</dd>
      </dl>
      {(ci || cc) && (
        <div className="drawer__actions">
          {ci && <button onClick={() => onAction('checkin')}>チェックインする</button>}
          {cc && <button className="danger" onClick={() => onAction('cancel')}>予約を取り消す</button>}
        </div>
      )}
      {r.status === 'confirmed' && !ci && (
        <p className="muted drawer__note">
          {today < r.checkIn ? `チェックインは宿泊日（${jpDate(r.checkIn)}）から行えます。` : 'チェックアウト日を過ぎているため、チェックインできません。'}
          {!cc && 'チェックイン日を過ぎた予約は取り消せません。'}
        </p>
      )}
    </aside>
  );
}
