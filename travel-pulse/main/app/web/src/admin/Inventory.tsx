// 在庫・料金：部屋タイプごとの月カレンダー。日ごとに残り室数・料金・埋まり具合。日付を選んで室数と料金を変更
// 在庫 API は1回14日までなので、1か月分を14日ずつに分けて同時に取る
import { useEffect, useMemo, useRef, useState } from 'react';
import { addDays, api, todayJst, yen } from '../api';
import { Icon } from '../components/ui';
import { useHotelsLoad } from './hotels';
import { PageHeader, useAdminHotel, useToast, wd } from './shared';

interface Inv { date: string; total: number; booked: number; price: number }

const monthStart = (d: string) => `${d.slice(0, 7)}-01`;
function addMonths(first: string, n: number): string {
  const t = new Date(`${first}T00:00:00Z`);
  t.setUTCMonth(t.getUTCMonth() + n);
  return t.toISOString().slice(0, 10);
}

export function Inventory({ onAuthError }: { onAuthError: (e: unknown) => void }) {
  const { hotels, failed: hotelsFailed } = useHotelsLoad();
  const { hotel } = useAdminHotel();
  const toast = useToast();
  const roomTypes = hotels.find((h) => h.code === hotel)?.roomTypes ?? [];
  const [roomTypeId, setRoomTypeId] = useState<number | null>(null);
  const rt = roomTypes.find((r) => r.id === roomTypeId) ?? roomTypes[0];
  const [month, setMonth] = useState(monthStart(todayJst()));
  const [rows, setRows] = useState<Inv[] | null>(null);
  const [error, setError] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const [bulkOpen, setBulkOpen] = useState(false);
  const today = todayJst();
  const seq = useRef(0); // 素早く切り替えた時、古い応答で上書きしない
  const editorRef = useRef<HTMLElement>(null);

  useEffect(() => { setRoomTypeId(null); setPicked(null); }, [hotel]);
  const current = useRef(rt);
  useEffect(() => { current.current = rt; }, [hotel, hotels]); // eslint-disable-line react-hooks/exhaustive-deps

  async function load() {
    if (!rt) return;
    const my = ++seq.current;
    setError('');
    const next = addMonths(month, 1);
    const chunks: [string, string][] = [];
    for (let d = month; d < next; d = addDays(d, 14)) chunks.push([d, addDays(d, 14) < next ? addDays(d, 14) : next]);
    try {
      const parts = await Promise.all(chunks.map(([from, to]) =>
        api<{ inventory: Inv[] }>(`/api/admin/inventory?${new URLSearchParams({ roomTypeId: String(rt.id), from, to })}`, { admin: true })));
      if (my !== seq.current) return;
      setRows(parts.flatMap((p) => p.inventory));
    } catch (e) {
      if (my !== seq.current) return;
      onAuthError(e);
      setError((e as Error).message);
    }
  }
  useEffect(() => { setRows(null); load(); }, [rt?.id, month]); // eslint-disable-line react-hooks/exhaustive-deps

  const byDate = useMemo(() => new Map((rows ?? []).map((r) => [r.date, r])), [rows]);
  // カレンダーのマス：月初の曜日まで空白で埋める
  const cells: (string | null)[] = [];
  const firstWd = new Date(`${month}T00:00:00Z`).getUTCDay();
  for (let i = 0; i < firstWd; i++) cells.push(null);
  for (let d = month; d < addMonths(month, 1); d = addDays(d, 1)) cells.push(d);
  const sum = (rows ?? []).reduce((a, r) => ({ total: a.total + r.total, booked: a.booked + r.booked, sales: a.sales + r.booked * r.price }), { total: 0, booked: 0, sales: 0 });
  const label = `${Number(month.slice(0, 4))}年${Number(month.slice(5, 7))}月`;

  // 編集欄がカレンダーの下に回る幅（スマホ・狭い画面）では、選んだら編集欄まで送る
  function pick(d: string) {
    setPicked(d);
    if (matchMedia('(max-width: 1100px)').matches) setTimeout(() => editorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 0);
  }

  // 画面はすぐ新しい値にして、保存は後ろで送る
  async function save(date: string, patch: { total?: number; price?: number }) {
    const target = current.current;
    if (!target) return false;
    setRows((list) => list && list.map((r) => (r.date === date ? { ...r, ...patch } : r)));
    toast(`${date.replace(/-/g, '/')} の${patch.total !== undefined && patch.price !== undefined ? '室数と料金' : patch.total !== undefined ? '室数' : '料金'}を更新しました`);
    try {
      await api('/api/admin/inventory', { method: 'PUT', admin: true, json: { roomTypeId: target.id, date, ...patch } });
    } catch (e) {
      onAuthError(e);
    }
    return true;
  }

  return (
    <>
      <PageHeader title="在庫・料金" sub="日付を選ぶと、その日の販売室数と料金を変えられます。予約済みより少ない室数にはできません。" />
      <div className="toolbar">
        <div className="tabs" role="tablist" aria-label="部屋タイプ">
          {roomTypes.map((r) => (
            <button key={r.id} role="tab" aria-selected={rt?.id === r.id} className={rt?.id === r.id ? 'is-on' : ''} onClick={() => { setRoomTypeId(r.id); setPicked(null); }}>{r.name}</button>
          ))}
        </div>
        <div className="month-nav">
          <button className="secondary small" onClick={() => setMonth(addMonths(month, -1))} aria-label="前の月"><Icon name="back" size={14} /></button>
          <strong>{label}</strong>
          <button className="secondary small" onClick={() => setMonth(addMonths(month, 1))} aria-label="次の月"><Icon name="arrow" size={14} /></button>
          {month !== monthStart(today) && <button className="btn-ghost" onClick={() => setMonth(monthStart(today))}>今月</button>}
          <button className="secondary small bulk-open" onClick={() => setBulkOpen(true)} disabled={!rt}>まとめて変更</button>
        </div>
      </div>
      {hotelsFailed && <p className="error" role="alert">ホテルと部屋タイプの一覧を読み込めませんでした。再読み込みしてください</p>}
      {error && <p className="error" role="alert">{error}</p>}

      <div className="inv-layout">
        <section className="panel">
          <div className="inv-summary">
            <span>月の稼働率 <strong>{sum.total ? `${((sum.booked / sum.total) * 100).toFixed(1)}%` : '—'}</strong></span>
            <span>予約済み <strong>{sum.booked.toLocaleString()}</strong> / {sum.total.toLocaleString()} 室泊</span>
            <span title="予約済み室数 × 今の料金。予約後の料金変更やセール割引は反映しない">売上の目安 <strong>{yen(sum.sales)}</strong><small className="muted">（今の料金で計算）</small></span>
          </div>
          <div className="calendar" role="group" aria-label={`${label}の在庫`}>
            {'日月火水木金土'.split('').map((w, i) => <div key={w} className={`calendar__wd ${i === 0 ? 'is-sun' : i === 6 ? 'is-sat' : ''}`} aria-hidden="true">{w}</div>)}
            {cells.map((d, i) => {
              if (!d) return <div key={`b${i}`} className="calendar__blank" />;
              const r = byDate.get(d);
              const rate = r && r.total ? r.booked / r.total : 0;
              const left = r ? r.total - r.booked : 0;
              const level = !r ? 'none' : left === 0 ? 'full' : rate >= 0.8 ? 'high' : rate >= 0.5 ? 'mid' : 'low';
              const w = wd(d);
              return (
                <button key={d} disabled={!r} aria-pressed={picked === d}
                  className={`calendar__cell lv-${level} ${picked === d ? 'is-picked' : ''} ${d === today ? 'is-today' : ''} ${d < today ? 'is-past' : ''}`}
                  onClick={() => pick(d)}
                  aria-label={r ? `${d} 残り${left}室 料金${r.price}円` : `${d} 販売なし`}>
                  <span className={`calendar__day ${w === '日' ? 'is-sun' : w === '土' ? 'is-sat' : ''}`}>{Number(d.slice(8))}</span>
                  {!rows ? <span className="calendar__skeleton" /> : r ? (
                    <>
                      <span className="calendar__left">{left === 0 ? '満室' : `残${left}`}<small>/{r.total}</small></span>
                      <span className="calendar__price">{yen(r.price)}</span>
                      <span className="calendar__bar"><span style={{ width: `${Math.min(100, rate * 100)}%` }} /></span>
                    </>
                  ) : <span className="calendar__none">販売なし</span>}
                </button>
              );
            })}
          </div>
          <div className="legend" aria-label="凡例">
            <span><i className="lv-low" />空きあり</span><span><i className="lv-mid" />50%以上</span><span><i className="lv-high" />80%以上</span><span><i className="lv-full" />満室</span>
          </div>
        </section>

        {bulkOpen && rt && (
          <BulkEditor roomName={rt.name} roomTypeId={rt.id} from={month < today ? today : month} onClose={() => setBulkOpen(false)}
            onDone={async (n) => { toast(`${rt.name}の${n}日分を変更しました`); setBulkOpen(false); await load(); }} onAuthError={onAuthError} />
        )}
        <aside className="panel inv-editor" ref={editorRef}>
          {picked && byDate.get(picked) ? (
            <Editor key={`${picked}-${rt?.id}`} date={picked} row={byDate.get(picked)!} roomName={rt?.name ?? ''} onSave={save} />
          ) : (
            <div className="inv-editor__empty"><Icon name="calendar" size={28} /><p>カレンダーの日付を選ぶと、<br />室数と料金を変更できます。</p></div>
          )}
        </aside>
      </div>
    </>
  );
}

