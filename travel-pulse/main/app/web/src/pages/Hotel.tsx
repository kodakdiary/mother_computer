// ホテル詳細：パンくず → 写真ギャラリー → 概要・設備 → 部屋の一覧（写真・広さ・ベッド・料金・残り室数）→ 口コミ → 周辺のホテル
import { useEffect, useRef, useState } from 'react';
import { api, yen } from '../api';
import { AmenityList, Breadcrumbs, defaultQuery, FavButton, Icon, jpDate, loadHotels, Score, SearchBox, Stars, toQueryString, type HotelLite, type SearchQuery } from '../components/ui';
import { areaTrail, isSameAsParent, isWithin } from '../content/areas';
import { HOTEL_CONTENT, KIND_LABEL, photoImg, SIZES, type HotelContent, type RoomContent } from '../content/hotels';
import { CATEGORIES, summarize, TRAVELER_JA, type PostedReview, type PostedStats } from '../content/reviews';
import { Link, navigate, useLocation } from '../router';
import { SaleBadge, useSale, type SaleItem, type SaleState } from '../components/sale';

interface Room { roomTypeId: number; code: string; name: string; capacity: number; available: number; totalPrice: number }
interface Avail { hotel: { code: string; name: string }; nights: number; rooms: Room[] }

export function HotelPage({ code }: { code: string }) {
  const { query } = useLocation();
  const q = defaultQuery(query);
  const key = toQueryString(q);
  const c = HOTEL_CONTENT[code];
  const [name, setName] = useState('');
  const [all, setAll] = useState<HotelLite[]>([]);
  // 口コミ（最初の20件と集計）。読めなくても部屋の表示は続ける
  const [posted, setPosted] = useState<{ reviews: PostedReview[]; stats: PostedStats } | null>(null);
  const [postedFailed, setPostedFailed] = useState(false);
  useEffect(() => {
    let alive = true;
    setPosted(null);
    setPostedFailed(false);
    api<{ reviews: PostedReview[]; stats: PostedStats }>(`/api/hotels/${code}/reviews?limit=${REVIEW_PAGE}`)
      .then((r) => { if (alive) setPosted(r); })
      .catch(() => { if (alive) setPostedFailed(true); });
    return () => { alive = false; };
  }, [code]);
  const sum = summarize(posted?.stats ?? null);
  const [avail, setAvail] = useState<Avail | null>(null);
  const [error, setError] = useState('');
  const [viewer, setViewer] = useState<{ list: string[]; i: number } | null>(null);
  const { sale } = useSale();
  const deals = sale?.items.filter((i) => i.hotelCode === code) ?? [];

  useEffect(() => {
    loadHotels().then((hs) => { setAll(hs); setName(hs.find((h) => h.code === code)?.name ?? ''); }).catch(() => {});
  }, [code]);
  // 空室を読み直す（日程・人数・ホテルが変わるたび）
  async function loadRooms() {
    setAvail(null);
    setError('');
    const qs = new URLSearchParams({ hotel: code, checkIn: q.checkIn, checkOut: q.checkOut, guests: String(q.guests) });
    try {
      const r = await api<Avail>(`/api/availability?${qs}`);
      setAvail(r);
      setName(r.hotel.name);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  useEffect(() => { void loadRooms(); }, [code, key]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!c) {
    return (
      <div className="container page empty">
        <h1>ホテルが見つかりません</h1>
        <Link className="btn" href="/">トップへ戻る</Link>
      </div>
    );
  }

  // ギャラリー：館内の写真のあとに客室の写真（重複は1回だけ）
  const pics = [...new Set([...c.gallery, ...Object.values(c.rooms).flatMap((r) => r.photos)])];
  const book = (r: Room) =>
    navigate(`/book?${new URLSearchParams({ hotel: code, room: r.code, checkIn: q.checkIn, checkOut: q.checkOut, guests: String(q.guests) })}`);

  return (
    <>
      <div className="searchbar-band">
        <div className="container"><SearchBox initial={q} key={key} showArea={false} /></div>
      </div>
      <div className="container page page--hotel">
        <Breadcrumbs area={c.areaSlug} current={name || '…'} q={q} />

        <header className="hotel-head">
          <div>
            <p className="hotel-card__area"><Icon name="pin" size={14} />{c.area}<span className="kind-tag">{KIND_LABEL[c.kind]}</span></p>
            <h1 className="hotel-head__name">{name} <Stars n={c.stars} /> <FavButton code={code} name={name || code} />{deals.length > 0 && <SaleBadge state={sale?.state} />}</h1>
            <p className="muted">{c.address}</p>
          </div>
          {posted && <a href="#reviews" className="score-link" aria-label="口コミを見る"><Score rating={sum.rating} reviews={sum.count} /></a>}
        </header>

        <div className="gallery">
          {pics.slice(0, 5).map((p, i) => (
            <button key={p} type="button" className={`gallery__item ${i === 0 ? 'gallery__item--main' : ''}`} onClick={() => setViewer({ list: pics, i })}
              aria-label={`写真 ${i + 1} を大きく見る`}>
              <img {...photoImg(p, i === 0 ? SIZES.main : SIZES.thumb)} alt="" loading={i === 0 ? 'eager' : 'lazy'} />
              {i === 4 && pics.length > 5 && <span className="gallery__more">すべての写真（{pics.length}枚）</span>}
            </button>
          ))}
        </div>

        <div className="hotel-layout">
          <section className="hotel-about">
            <h2 className="hotel-about__catch">{c.catch}</h2>
            <p>{c.description}</p>
            <h3>主な設備・サービス</h3>
            <AmenityList items={c.amenities} />
          </section>
          <aside className="card hotel-facts">
            <h3>ホテル情報</h3>
            <dl>
              <dt>種類</dt><dd>{KIND_LABEL[c.kind]}</dd>
              <dt>アクセス</dt><dd>{c.access}</dd>
              <dt>チェックイン</dt><dd>{c.kind === 'ryokan' ? '15:00〜19:00' : '15:00〜24:00'}</dd>
              <dt>チェックアウト</dt><dd>{c.kind === 'ryokan' ? '〜10:00' : '〜11:00'}</dd>
              <dt>キャンセル</dt><dd>宿泊日の前日まで無料</dd>
            </dl>
            <Link className="btn btn-secondary small" href={`/contact?hotel=${code}`}><Icon name="mail" size={14} />この施設に問い合わせる</Link>
          </aside>
        </div>

        <section className="section" id="rooms">
          <div className="section__head">
            <h2>お部屋を選ぶ</h2>
            <p className="muted">{jpDate(q.checkIn)} 〜 {jpDate(q.checkOut)}・{avail?.nights ?? ''}泊・大人{q.guests}名</p>
          </div>
          {error && <p className="error" role="alert">{error}</p>}
          {!avail && !error && [0, 1].map((i) => <div key={i} className="room-card room-card--skeleton" aria-hidden="true" />)}
          {avail && avail.rooms.length === 0 && <div className="empty card"><p>この人数で泊まれるお部屋がありません。人数を変えてお試しください。</p></div>}
          {avail?.rooms.map((r) => (
            <RoomCard key={r.roomTypeId} room={r} content={c.rooms[r.code]} nights={avail.nights} guests={q.guests}
              deals={deals.filter((d) => d.roomTypeId === r.roomTypeId)} saleState={sale?.state}
              onBook={() => book(r)} onPhoto={(list, i) => setViewer({ list, i })} />
          ))}
        </section>

        <Reviews key={code} code={code} posted={posted} failed={postedFailed} />
        <Nearby key={code} code={code} c={c} all={all} q={q} />
      </div>
      {viewer && <PhotoViewer list={viewer.list} start={viewer.i} onClose={() => setViewer(null)} />}
    </>
  );
}

// 口コミ：総合点・項目別の点数・点数の分布 → 口コミ（旅行の種類で絞り込み・20件ずつ読む）
const REVIEW_PAGE = 20;
const stayed = (m: string) => `${Number(m.slice(0, 4))}年${Number(m.slice(5, 7))}月`;
function Reviews({ code, posted, failed }: { code: string; posted: { reviews: PostedReview[]; stats: PostedStats } | null; failed: boolean }) {
  const sum = summarize(posted?.stats ?? null);
  const [type, setType] = useState('');
  const [list, setList] = useState<PostedReview[] | null>(null); // 種類で絞ったとき・続きを読んだときの一覧（null＝最初の20件のまま）
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [more, setMore] = useState(false);
  const seq = useRef(0);
  const shown = list ?? posted?.reviews ?? [];
  const total = type ? null : sum.count;
  const canLoad = !done && shown.length >= REVIEW_PAGE && (total === null || shown.length < total);

  async function load(t: string, offset: number) {
    const my = ++seq.current;
    setBusy(true);
    setError('');
    try {
      const qs = new URLSearchParams({ limit: String(REVIEW_PAGE), offset: String(offset) });
      if (t) qs.set('type', t);
      const r = await api<{ reviews: PostedReview[] }>(`/api/hotels/${code}/reviews?${qs}`);
      if (my !== seq.current) return;
      setList((prev) => (offset === 0 ? r.reviews : [...(prev ?? posted?.reviews ?? []), ...r.reviews]));
      setDone(r.reviews.length < REVIEW_PAGE);
    } catch (e) {
      if (my === seq.current) setError((e as Error).message);
    } finally {
      if (my === seq.current) setBusy(false);
    }
  }
  function choose(t: string) {
    setType(t);
    setMore(false);
    setDone(false);
    if (!t) { seq.current++; setList(null); setBusy(false); return; }
    setList([]);
    void load(t, 0);
  }

  return (
    <section className="section reviews" id="reviews">
      <div className="section__head">
        <h2>宿泊者の口コミ</h2>
        {posted && <p className="muted">{sum.count ? `口コミ ${sum.count.toLocaleString()}件` : 'まだ口コミはありません'}</p>}
        <Link className="btn btn-secondary small reviews__write" href="/reviews/new"><Icon name="pen" size={14} />口コミを書く</Link>
      </div>
      {failed && <p className="error" role="alert">口コミを読み込めませんでした。時間をおいて再読み込みしてください。</p>}
      {posted && sum.count > 0 && (
        <div className="reviews__summary card">
          <div className="reviews__total">
            <Score rating={sum.rating} reviews={sum.count} />
          </div>
          <dl className="reviews__cats">
            {CATEGORIES.map((k) => (
              <div key={k} className="bar-row">
                <dt>{k}</dt>
                <dd><span className="bar"><span style={{ width: `${(sum.cats[k] ?? 0) * 10}%` }} /></span><strong>{(sum.cats[k] ?? 0).toFixed(1)}</strong></dd>
              </div>
            ))}
          </dl>
          <dl className="reviews__dist">
            {sum.dist.map((d) => (
              <div key={d.label} className="bar-row">
                <dt>{d.label}</dt>
                <dd><span className="bar bar--muted"><span style={{ width: `${d.ratio * 100}%` }} /></span><span className="muted">{Math.round(d.ratio * 100)}%</span></dd>
              </div>
            ))}
          </dl>
        </div>
      )}
      {posted && sum.count > 0 && (
        <div className="chips" role="group" aria-label="旅行の種類で絞り込み">
          <button type="button" className={!type ? 'is-on' : ''} aria-pressed={!type} onClick={() => choose('')}>すべて</button>
          {Object.entries(TRAVELER_JA).map(([k, t]) => <button key={k} type="button" className={type === k ? 'is-on' : ''} aria-pressed={type === k} onClick={() => choose(k)}>{t}</button>)}
        </div>
      )}
      <div className="review-list">
        {(more ? shown : shown.slice(0, 4)).map((r) => (
          <article key={r.id} className="review card">
            <header className="review__head">
              <span className="review__avatar" aria-hidden="true">{r.nickname.slice(0, 1)}</span>
              <div>
                <strong>{r.nickname}</strong>
                <span className="muted">{TRAVELER_JA[r.travelerType] ?? ''}・{stayed(r.stayedMonth)}宿泊{r.roomTypeName && `・${r.roomTypeName}`}</span>
              </div>
              <span className="review__score">{r.score.toFixed(1)}</span>
            </header>
            <h3 className="review__title">{r.title}</h3>
            <p className="review__good"><span className="review__mark review__mark--good" aria-label="良かった点">＋</span>{r.good}</p>
            {r.bad && <p className="review__bad"><span className="review__mark" aria-label="気になった点">−</span>{r.bad}</p>}
            {r.reply && (
              <div className="review__reply">
                <strong>ホテルからの返信</strong>
                <p>{r.reply}</p>
              </div>
            )}
          </article>
        ))}
      </div>
      {type && list && list.length === 0 && !busy && !error && <p className="muted">この旅行の種類の口コミはまだありません。</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {!more && shown.length > 4 && <button type="button" className="secondary" onClick={() => setMore(true)}>口コミをもっと見る</button>}
      {more && canLoad && <button type="button" className="secondary" disabled={busy} onClick={() => load(type, shown.length)}>{busy ? '読み込み中…' : `さらに${REVIEW_PAGE}件を読み込む`}</button>}
      {more && <button type="button" className="btn-ghost" onClick={() => setMore(false)}>閉じる</button>}
      <p className="muted reviews__note">口コミは、宿泊したお客様がこのサイトで投稿したものです。</p>
    </section>
  );
}

// 同じ都道府県の、ほかのホテル
function Nearby({ code, c, all, q }: { code: string; c: HotelContent; all: HotelLite[]; q: SearchQuery }) {
  const pref = areaTrail(c.areaSlug).find((a) => a.kind === 'pref');
  // 北海道・沖縄は都道府県と地方が同名。リンク先は地方のページ（同じ内容のページを2つ見せない）
  const prefLink = pref?.parent && isSameAsParent(pref) ? pref.parent : pref?.slug;
  const list = all.filter((h) => h.code !== code && HOTEL_CONTENT[h.code] && pref && isWithin(HOTEL_CONTENT[h.code]!.areaSlug, pref.slug));
  if (!pref || !list.length) return null;
  return (
    <section className="section">
      <div className="section__head section__head--row">
        <h2>{pref.name}のほかのホテル</h2>
        <Link href={`/areas/${prefLink}?${toQueryString({ ...q, area: '' })}`} className="panel__link">{pref.name}のホテルをすべて見る<Icon name="arrow" size={14} /></Link>
      </div>
      <div className="dest-grid">
        {list.slice(0, 3).map((h) => {
          const hc = HOTEL_CONTENT[h.code]!;
          return (
            <Link key={h.code} href={`/hotels/${h.code}?${toQueryString({ ...q, area: '' })}`} className="dest-card">
              <img {...photoImg(hc.hero, SIZES.dest)} alt="" loading="lazy" />
              <div className="dest-card__body">
                <span className="dest-card__area">{hc.area}・{KIND_LABEL[hc.kind]}</span>
                <strong className="dest-card__name">{h.name}</strong>
                <Score rating={h.rating} reviews={h.reviewCount} compact />
              </div>
            </Link>
          );
        })}
      </div>
    </section>
  );
}

function RoomCard({ room, content, nights, guests, deals, saleState, onBook, onPhoto }: {
  room: Room; content?: RoomContent; nights: number; guests: number; deals: SaleItem[]; saleState?: SaleState;
  onBook: () => void; onPhoto: (list: string[], i: number) => void;
}) {
  const soldOut = room.available === 0;
  return (
    <article className={`room-card ${soldOut ? 'room-card--soldout' : ''}`}>
      {content && (
        <button type="button" className="room-card__photo" onClick={() => onPhoto(content.photos, 0)} aria-label={`${room.name}の写真を見る`}>
          <img {...photoImg(content.photos[0]!, SIZES.row)} alt="" loading="lazy" />
          {content.photos.length > 1 && <span className="room-card__count">{content.photos.length}枚</span>}
        </button>
      )}
      <div className="room-card__body">
        <h3 className="room-card__name">{room.name}</h3>
        {content && (
          <ul className="room-specs">
            <li><Icon name="size" size={16} />{content.size}㎡</li>
            <li><Icon name="bed" size={16} />{content.bed}</li>
            <li><Icon name="people" size={16} />定員{room.capacity}名</li>
            <li><Icon name="view" size={16} />{content.view}</li>
          </ul>
        )}
        {content && <ul className="room-features">{content.features.map((f) => <li key={f}><Icon name="check" size={14} />{f}</li>)}</ul>}
        <p className="room-card__policy"><Icon name="clock" size={14} />前日まで無料キャンセル</p>
        {deals.map((d) => (
          <div key={d.code} className="room-deal">
            <div className="room-deal__info">
              <span className="room-deal__head"><Icon name="flame" size={14} />タイムセール<SaleBadge state={saleState} /></span>
              <strong>{d.title}</strong>
              <span className="muted">{jpDate(d.stayDate)} 1泊・1室</span>
            </div>
            <div className="room-deal__buy">
              <span className="price">{yen(d.price)}</span>
              {d.remaining > 0
                ? <button type="button" className="room-deal__btn" onClick={() => navigate(`/book?${new URLSearchParams({ campaign: d.code, guests: String(guests) })}`)}>セール価格で予約</button>
                : <span className="soldout">完売</span>}
            </div>
          </div>
        ))}
      </div>
      <div className="room-card__price">
        {soldOut ? (
          <span className="soldout">満室</span>
        ) : (
          <>
            {room.available <= 3 && <span className="urgent">残り{room.available}室</span>}
            <span className="muted">{nights}泊・大人{guests}名</span>
            <span className="price">{yen(room.totalPrice)}</span>
            <span className="muted">1泊あたり {yen(Math.round(room.totalPrice / nights))}</span>
            <button onClick={onBook}>この部屋を予約</button>
          </>
        )}
      </div>
    </article>
  );
}

// 写真を大きく見る（← → キーと Esc に対応）
function PhotoViewer({ list, start, onClose }: { list: string[]; start: number; onClose: () => void }) {
  const [i, setI] = useState(start);
  const go = (d: number) => setI((x) => (x + d + list.length) % list.length);
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowRight') go(1);
      if (e.key === 'ArrowLeft') go(-1);
    };
    addEventListener('keydown', on);
    document.body.style.overflow = 'hidden';
    return () => { removeEventListener('keydown', on); document.body.style.overflow = ''; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="viewer" role="dialog" aria-modal="true" aria-label="写真" onClick={onClose}>
      <img {...photoImg(list[i]!, SIZES.viewer)} alt="" onClick={(e) => e.stopPropagation()} />
      {list.length > 1 && (
        <>
          <button type="button" className="viewer__nav viewer__nav--prev" onClick={(e) => { e.stopPropagation(); go(-1); }} aria-label="前の写真"><Icon name="back" size={22} /></button>
          <button type="button" className="viewer__nav viewer__nav--next" onClick={(e) => { e.stopPropagation(); go(1); }} aria-label="次の写真"><Icon name="arrow" size={22} /></button>
        </>
      )}
      <span className="viewer__count">{i + 1} / {list.length}</span>
      <button type="button" className="viewer__close" onClick={onClose} aria-label="閉じる">×</button>
    </div>
  );
}
