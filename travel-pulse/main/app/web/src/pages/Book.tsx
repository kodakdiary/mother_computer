// 予約：入力 → 確認 → 完了。右側に予約内容のまとめを常に表示
// 通常：/book?hotel=&room=&checkIn=&checkOut=&guests=
// タイムセール：/book?campaign=<コード>&guests=
import { useEffect, useState } from 'react';
import { addDays, api, ApiError, newRequestKey, yen, type Reservation } from '../api';
import { Icon, jpDate, loadHotels, nightsBetween, Steps } from '../components/ui';
import { HOTEL_CONTENT, photoImg, SIZES } from '../content/hotels';
import { Link, navigate, useLocation } from '../router';

interface Plan {
  hotelCode: string; hotelName: string; roomTypeId: number; roomCode: string; roomName: string;
  checkIn: string; checkOut: string; nights: number; guests: number; price: number; campaignCode?: string; campaignTitle?: string;
}
interface Room { roomTypeId: number; code: string; name: string; capacity: number; available: number; totalPrice: number }
interface Campaign { code: string; title: string; hotelCode: string; hotelName: string; roomTypeId: number; roomTypeName: string; stayDate: string; price: number; remaining: number }

export function Book() {
  const { query } = useLocation();
  const [plan, setPlan] = useState<Plan | null>(null);
  const [loadError, setLoadError] = useState('');
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [form, setForm] = useState({ name: '', email: '', phone: '', agree: false });
  const [done, setDone] = useState<Reservation | null>(null);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  // 確定の直前に満室になったら、同じ日程でほかのお部屋を選び直せるようにする
  const [soldOut, setSoldOut] = useState(false);
  // 二重送信・再送でも予約が1件になるよう、画面ごとに1つのキーを使い回す
  const [idemKey] = useState(newRequestKey);
  const guests = Number(query.get('guests')) || 2;

  useEffect(() => {
    const campaign = query.get('campaign');
    (async () => {
      if (campaign) {
        const [{ campaigns }, { sale }, hotels] = await Promise.all([
          api<{ campaigns: Campaign[] }>('/api/campaigns'), api<{ sale: { items: Campaign[] } | null }>('/api/sale'), loadHotels()]);
        const c = [...(sale?.items ?? []), ...campaigns].find((x) => x.code === campaign);
        if (!c) throw new Error('このタイムセールは終了したか、見つかりません');
        const roomCode = hotels.find((h) => h.code === c.hotelCode)?.roomTypes.find((r) => r.id === c.roomTypeId)?.code ?? '';
        setPlan({ hotelCode: c.hotelCode, hotelName: c.hotelName, roomTypeId: c.roomTypeId, roomCode, roomName: c.roomTypeName,
          checkIn: c.stayDate, checkOut: addDays(c.stayDate, 1), nights: 1, guests, price: c.price, campaignCode: c.code, campaignTitle: c.title });
        return;
      }
      const hotel = query.get('hotel') ?? '';
      const room = query.get('room') ?? '';
      const checkIn = query.get('checkIn') ?? '';
      const checkOut = query.get('checkOut') ?? '';
      const qs = new URLSearchParams({ hotel, checkIn, checkOut, guests: String(guests) });
      const a = await api<{ hotel: { code: string; name: string }; nights: number; rooms: Room[] }>(`/api/availability?${qs}`);
      const r = a.rooms.find((x) => x.code === room);
      if (!r) throw new Error('このお部屋は選べません。ホテルの画面からお選びください');
      if (r.available === 0) throw new Error('申し訳ありません。このお部屋は満室になりました');
      setPlan({ hotelCode: a.hotel.code, hotelName: a.hotel.name, roomTypeId: r.roomTypeId, roomCode: r.code, roomName: r.name,
        checkIn, checkOut, nights: a.nights, guests, price: r.totalPrice });
    })().catch((e) => setLoadError((e as Error).message));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function submit() {
    if (!plan) return;
    setError('');
    setSoldOut(false);
    setSending(true);
    try {
      const r = await api<{ reservation: Reservation }>('/api/reservations', {
        method: 'POST',
        headers: { 'idempotency-key': idemKey },
        json: { roomTypeId: plan.roomTypeId, checkIn: plan.checkIn, checkOut: plan.checkOut, guests: plan.guests,
          name: form.name, email: form.email, phone: form.phone, campaignCode: plan.campaignCode },
      });
      setDone(r.reservation);
      setStep(3);
      scrollTo(0, 0);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : '通信に失敗しました。時間をおいてお試しください');
      setSoldOut(err instanceof ApiError && err.code === 'sold_out');
    } finally {
      setSending(false);
    }
  }

  if (loadError) {
    return (
      <div className="container page empty">
        <h1>ご予約を続けられません</h1>
        <p className="muted" role="alert">{loadError}</p>
        <Link className="btn" href="/">空室を探し直す</Link>
      </div>
    );
  }
  if (!plan) return <div className="container page"><div className="room-card room-card--skeleton" aria-hidden="true" /></div>;

  const c = HOTEL_CONTENT[plan.hotelCode];
  const roomPhoto = c?.rooms[plan.roomCode]?.photos[0] ?? c?.hero ?? '';
  const back = () => (plan.campaignCode ? navigate('/sale') : history.back());
  const chooseOther = () =>
    navigate(`/hotels/${plan.hotelCode}?${new URLSearchParams({ checkIn: plan.checkIn, checkOut: plan.checkOut, guests: String(plan.guests) })}`);

  return (
    <div className="container page page--book">
      <Steps current={step} />
      <div className="book-layout">
        <div className="book-main">
          {step === 1 && (
            <form className="card stack" onSubmit={(e) => { e.preventDefault(); setStep(2); scrollTo(0, 0); }}>
              <h1 className="book-title">お客様情報の入力</h1>
              <label>宿泊者のお名前<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required maxLength={100} autoComplete="name" placeholder="例：旅行 太郎" /></label>
              <label>メールアドレス<input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required maxLength={200} autoComplete="email" placeholder="例：taro@example.com" />
                <span className="hint">予約の確認・キャンセルに使います</span></label>
              <label>電話番号<input type="tel" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} required pattern="[0-9+\-\(\) ]{8,20}" autoComplete="tel" placeholder="例：090-1234-5678" /></label>
              <div className="info"><Icon name="card" size={16} /> お支払いは疑似決済です（実際の請求は発生しません）。</div>
              <div className="book-actions">
                <button type="button" className="secondary" onClick={back}><Icon name="back" size={16} />戻る</button>
                <button type="submit">確認画面へ<Icon name="arrow" size={16} /></button>
              </div>
            </form>
          )}

          {step === 2 && (
            <div className="card stack">
              <h1 className="book-title">ご予約内容の確認</h1>
              <dl className="confirm-list">
                <dt>お名前</dt><dd>{form.name}</dd>
                <dt>メールアドレス</dt><dd>{form.email}</dd>
                <dt>電話番号</dt><dd>{form.phone}</dd>
                <dt>ホテル</dt><dd>{plan.hotelName}</dd>
                <dt>お部屋</dt><dd>{plan.roomName}{plan.campaignTitle && <span className="badge sale-badge">タイムセール</span>}</dd>
                <dt>日程</dt><dd>{jpDate(plan.checkIn)} 〜 {jpDate(plan.checkOut)}（{plan.nights}泊）</dd>
                <dt>人数</dt><dd>大人 {plan.guests}名</dd>
                <dt>お支払い金額</dt><dd className="price">{yen(plan.price)}</dd>
              </dl>
              <label className="check"><input type="checkbox" checked={form.agree} onChange={(e) => setForm({ ...form, agree: e.target.checked })} />
                キャンセルポリシー（宿泊日の前日まで無料）に同意します</label>
              {error && <p className="error" role="alert">{error}</p>}
              {soldOut && <button type="button" className="secondary" onClick={chooseOther}>ほかのお部屋を選ぶ<Icon name="arrow" size={16} /></button>}
              <div className="book-actions">
                <button type="button" className="secondary" onClick={() => setStep(1)} disabled={sending}><Icon name="back" size={16} />入力に戻る</button>
                <button type="button" onClick={submit} disabled={!form.agree || sending}>{sending ? '予約しています…' : '予約を確定する'}</button>
              </div>
            </div>
          )}

          {step === 3 && done && (
            <div className="card stack done">
              <div className="done__icon"><Icon name="check" size={32} /></div>
              <h1 className="book-title">ご予約が確定しました</h1>
              <p className="muted">ご予約ありがとうございます。当日のご来館をお待ちしております。</p>
              <div className="done__code">
                <span className="muted">予約番号</span>
                <strong>{done.code}</strong>
              </div>
              <p className="muted">予約の確認・キャンセルには、予約番号とメールアドレス（{done.email}）が必要です。控えておいてください。</p>
              <div className="book-actions">
                <Link className="btn btn-secondary" href="/lookup">予約の確認・キャンセル</Link>
                <Link className="btn" href="/">トップへ戻る</Link>
              </div>
            </div>
          )}
        </div>

        <aside className="card summary">
          {roomPhoto && <img {...photoImg(roomPhoto, SIZES.summary)} alt="" className="summary__photo" />}
          <div className="summary__body">
            <strong>{plan.hotelName}</strong>
            <span>{plan.roomName}</span>
            {plan.campaignTitle && <span className="badge sale-badge">{plan.campaignTitle}</span>}
            <dl>
              <dt>チェックイン</dt><dd>{jpDate(plan.checkIn)} 15:00〜</dd>
              <dt>チェックアウト</dt><dd>{jpDate(plan.checkOut)} 〜11:00</dd>
              <dt>宿泊</dt><dd>{nightsBetween(plan.checkIn, plan.checkOut)}泊・大人{plan.guests}名</dd>
            </dl>
            <div className="summary__total"><span>合計（税込）</span><span className="price">{yen(done?.totalAmount ?? plan.price)}</span></div>
            <p className="summary__policy"><Icon name="clock" size={14} />宿泊日の前日まで無料キャンセル</p>
          </div>
        </aside>
      </div>
    </div>
  );
}