function Editor({ date, row, roomName, onSave }: { date: string; row: Inv; roomName: string; onSave: (d: string, p: { total?: number; price?: number }) => Promise<boolean> }) {
  const [total, setTotal] = useState(String(row.total));
  const [price, setPrice] = useState(String(row.price));
  const [busy, setBusy] = useState(false);
  const t = Number(total), p = Number(price);
  // 空欄は Number('') = 0 になり、黙って0室・0円で保存されてしまうので先に止める
  const err = total.trim() === '' ? '販売室数を入れてください'
    : price.trim() === '' ? '料金を入れてください'
    : !Number.isInteger(t) || t < 0 ? '室数は0以上の整数で入れてください'
    : t < row.booked ? `予約済み（${row.booked}室）より少なくはできません`
    : !Number.isInteger(p) || p < 0 ? '料金は0以上の整数で入れてください'
    : p === 0 ? '料金0円では保存できません（販売を止めるときは販売室数を減らしてください）' : '';
  const changed = t !== row.total || p !== row.price;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (err || !changed) return;
    setBusy(true);
    await onSave(date, { ...(t !== row.total ? { total: t } : {}), ...(p !== row.price ? { price: p } : {}) });
    setBusy(false);
  }
  return (
    <form className="stack" onSubmit={submit}>
      <div>
        <span className="muted">{roomName}</span>
        <h2 className="inv-editor__date">{Number(date.slice(5, 7))}月{Number(date.slice(8))}日（{wd(date)}）</h2>
      </div>
      <dl className="confirm-list">
        <dt>予約済み</dt><dd><strong>{row.booked}</strong> 室</dd>
        <dt>残り</dt><dd>{row.total - row.booked} 室</dd>
        <dt>この日の売上</dt><dd>{yen(row.booked * row.price)}</dd>
      </dl>
      <label>販売室数<input type="number" inputMode="numeric" min={row.booked} max={1000} value={total} onChange={(e) => setTotal(e.target.value)} /></label>
      <label>料金（1室1泊・円）<input type="number" inputMode="numeric" min={1} step={1} value={price} onChange={(e) => setPrice(e.target.value)} /></label>
      {err && <p className="error">{err}</p>}
      <button type="submit" disabled={!!err || !changed || busy}>{busy ? '保存中…' : '変更を保存'}</button>
      {changed && !err && <button type="button" className="secondary" onClick={() => { setTotal(String(row.total)); setPrice(String(row.price)); }}>元に戻す</button>}
    </form>
  );
}

