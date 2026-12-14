// お問い合わせ：種類・ホテル（任意）・予約番号（任意）・本文 → 受付番号を表示。
// メールは送らない（デモ）。届いた内容はホテルの管理画面の受信箱に入る
import { useState, useEffect } from 'react';
import { api, ApiError, newRequestKey } from '../api';
import { Icon, useHotelList } from '../components/ui';
import { Link, useLocation } from '../router';

// 混んでいて応答が返らないときは、同じ送信をもう一度だけ送る
const RESEND_AFTER_MS = 6000;

const CATEGORY_LABEL: Record<string, string> = {
  reservation: 'ご予約について', cancel: 'キャンセル・変更について', facility: '設備・サービスについて', payment: 'お支払いについて', other: 'その他',
};

export function Contact() {
  const { query } = useLocation();
  const hotels = useHotelList();
  const [category, setCategory] = useState('reservation');
  const preset = query.get('hotel') ?? '';
  const [hotel, setHotel] = useState('');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [reservationCode, setReservationCode] = useState('');
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState<string | null>(null);
  // 送信の ID（このページを開くたびに1つ。送り直しでも同じ ID）
  const [clientRequestId] = useState(newRequestKey);
  // URL の ?hotel= が一覧に無いコードなら「指定しない」に戻す（画面は「指定しない」なのに不正な値を送って 400 になっていた）
  useEffect(() => { if (hotels.length && hotel && !hotels.some((h) => h.code === hotel)) setHotel(''); }, [hotels, hotel]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const json = { category, hotel: hotel || undefined, name, email, reservationCode: reservationCode || undefined, body, clientRequestId };
      const send = () => api<{ inquiry: { code: string } }>('/api/inquiries', { method: 'POST', json, signal: AbortSignal.timeout(RESEND_AFTER_MS) });
      const r = await send().catch((err) => {
        if (err instanceof ApiError && err.code === 'network') return send();
        throw err;
      });
      setDone(r.inquiry.code);
      scrollTo(0, 0);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <div className="container page page--narrow">
        <section className="card done">
          <Icon name="check" size={36} />
          <h1 className="page-title">お問い合わせを受け付けました</h1>
          <p>受付番号</p>
          <p className="done__code"><strong>{done}</strong></p>
          <p className="muted">担当者が確認してご連絡します。このサイトはデモのため、確認のメールは送信されません。受付番号を控えてください。</p>
          <Link className="btn btn-secondary" href="/help">ヘルプへ戻る</Link>
        </section>
      </div>
    );
  }

  return (
    <div className="container page page--narrow">
      <header className="page-head">
        <h1 className="page-title"><Icon name="mail" size={26} /> お問い合わせ</h1>
        <p className="muted">まずは <Link href="/help">よくある質問</Link> もご覧ください。ご予約の確認・キャンセルは <Link href="/lookup">こちら</Link> からすぐに手続きできます。</p>
      </header>
      <form className="card stack" onSubmit={submit}>
        <label>お問い合わせの種類
          <select value={category} onChange={(e) => setCategory(e.target.value)}>
            {Object.entries(CATEGORY_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        <label>ホテル（任意）
          <select value={hotel || preset} onChange={(e) => setHotel(e.target.value)}>
            <option value="">指定しない</option>
            {hotels.map((h) => <option key={h.code} value={h.code}>{h.name}</option>)}
          </select>
        </label>
        <div className="form-grid">
          <label>お名前<input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} required autoComplete="name" /></label>
          <label>メールアドレス<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} maxLength={200} required autoComplete="email" /></label>
        </div>
        <label>予約番号（任意）<input value={reservationCode} onChange={(e) => setReservationCode(e.target.value)} maxLength={20} placeholder="例：AB23CD45EF" autoComplete="off" /></label>
        <label>お問い合わせ内容<textarea value={body} onChange={(e) => setBody(e.target.value)} maxLength={2000} rows={6} required /><span className="muted counter">{body.length} / 2000</span></label>
        {error && <p className="error" role="alert">{error}</p>}
        <button type="submit" disabled={busy}>{busy ? '送信中…' : '送信する'}</button>
      </form>
    </div>
  );
}
