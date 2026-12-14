// 予約の確認・キャンセル（予約番号とメールアドレスの両方が一致したときだけ表示）
import { useState } from 'react';
import { api, STATUS_LABEL, yen, type Reservation } from '../api';
import { Icon, jpDate } from '../components/ui';
import { HOTEL_CONTENT, photoImg, SIZES } from '../content/hotels';
import { Link } from '../router';

export function Lookup() {
  const [code, setCode] = useState('');
  const [email, setEmail] = useState('');
  const [r, setR] = useState<Reservation | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  async function lookup(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setMessage('');
    setBusy(true);
    try {
      setR((await api<{ reservation: Reservation }>('/api/reservations/lookup', { method: 'POST', json: { code: code.trim().toUpperCase(), email } })).reservation);
    } catch (err) {
      setR(null);
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    if (!r || !confirm('この予約をキャンセルします。よろしいですか？')) return;
    setError('');
    setBusy(true);
    try {
      setR((await api<{ reservation: Reservation }>('/api/reservations/cancel', { method: 'POST', json: { code: r.code, email } })).reservation);
      setMessage('キャンセルしました。お支払い額は全額返金されます（疑似決済）。');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const content = r ? HOTEL_CONTENT[r.hotelCode] : undefined;
  return (
    <div className="container page page--narrow">
      <header className="page-head">
        <h1>予約の確認・キャンセル</h1>
        <p className="muted">予約完了時にお知らせした予約番号と、ご予約時のメールアドレスを入力してください。</p>
      </header>
      <form className="card row" onSubmit={lookup}>
        <label>予約番号<input value={code} onChange={(e) => setCode(e.target.value)} required maxLength={20} placeholder="例：AB12CD34EF" autoComplete="off" /></label>
        <label>メールアドレス<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" /></label>
        <button type="submit" disabled={busy}><Icon name="search" size={16} />確認する</button>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
      {message && <p className="success">{message}</p>}
      {r && (
        <article className="card reservation">
          {content && <img className="reservation__photo" {...photoImg(content.hero, SIZES.reservation)} alt="" />}
          <div className="reservation__body">
            <div className="reservation__head">
              <span className="muted">予約番号</span>
              <strong className="reservation__code">{r.code}</strong>
              <span className={`badge ${r.status}`}>{STATUS_LABEL[r.status]}</span>
            </div>
            <dl className="confirm-list">
              <dt>ホテル</dt><dd>{r.hotelName}</dd>
              <dt>お部屋</dt><dd>{r.roomTypeName}</dd>
              <dt>日程</dt><dd>{jpDate(r.checkIn)} 〜 {jpDate(r.checkOut)}（{r.nights}泊・大人{r.guests}名）</dd>
              <dt>お名前</dt><dd>{r.guestName} 様</dd>
              <dt>お支払い金額</dt><dd className="price">{yen(r.totalAmount)}</dd>
            </dl>
            {r.status === 'checked_in' && (
              <div className="book-actions">
                <span className="muted">ご宿泊ありがとうございます。よろしければ口コミをお寄せください。</span>
                <Link className="btn btn-secondary" href={`/reviews/new?code=${encodeURIComponent(r.code)}`}>口コミを書く</Link>
              </div>
            )}
            {r.status === 'confirmed' && (
              <div className="book-actions">
                <span className="muted"><Icon name="clock" size={14} /> 宿泊日の前日まで無料でキャンセルできます</span>
                <button className="danger" onClick={cancel} disabled={busy}>この予約をキャンセルする</button>
              </div>
            )}
          </div>
        </article>
      )}
    </div>
  );
}