// まとめて変更：期間（最長92日）と曜日を選び、販売室数・料金を一度に変える。
// 予約済みより少なくなる日が1日でもあれば、サーバーが何も変えずに止める（その日付を表示）
const WD = ['日', '月', '火', '水', '木', '金', '土'];
function BulkEditor({ roomName, roomTypeId, from: from0, onClose, onDone, onAuthError }: {
  roomName: string; roomTypeId: number; from: string; onClose: () => void; onDone: (n: number) => Promise<void>; onAuthError: (e: unknown) => void;
}) {
  const [from, setFrom] = useState(from0);
  const [last, setLast] = useState(addDays(from0, 13)); // 画面では最終日を含めて選ぶ（API には翌日を送る）
  const [days, setDays] = useState<number[]>([0, 1, 2, 3, 4, 5, 6]);
  const [total, setTotal] = useState('');
  const [price, setPrice] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    box.current?.querySelector<HTMLElement>('input')?.focus();
    const on = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    addEventListener('keydown', on, true);
    return () => removeEventListener('keydown', on, true);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const span = Math.round((Date.parse(`${last}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
  const t = Number(total), p = Number(price);
  const err = span < 1 ? '最終日は開始日以降にしてください'
    : span > 92 ? '期間は92日までです'
    : !days.length ? '曜日を1つ以上選んでください'
    : total.trim() === '' && price.trim() === '' ? '販売室数か料金のどちらかを入れてください'
    : total.trim() !== '' && (!Number.isInteger(t) || t < 0 || t > 1000) ? '室数は0〜1000の整数で入れてください'
    : price.trim() !== '' && (!Number.isInteger(p) || p < 1 || p > 10_000_000) ? '料金は1円以上の整数で入れてください' : '';
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (err) return;
    setBusy(true);
    setError('');
    try {
      const r = await api<{ updated: number }>('/api/admin/inventory/bulk', {
        method: 'PUT', admin: true,
        json: { roomTypeId, from, to: addDays(last, 1), weekdays: days, ...(total.trim() !== '' ? { total: t } : {}), ...(price.trim() !== '' ? { price: p } : {}) },
      });
      await onDone(r.updated);
    } catch (e2) {
      onAuthError(e2);
      setError((e2 as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="modal" role="dialog" aria-modal="true" aria-labelledby="bulk-title" onClick={onClose}>
      <div className="modal__box bulk" ref={box} onClick={(e) => e.stopPropagation()}>
        <h2 id="bulk-title">まとめて変更（{roomName}）</h2>
        <form className="stack" onSubmit={submit}>
          <div className="form-grid">
            <label>開始日<input type="date" value={from} onChange={(e) => setFrom(e.target.value)} required /></label>
            <label>最終日<input type="date" value={last} min={from} onChange={(e) => setLast(e.target.value)} required /></label>
          </div>
          <fieldset className="bulk__days">
            <legend>曜日</legend>
            {WD.map((w, i) => (
              <label key={w} className="check"><input type="checkbox" checked={days.includes(i)} onChange={() => setDays(days.includes(i) ? days.filter((x) => x !== i) : [...days, i].sort())} />{w}</label>
            ))}
            <span className="bulk__quick">
              <button type="button" className="btn-ghost small" onClick={() => setDays([5, 6])}>金・土だけ</button>
              <button type="button" className="btn-ghost small" onClick={() => setDays([0, 1, 2, 3, 4])}>日〜木</button>
            </span>
          </fieldset>
          <div className="form-grid">
            <label>販売室数（変えないなら空欄）<input type="number" inputMode="numeric" min={0} max={1000} value={total} onChange={(e) => setTotal(e.target.value)} /></label>
            <label>料金（1室1泊・円。変えないなら空欄）<input type="number" inputMode="numeric" min={1} step={1} value={price} onChange={(e) => setPrice(e.target.value)} /></label>
          </div>
          <p className="muted">{span > 0 && span <= 92 ? `${span}日間のうち、選んだ曜日の日を変更します。予約済みより少ない室数になる日があれば、何も変更せずに止めます。` : ''}</p>
          {(err || error) && <p className="error" role="alert">{error || err}</p>}
          <div className="modal__actions">
            <button type="button" className="secondary" onClick={onClose}>やめる</button>
            <button type="submit" disabled={!!err || busy}>{busy ? '変更中…' : '変更する'}</button>
          </div>
        </form>
      </div>
    </div>
  );
}
