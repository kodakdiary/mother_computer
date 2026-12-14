// タイムセール：期間と状態（開始前・開催中・終了）、開始・終了までのカウントダウン、写真つきのカード（単発のセールは残り室数のゲージつき）
import { useEffect, useState } from 'react';
import { api, yen } from '../api';
import { Icon, jpDate, loadHotels } from '../components/ui';
import { refreshSale, SaleBadge, salePeriod, useSale, type Sale as SaleInfo, type SaleItem, type SaleState } from '../components/sale';
import { HOTEL_CONTENT, photoImg, SIZES } from '../content/hotels';
import { navigate } from '../router';

interface Campaign {
  code: string; title: string; hotelCode: string; hotelName: string; roomTypeId: number; roomTypeName: string;
  stayDate: string; price: number; quota: number; remaining: number; startsAt: string; endsAt: string;
}

const fmt = (iso: string) => new Date(iso).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function countdown(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const hh = String(Math.floor((s % 86400) / 3600)).padStart(2, '0');
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${d > 0 ? `${d}日 ` : ''}${hh}:${mm}:${ss}`;
}

export function Sale() {
  const { sale, loaded } = useSale();
  const [list, setList] = useState<Campaign[] | null>(null);
  const [roomCodes, setRoomCodes] = useState<Record<number, string>>({});
  const [error, setError] = useState('');
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const load = () => api<{ campaigns: Campaign[] }>('/api/campaigns').then((r) => { setList(r.campaigns); setError(''); }).catch((e) => setError(e.message));
    load();
    loadHotels().then((hs) => setRoomCodes(Object.fromEntries(hs.flatMap((h) => h.roomTypes.map((r) => [r.id, r.code]))))).catch(() => {});
    const tick = setInterval(() => setNow(Date.now()), 1000); // カウントダウンは毎秒
    const poll = setInterval(() => { load(); void refreshSale(); }, 5000); // 残り室数は5秒ごと
    return () => { clearInterval(tick); clearInterval(poll); };
  }, []);

  const inSale = new Set(sale?.items.map((i) => i.code) ?? []);
  const others = list?.filter((c) => !inSale.has(c.code)) ?? [];
  const photoOf = (hotelCode: string, roomTypeId: number) => {
    const content = HOTEL_CONTENT[hotelCode];
    return content?.rooms[roomCodes[roomTypeId] ?? '']?.photos[0] ?? content?.hero ?? '';
  };

  return (
    <div className="container page">
      {sale ? <SaleHero sale={sale} now={now} /> : (
        <header className="page-head">
          <p className="eyebrow">LIMITED TIME SALE</p>
          <h1>タイムセール</h1>
          <p className="muted">開始時刻から先着順で受け付けます。上限の室数に達し次第、終了します。</p>
        </header>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      {loaded && list && !sale?.items.length && others.length === 0 && <div className="empty card"><p>現在、予定されているタイムセールはありません。</p></div>}
      {sale && sale.items.length > 0 && (
        <section className="section sale-section" aria-label={`${sale.title}の対象のお部屋`}>
          <div className="sale-grid">
            {sale.items.map((c) => <SaleCard key={c.code} c={c} state={sale.state} img={photoOf(c.hotelCode, c.roomTypeId)} />)}
          </div>
        </section>
      )}
      {others.length > 0 && (
        <section className="section sale-section">
          {sale && <div className="section__head"><h2>そのほかのセール</h2></div>}
          <div className="sale-grid">
            {others.map((c) => <OtherCard key={c.code} c={c} now={now} img={photoOf(c.hotelCode, c.roomTypeId)} />)}
          </div>
        </section>
      )}
    </div>
  );
}

function SaleHero({ sale, now }: { sale: SaleInfo; now: number }) {
  const left = sale.state === 'before' ? Date.parse(sale.startsAt) - now : sale.state === 'during' ? Date.parse(sale.endsAt) - now : 0;
  return (
    <header className={`sale-hero sale-hero--${sale.state}`}>
      <p className="sale-hero__eyebrow">LIMITED TIME SALE</p>
      <h1 className="sale-hero__title">{sale.title}</h1>
      <p className="sale-hero__period"><span>期間</span><strong>{salePeriod(sale)}</strong><span className="sale-hero__tz">（日本時間）</span></p>
      <div className="sale-hero__state">
        {sale.state === 'after' ? <span className="badge sale-flag sale-flag--ended">終了しました</span> : <SaleBadge state={sale.state} />}
        {sale.state === 'before' && <p className="countdown"><Icon name="clock" size={16} />開始まで <strong>{left > 0 ? countdown(left) : 'まもなく開始'}</strong></p>}
        {sale.state === 'during' && <p className="countdown"><Icon name="clock" size={16} />終了まで <strong>{left > 0 ? countdown(left) : 'まもなく終了'}</strong></p>}
        {sale.state === 'after' && <p className="muted">このタイムセールは終了しました。たくさんのご利用ありがとうございました。</p>}
      </div>
      <p className="muted sale-hero__note">開始時刻から先着順で受け付けます。各お部屋とも、上限の室数に達し次第終了します。</p>
    </header>
  );
}

function SaleCard({ c, state, img }: { c: SaleItem; state: SaleState; img: string }) {
  const soldOut = c.remaining === 0;
  const open = state === 'during' && !soldOut;
  const label = soldOut ? '完売' : state === 'during' ? '受付中' : state === 'before' ? '開始前' : '終了';
  return (
    <article className={`sale-card ${soldOut || state === 'after' ? 'sale-card--soldout' : ''}`}>
      <div className="sale-card__photo">
        {img && <img {...photoImg(img, SIZES.sale)} alt="" loading="lazy" />}
        <span className={`sale-card__state ${open ? 'is-live' : ''}`}>{label}</span>
      </div>
      <div className="sale-card__body">
        <h2 className="sale-card__title">{c.title}</h2>
        <p className="muted">{c.hotelName}／{c.roomTypeName}・{jpDate(c.stayDate)} 1泊</p>
        <div className="sale-card__price"><span className="price">{yen(c.price)}</span><span className="muted">1泊・1室</span></div>
        <p className="gauge__text"><SaleBadge state={state} /></p>
        <button disabled={soldOut || state === 'after'} onClick={() => navigate(`/book?${new URLSearchParams({ campaign: c.code, guests: '2' })}`)}>
          {soldOut ? '完売しました' : state === 'after' ? '受付は終了しました' : 'このセールで予約する'}
        </button>
      </div>
    </article>
  );
}

// 催しに入っていない単発のセール（管理画面から作ったもの）
function OtherCard({ c, now, img }: { c: Campaign; now: number; img: string }) {
  const started = Date.parse(c.startsAt) <= now;
  const soldOut = c.remaining === 0;
  const pct = Math.round(((c.quota - c.remaining) / c.quota) * 100);
  return (
    <article className={`sale-card ${soldOut ? 'sale-card--soldout' : ''}`}>
      <div className="sale-card__photo">
        {img && <img {...photoImg(img, SIZES.sale)} alt="" loading="lazy" />}
        <span className={`sale-card__state ${started && !soldOut ? 'is-live' : ''}`}>
          {soldOut ? '完売' : started ? '受付中' : '開始前'}
        </span>
      </div>
      <div className="sale-card__body">
        <h2 className="sale-card__title">{c.title}</h2>
        <p className="muted">{c.hotelName}／{c.roomTypeName}・{jpDate(c.stayDate)} 1泊</p>
        <div className="sale-card__price"><span className="price">{yen(c.price)}</span><span className="muted">1泊・1室</span></div>
        <div className="gauge" aria-label={`残り ${c.remaining} / ${c.quota} 室`}>
          <div className="gauge__bar" style={{ width: `${pct}%` }} />
        </div>
        <p className="gauge__text"><span>残り <strong>{c.remaining}</strong> / {c.quota} 室</span>
          <span className="muted">{started ? `〜${fmt(c.endsAt)}` : `${fmt(c.startsAt)} 開始`}</span></p>
        {!started && !soldOut && <p className="countdown"><Icon name="clock" size={16} />開始まで <strong>{countdown(Date.parse(c.startsAt) - now)}</strong></p>}
        <button disabled={!started || soldOut} onClick={() => navigate(`/book?${new URLSearchParams({ campaign: c.code, guests: '2' })}`)}>
          {soldOut ? '完売しました' : started ? 'このセールで予約する' : '開始までお待ちください'}
        </button>
      </div>
    </article>
  );
}
