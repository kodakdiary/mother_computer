// お問い合わせの受信箱：未対応／対応済みのタブ（件数つき）→ 一覧 → 右の詳細で対応メモと状態の変更。
// お客様への返事はこの画面からは送らない（メール送信なし。電話・メールで対応してメモを残す運用）
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { Icon } from '../components/ui';
import { PageHeader, useToast } from './shared';

interface Inquiry {
  id: number; code: string; category: string; name: string; email: string; reservationCode: string | null;
  hotelCode: string | null; hotelName: string | null; body: string; status: 'open' | 'closed'; note: string | null; closedAt: string | null; createdAt: string;
}
const CATEGORY: Record<string, string> = { reservation: '予約', cancel: 'キャンセル・変更', facility: '設備・サービス', payment: 'お支払い', other: 'その他' };
const when = (s: string) => new Date(s).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export function Inbox({ onAuthError, onCount }: { onAuthError: (e: unknown) => void; onCount?: (open: number) => void }) {
  const toast = useToast();
  const [status, setStatus] = useState<'open' | 'closed'>('open');
  const [rows, setRows] = useState<Inquiry[] | null>(null);
  const [counts, setCounts] = useState<{ open: number; closed: number } | null>(null);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<Inquiry | null>(null);
  const seq = useRef(0);
  const detailRef = useRef<HTMLElement>(null);
  // 1列表示（幅1100px以下＝スマホ・タブレット）では詳細が一覧の下に回るので、選んだら詳細までスクロールして移す。
  // しないと、押しても画面が変わらず反応が無いように見える（11/28 棚卸しで検出）
  const narrow = () => window.matchMedia('(max-width: 1100px)').matches;
  function pick(q: Inquiry) {
    setSelected(q);
    if (!narrow()) return;
    requestAnimationFrame(() => {
      const el = detailRef.current;
      if (!el) return;
      el.scrollIntoView({ block: 'start' });
      el.focus({ preventScroll: true });
    });
  }
  function backToList(id: number) {
    const item = document.querySelector<HTMLButtonElement>(`[data-inquiry="${id}"]`);
    item?.scrollIntoView({ block: 'center' });
    item?.focus({ preventScroll: true });
  }

  async function load() {
    const my = ++seq.current;
    setError('');
    try {
      const r = await api<{ inquiries: Inquiry[]; counts: { open: number; closed: number } }>(`/api/admin/inquiries?status=${status}&limit=50`, { admin: true });
      if (my !== seq.current) return;
      setRows(r.inquiries);
      setCounts(r.counts);
      onCount?.(r.counts.open);
      setSelected((s) => (s ? r.inquiries.find((x) => x.id === s.id) ?? null : s));
    } catch (e) {
      if (my !== seq.current) return;
      onAuthError(e);
      setError((e as Error).message);
    }
  }
  useEffect(() => { setRows(null); setSelected(null); load(); }, [status]); // eslint-disable-line react-hooks/exhaustive-deps

  async function update(q: Inquiry, next: 'open' | 'closed', note: string, noteOnly = false) {
    try {
      await api(`/api/admin/inquiries/${q.id}`, { method: 'PUT', admin: true, json: { status: next, note } });
      toast(noteOnly ? `${q.code} の対応メモを保存しました` : next === 'closed' ? `${q.code} を対応済みにしました` : `${q.code} を未対応に戻しました`);
      await load();
      // 状態を変えるとその行は今のタブから消えて詳細が空になる。1列表示では空の詳細の位置に取り残されるので一覧へ戻す
      if (!noteOnly && narrow()) document.querySelector('.inbox__list')?.scrollIntoView({ block: 'start' });
    } catch (e) {
      onAuthError(e);
      toast((e as Error).message, 'error');
    }
  }

  return (
    <>
      <PageHeader title="お問い合わせ" sub="お客様からのお問い合わせ（全ホテル共通）。返事は電話やメールで行い、ここに対応メモを残します。">
        <button className="secondary" onClick={load}><Icon name="clock" size={16} />再読み込み</button>
      </PageHeader>
      <div className="toolbar">
        <div className="tabs" role="tablist" aria-label="状態">
          {(['open', 'closed'] as const).map((s) => (
            <button key={s} role="tab" aria-selected={status === s} className={status === s ? 'is-on' : ''} onClick={() => setStatus(s)}>
              {s === 'open' ? '未対応' : '対応済み'}<span className="tabs__count">{counts ? counts[s] : '–'}</span>
            </button>
          ))}
        </div>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="inbox">
        <section className="panel panel--flush inbox__list">
          {!rows && !error && <div className="chart-skeleton chart-skeleton--short" />}
          {rows && rows.length === 0 && <p className="empty-cell">{status === 'open' ? '未対応のお問い合わせはありません' : '対応済みのお問い合わせはありません'}</p>}
          <ul>
            {rows?.map((q) => (
              <li key={q.id}>
                <button className={`inbox__item ${selected?.id === q.id ? 'is-selected' : ''}`} onClick={() => pick(q)} aria-current={selected?.id === q.id} data-inquiry={q.id}>
                  <span className="inbox__top"><strong>{q.name} 様</strong><span className="muted">{when(q.createdAt)}</span></span>
                  <span className="inbox__sub"><span className="badge">{CATEGORY[q.category] ?? q.category}</span>{q.hotelName && <span className="muted">{q.hotelName}</span>}</span>
                  <span className="inbox__body">{q.body}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
        <aside className="panel inbox__detail" ref={detailRef} tabIndex={-1} aria-label="お問い合わせの詳細">
          {selected ? <Detail key={selected.id} q={selected} onUpdate={update} onBack={() => backToList(selected.id)} /> : (
            <div className="inv-editor__empty"><Icon name="mail" size={28} /><p>一覧からお問い合わせを選ぶと、<br />内容と対応メモを確認できます。</p></div>
          )}
        </aside>
      </div>
    </>
  );
}

function Detail({ q, onUpdate, onBack }: { q: Inquiry; onUpdate: (q: Inquiry, next: 'open' | 'closed', note: string, noteOnly?: boolean) => Promise<void>; onBack: () => void }) {
  const [note, setNote] = useState(q.note ?? '');
  const [busy, setBusy] = useState(false);
  const go = async (next: 'open' | 'closed', noteOnly = false) => { setBusy(true); await onUpdate(q, next, note, noteOnly); setBusy(false); };
  return (
    <div className="stack">
      {/* 1列表示のときだけ出す（CSS）。詳細から一覧の同じ行へ戻る */}
      <button type="button" className="btn-ghost inbox__back" onClick={onBack}><Icon name="back" size={16} />一覧へ戻る</button>
      <div>
        <span className="muted">受付番号</span>
        <h2 className="mono inbox__code">{q.code}</h2>
        <span className={`badge ${q.status === 'open' ? 'confirmed' : 'checked_in'}`}>{q.status === 'open' ? '未対応' : '対応済み'}</span>
      </div>
      <dl className="confirm-list">
        <dt>お名前</dt><dd>{q.name} 様</dd>
        <dt>メール</dt><dd>{q.email}</dd>
        <dt>種類</dt><dd>{CATEGORY[q.category] ?? q.category}</dd>
        <dt>ホテル</dt><dd>{q.hotelName ?? '指定なし'}</dd>
        <dt>予約番号</dt><dd className="mono">{q.reservationCode ?? '—'}</dd>
        <dt>受付日時</dt><dd>{new Date(q.createdAt).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })}</dd>
      </dl>
      <div className="inbox__text">{q.body}</div>
      <label>対応メモ（社内用・お客様には見えません）<textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} rows={4} placeholder="例：11/28 電話で回答済み" /></label>
      <div className="row">
        {q.status === 'open'
          ? <button onClick={() => go('closed')} disabled={busy}>{busy ? '保存中…' : '対応済みにする'}</button>
          : <button className="secondary" onClick={() => go('open')} disabled={busy}>{busy ? '保存中…' : '未対応に戻す'}</button>}
        {/* 状態は変えずにメモだけ残す（「折り返し待ち」などの途中経過） */}
        <button className="secondary" onClick={() => go(q.status, true)} disabled={busy || note === (q.note ?? '')}>メモだけ保存</button>
      </div>
    </div>
  );
}
