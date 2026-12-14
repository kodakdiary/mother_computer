// 口コミの管理：表示中／非表示の切り替え・返信（ホテルからの返信はお客様の画面に出る）。
// 非表示は戻せる（消さない）。口コミの文章は文字としてそのまま表示する（HTML として解釈しない）
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { Icon } from '../components/ui';
import { ConfirmDialog, PageHeader, useAdminHotel, useToast } from './shared';

interface AdminReview {
  id: number; score: number; travelerType: string; title: string; good: string; bad: string | null; nickname: string;
  reply: string | null; repliedAt: string | null; createdAt: string; roomTypeName: string; stayedMonth: string;
  hidden: boolean; reservationCode: string; guestName: string;
  cleanliness: number; location: number; staff: number; facilities: number; comfort: number; value: number;
}
const TRAVELER: Record<string, string> = { solo: '一人旅', couple: 'カップル', family: '家族', friends: '友人', business: '出張' };
const CATS: [keyof AdminReview, string][] = [['cleanliness', '清潔さ'], ['location', '立地'], ['staff', 'スタッフ'], ['facilities', '設備'], ['comfort', '快適さ'], ['value', 'コスパ']];
type Filter = 'false' | 'true' | '';

export function AdminReviews({ onAuthError }: { onAuthError: (e: unknown) => void }) {
  const { hotel } = useAdminHotel();
  const toast = useToast();
  const [filter, setFilter] = useState<Filter>('false');
  const [rows, setRows] = useState<AdminReview[] | null>(null);
  const [error, setError] = useState('');
  const [hideTarget, setHideTarget] = useState<AdminReview | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);

  async function load() {
    const my = ++seq.current;
    setError('');
    try {
      const r = await api<{ reviews: AdminReview[] }>(`/api/admin/reviews?${new URLSearchParams({ hotel, hidden: filter })}`, { admin: true });
      if (my === seq.current) setRows(r.reviews);
    } catch (e) {
      if (my !== seq.current) return;
      onAuthError(e);
      setError((e as Error).message);
    }
  }
  useEffect(() => { setRows(null); load(); }, [hotel, filter]); // eslint-disable-line react-hooks/exhaustive-deps

  async function setHidden(r: AdminReview, hidden: boolean) {
    setBusy(true);
    try {
      await api(`/api/admin/reviews/${r.id}/${hidden ? 'hide' : 'show'}`, { method: 'POST', admin: true });
      toast(hidden ? '口コミを非表示にしました（お客様の画面と評価から外れます）' : '口コミを再表示しました');
      setHideTarget(null);
      await load();
    } catch (e) {
      onAuthError(e);
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PageHeader title="口コミ" sub="お客様が投稿した口コミ（チェックイン済みの予約のみ）。返信はお客様の画面に表示されます。問題のある口コミは非表示にできます（あとで戻せます）。">
        <button className="secondary" onClick={load}><Icon name="clock" size={16} />再読み込み</button>
      </PageHeader>
      <div className="toolbar">
        <div className="tabs" role="tablist" aria-label="表示の状態">
          {([['false', '表示中'], ['true', '非表示'], ['', 'すべて']] as [Filter, string][]).map(([v, l]) => (
            <button key={v || 'all'} role="tab" aria-selected={filter === v} className={filter === v ? 'is-on' : ''} onClick={() => setFilter(v)}>{l}</button>
          ))}
        </div>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {!rows && !error && <div className="panel"><div className="chart-skeleton chart-skeleton--short" /></div>}
      {rows && rows.length === 0 && <div className="panel empty"><p className="muted">該当する口コミはありません。</p></div>}
      <div className="admin-reviews">
        {rows?.map((r) => <ReviewItem key={r.id} r={r} busy={busy} onHide={() => setHideTarget(r)} onShow={() => setHidden(r, false)} onAuthError={onAuthError} onSaved={load} />)}
      </div>
      {hideTarget && (
        <ConfirmDialog
          title="この口コミを非表示にしますか？"
          body={<p>「{hideTarget.title}」（{hideTarget.nickname}）を、お客様の画面と評価の計算から外します。あとで「非表示」タブから再表示できます。</p>}
          okLabel="非表示にする" danger busy={busy}
          onOk={() => setHidden(hideTarget, true)} onCancel={() => setHideTarget(null)}
        />
      )}
    </>
  );
}

function ReviewItem({ r, busy, onHide, onShow, onAuthError, onSaved }: {
  r: AdminReview; busy: boolean; onHide: () => void; onShow: () => void; onAuthError: (e: unknown) => void; onSaved: () => Promise<void>;
}) {
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [reply, setReply] = useState(r.reply ?? '');
  const [saving, setSaving] = useState(false);
  async function save(text: string) {
    setSaving(true);
    try {
      await api(`/api/admin/reviews/${r.id}/reply`, { method: 'PUT', admin: true, json: { reply: text } });
      toast(text.trim() ? '返信を保存しました（お客様の画面に表示されます）' : '返信を取り消しました');
      setEditing(false);
      await onSaved();
    } catch (e) {
      onAuthError(e);
      toast((e as Error).message, 'error');
    } finally {
      setSaving(false);
    }
  }
  return (
    <article className={`panel admin-review ${r.hidden ? 'is-hidden' : ''}`}>
      <header className="admin-review__head">
        <span className="admin-review__score">{r.score}</span>
        <div>
          <strong>{r.title}</strong>
          <span className="muted">{r.nickname}・{TRAVELER[r.travelerType] ?? r.travelerType}・{r.roomTypeName}・{new Date(r.createdAt).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo' })} 投稿</span>
        </div>
        {r.hidden && <span className="badge cancelled">非表示</span>}
      </header>
      <dl className="admin-review__cats">
        {CATS.map(([k, l]) => <div key={k}><dt>{l}</dt><dd>{r[k] as number}</dd></div>)}
      </dl>
      <p className="admin-review__text"><span className="review__mark review__mark--good" aria-label="良かった点">＋</span>{r.good}</p>
      {r.bad && <p className="admin-review__text"><span className="review__mark" aria-label="気になった点">−</span>{r.bad}</p>}
      <p className="muted admin-review__meta">予約 <span className="mono">{r.reservationCode}</span>・{r.guestName} 様（お客様の画面には出ません）</p>
      {editing ? (
        <div className="stack">
          <label>ホテルからの返信<textarea value={reply} onChange={(e) => setReply(e.target.value)} maxLength={1000} rows={4} /></label>
          <div className="row">
            <button onClick={() => save(reply)} disabled={saving || !reply.trim()}>{saving ? '保存中…' : '返信を保存'}</button>
            <button className="secondary" onClick={() => { setEditing(false); setReply(r.reply ?? ''); }}>やめる</button>
            {r.reply && <button className="btn-ghost" onClick={() => save('')} disabled={saving}>返信を取り消す</button>}
          </div>
        </div>
      ) : (
        <>
          {r.reply && <div className="review__reply"><strong>ホテルからの返信</strong><p>{r.reply}</p></div>}
          <div className="row admin-review__actions">
            <button className="secondary small" onClick={() => setEditing(true)}>{r.reply ? '返信を直す' : '返信する'}</button>
            {r.hidden
              ? <button className="secondary small" onClick={onShow} disabled={busy}>再表示する</button>
              : <button className="danger small" onClick={onHide} disabled={busy}>非表示にする</button>}
          </div>
        </>
      )}
    </article>
  );
}
