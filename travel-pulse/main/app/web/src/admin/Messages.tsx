// 施設からの連絡（12/10）：掲載施設 → 本部。本部は未対応／対応済みのタブ → 一覧 → 右の詳細で対応メモと状態の変更（お問い合わせの受信箱と同じ形）。
// 施設（事業者のログイン）は、表示中の施設として新しい連絡を送り、自社の施設の連絡と本部の対応メモを読む（状態は変えられない）
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from '../api';
import { Icon } from '../components/ui';
import { useAdminMe, useHotelsLoad } from './hotels';
import { PageHeader, useAdminHotel, useToast } from './shared';

interface Message {
  id: number; hotelCode: string; hotelName: string; sender: string; subject: string; body: string;
  status: 'open' | 'closed'; note: string | null; closedAt: string | null; createdAt: string;
}
const when = (s: string) => new Date(s).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

export function Messages({ onAuthError, onCount }: { onAuthError: (e: unknown) => void; onCount?: (open: number) => void }) {
  const toast = useToast();
  const me = useAdminMe();
  const partner = me && me !== 'error' && me.role === 'partner';
  const [status, setStatus] = useState<'open' | 'closed'>('open');
  const [rows, setRows] = useState<Message[] | null>(null);
  const [counts, setCounts] = useState<{ open: number; closed: number } | null>(null);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<Message | null>(null);
  const seq = useRef(0);
  const detailRef = useRef<HTMLElement>(null);
  // 1列表示（幅1100px以下）では詳細が一覧の下に回るので、選んだら詳細までスクロールして移す（受信箱と同じ）
  const narrow = () => window.matchMedia('(max-width: 1100px)').matches;
  function pick(m: Message) {
    setSelected(m);
    if (!narrow()) return;
    requestAnimationFrame(() => {
      const el = detailRef.current;
      if (!el) return;
      el.scrollIntoView({ block: 'start' });
      el.focus({ preventScroll: true });
    });
  }
  function backToList(id: number) {
    const item = document.querySelector<HTMLButtonElement>(`[data-message="${id}"]`);
    item?.scrollIntoView({ block: 'center' });
    item?.focus({ preventScroll: true });
  }

  async function load() {
    const my = ++seq.current;
    setError('');
    try {
      const r = await api<{ messages: Message[]; counts: { open: number; closed: number } }>(`/api/admin/messages?status=${status}&limit=50`, { admin: true });
      if (my !== seq.current) return;
      setRows(r.messages);
      setCounts(r.counts);
      onCount?.(r.counts.open);
      setSelected((s) => (s ? r.messages.find((x) => x.id === s.id) ?? null : s));
    } catch (e) {
      if (my !== seq.current) return;
      onAuthError(e);
      setError((e as Error).message);
    }
  }
  useEffect(() => { setRows(null); setSelected(null); load(); }, [status]); // eslint-disable-line react-hooks/exhaustive-deps

  async function update(m: Message, next: 'open' | 'closed', note: string, noteOnly = false) {
    try {
      await api(`/api/admin/messages/${m.id}`, { method: 'PUT', admin: true, json: { status: next, note } });
      toast(noteOnly ? '対応メモを保存しました' : next === 'closed' ? '対応済みにしました' : '未対応に戻しました');
      await load();
      if (!noteOnly && narrow()) document.querySelector('.inbox__list')?.scrollIntoView({ block: 'start' });
    } catch (e) {
      onAuthError(e);
      toast((e as Error).message, 'error');
    }
  }

  return (
    <>
      <PageHeader title={partner ? '本部への連絡' : '施設からの連絡'}
        sub={partner ? '表示中の施設として本部へ連絡します。本部の対応状況と対応メモもここで確認できます。' : '掲載施設からの連絡（全施設共通）。対応したら対応メモを残して対応済みにします。メモは施設にも見えます。'}>
        <button className="secondary" onClick={load}><Icon name="clock" size={16} />再読み込み</button>
      </PageHeader>
      {partner && <Compose onSent={() => { setStatus('open'); void load(); }} onAuthError={onAuthError} />}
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
          {rows && rows.length === 0 && <p className="empty-cell">{status === 'open' ? '未対応の連絡はありません' : '対応済みの連絡はありません'}</p>}
          <ul>
            {rows?.map((m) => (
              <li key={m.id}>
                <button className={`inbox__item ${selected?.id === m.id ? 'is-selected' : ''}`} onClick={() => pick(m)} aria-current={selected?.id === m.id} data-message={m.id}>
                  <span className="inbox__top"><strong>{m.hotelName}</strong><span className="muted">{when(m.createdAt)}</span></span>
                  <span className="inbox__sub"><span className="muted">{m.subject}</span></span>
                  <span className="inbox__body">{m.body}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
        <aside className="panel inbox__detail" ref={detailRef} tabIndex={-1} aria-label="連絡の詳細">
          {selected ? <Detail key={selected.id} m={selected} canUpdate={!partner} onUpdate={update} onBack={() => backToList(selected.id)} /> : (
            <div className="inv-editor__empty"><Icon name="mail" size={28} /><p>一覧から連絡を選ぶと、<br />内容と対応メモを確認できます。</p></div>
          )}
        </aside>
      </div>
    </>
  );
}

// 施設から送る（表示中の施設として）。宛先は本部だけ
function Compose({ onSent, onAuthError }: { onSent: () => void; onAuthError: (e: unknown) => void }) {
  const toast = useToast();
  const { hotel } = useAdminHotel();
  const { hotels } = useHotelsLoad();
  const [form, setForm] = useState({ hotel, sender: '', subject: '', body: '' });
  const { sender, subject, body } = form;
  const set = (k: 'sender' | 'subject' | 'body') => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      await api('/api/admin/messages', { method: 'POST', admin: true, json: form });
      toast('本部へ送りました');
      setForm((f) => ({ ...f, subject: '', body: '' }));
      onSent();
    } catch (err) {
      onAuthError(err);
      toast((err as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="panel stack" onSubmit={submit} aria-label="本部へ連絡する">
      <h2>{hotels.find((h) => h.code === hotel)?.name ?? hotel} から本部へ</h2>
      <label>送る人<input value={sender} onChange={set('sender')} maxLength={60} required placeholder="例：フロント 山田" /></label>
      <label>件名<input value={subject} onChange={set('subject')} maxLength={100} required /></label>
      <label>内容<textarea value={body} onChange={set('body')} maxLength={2000} rows={4} required /></label>
      <div className="row"><button type="submit" disabled={busy || !hotel}>{busy ? '送信中…' : '本部へ送る'}</button></div>
    </form>
  );
}

function Detail({ m, canUpdate, onUpdate, onBack }: {
  m: Message; canUpdate: boolean; onUpdate: (m: Message, next: 'open' | 'closed', note: string, noteOnly?: boolean) => Promise<void>; onBack: () => void;
}) {
  const [note, setNote] = useState(m.note ?? '');
  const [busy, setBusy] = useState(false);
  const go = async (next: 'open' | 'closed', noteOnly = false) => { setBusy(true); await onUpdate(m, next, note, noteOnly); setBusy(false); };
  return (
    <div className="stack">
      <button type="button" className="btn-ghost inbox__back" onClick={onBack}><Icon name="back" size={16} />一覧へ戻る</button>
      <div>
        <span className="muted">{m.hotelName}</span>
        <h2 className="inbox__code">{m.subject}</h2>
        <span className={`badge ${m.status === 'open' ? 'confirmed' : 'checked_in'}`}>{m.status === 'open' ? '未対応' : '対応済み'}</span>
      </div>
      <dl className="confirm-list">
        <dt>施設</dt><dd>{m.hotelName}</dd>
        <dt>送った人</dt><dd>{m.sender}</dd>
        <dt>受付日時</dt><dd>{new Date(m.createdAt).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })}</dd>
      </dl>
      <div className="inbox__text">{m.body}</div>
      {canUpdate ? (
        <>
          <label>対応メモ（施設にも見えます）<textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} rows={4} placeholder="例：12/10 ボタンを直しました" /></label>
          <div className="row">
            {m.status === 'open'
              ? <button onClick={() => go('closed')} disabled={busy}>{busy ? '保存中…' : '対応済みにする'}</button>
              : <button className="secondary" onClick={() => go('open')} disabled={busy}>{busy ? '保存中…' : '未対応に戻す'}</button>}
            <button className="secondary" onClick={() => go(m.status, true)} disabled={busy || note === (m.note ?? '')}>メモだけ保存</button>
          </div>
        </>
      ) : (
        <dl className="confirm-list"><dt>本部の対応メモ</dt><dd>{m.note ?? 'まだありません'}</dd></dl>
      )}
    </div>
  );
}
