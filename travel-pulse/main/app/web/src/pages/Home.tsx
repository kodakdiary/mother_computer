// トップ：大きな写真＋検索窓 → タイムセール → 人気の行き先 → 宿のタイプから探す → 評価の高い宿 → 選ばれる理由
import { useEffect, useState } from 'react';
import { api, yen } from '../api';
import { defaultQuery, Icon, Score, SearchBox, Stars, toQueryString, useHotelsState } from '../components/ui';
import { areaOf, isWithin } from '../content/areas';
import { HOTEL_CONTENT, KIND_LABEL, photo, photoImg, SIZES, type HotelKind } from '../content/hotels';
import { Link } from '../router';

interface Campaign { code: string; title: string; hotelName: string; price: number; remaining: number; quota: number; startsAt: string }

// 人気の行き先（都道府県）と、その写真（下の「評価の高い宿」と同じ写真が並ばないように選ぶ）
const POPULAR: [string, string][] = [['tokyo', 'asakusa-hero'], ['kyoto', 'kyoto-pagoda'], ['okinawa', 'miyako-hero'], ['hokkaido-pref', 'sapporo-hero'], ['kanagawa', 'yokohama-hero'], ['osaka', 'namba-hero']];
const KIND_PICKS: { kind: HotelKind; title: string; sub: string; photo: string }[] = [
  { kind: 'ryokan', title: '温泉旅館でくつろぐ', sub: '露天風呂付き客室・会席料理', photo: 'ryokan-rotenburo-room' },
  { kind: 'resort', title: 'リゾートで過ごす', sub: '海と山の非日常へ', photo: 'resort-villa' },
  { kind: 'city', title: '都市のシティホテル', sub: '夜景と美食を楽しむ', photo: 'city-suite' },
  { kind: 'biz', title: '駅近で出張に', sub: '駅から徒歩5分以内中心', photo: 'biz-double' },
];

export function Home() {
  const { list: hotels, loaded } = useHotelsState();
  const q = defaultQuery();
  const [sales, setSales] = useState<Campaign[]>([]);
  useEffect(() => { api<{ campaigns: Campaign[] }>('/api/campaigns').then((r) => setSales(r.campaigns)).catch(() => {}); }, []);
  const count = (slug: string) => hotels.filter((h) => HOTEL_CONTENT[h.code] && isWithin(HOTEL_CONTENT[h.code]!.areaSlug, slug)).length;
  const topRated = [...hotels].filter((h) => HOTEL_CONTENT[h.code]).sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0)).slice(0, 6);
  const qs = toQueryString({ ...q, area: '' });

  return (
    <>
      <section className="hero" style={{ backgroundImage: `url("${photo('tokyo-hero')}")` }}>
        <div className="hero__shade" />
        <div className="container hero__inner">
          <p className="hero__eyebrow">国内ホテル・旅館の予約サイト</p>
          <h1 className="hero__title">次の旅の、とっておきの一泊を。</h1>
          <p className="hero__lead">北海道から沖縄まで、{hotels.length ? `全国${hotels.length}` : '全国'}のホテル・旅館・リゾートを、料金と口コミで比べてそのまま予約。</p>
          <SearchBox initial={q} variant="hero" />
        </div>
      </section>

      <div className="container page page--home">
        {sales.length > 0 && (
          <Link href="/sale" className="sale-banner">
            <span className="sale-banner__tag"><Icon name="flame" size={16} />タイムセール</span>
            <span className="sale-banner__body">
              <strong>{sales[0]!.title}</strong>
              <span>{sales[0]!.hotelName}・{yen(sales[0]!.price)}〜{sales.length > 1 && `・ほか${sales.length - 1}件のセール`}</span>
            </span>
            <span className="sale-banner__go">詳しく見る<Icon name="arrow" size={16} /></span>
          </Link>
        )}

        <section className="section">
          <div className="section__head section__head--row">
            <div>
              <h2>人気の行き先</h2>
              <p className="muted">いま多く選ばれている都道府県</p>
            </div>
            <Link href="/areas" className="panel__link">すべてのエリア<Icon name="arrow" size={14} /></Link>
          </div>
          <div className="place-grid">
            {POPULAR.map(([slug, cover]) => {
              const a = areaOf(slug);
              if (!a) return null;
              return (
                <Link key={slug} href={`/areas/${slug}?${qs}`} className="place-card">
                  <img {...photoImg(cover, SIZES.place)} alt="" loading="lazy" />
                  <span className="place-card__shade" />
                  <span className="place-card__name">{a.name}</span>
                  {loaded && <span className="place-card__n">{count(slug)}軒の宿</span>}
                </Link>
              );
            })}
          </div>
        </section>

        <section className="section">
          <div className="section__head"><h2>宿のタイプから探す</h2></div>
          <div className="kind-grid">
            {KIND_PICKS.map((k) => (
              <Link key={k.kind} href={`/search?${qs}&kind=${k.kind}`} className="kind-card">
                <img {...photoImg(k.photo, SIZES.kind)} alt="" loading="lazy" />
                <span className="kind-card__body">
                  <strong>{k.title}</strong>
                  <span className="muted">{KIND_LABEL[k.kind]}・{k.sub}</span>
                </span>
              </Link>
            ))}
          </div>
        </section>

        <section className="section">
          <div className="section__head"><h2>評価の高い宿</h2><p className="muted">宿泊したお客様の評価が特に高い宿</p></div>
          <div className="dest-grid dest-grid--scroll">
            {topRated.map((h) => {
              const c = HOTEL_CONTENT[h.code]!;
              return (
                <Link key={h.code} href={`/hotels/${h.code}?${qs}`} className="dest-card">
                  <img {...photoImg(c.hero, SIZES.dest)} alt="" loading="lazy" />
                  <div className="dest-card__body">
                    <span className="dest-card__area">{c.area}・{KIND_LABEL[c.kind]}</span>
                    <strong className="dest-card__name">{h.name} <Stars n={c.stars} /></strong>
                    <span className="dest-card__catch">{c.catch}</span>
                    <Score rating={h.rating} reviews={h.reviewCount} compact />
                  </div>
                </Link>
              );
            })}
          </div>
        </section>

        <section className="section">
          <div className="section__head"><h2>MothCom Travel.com が選ばれる理由</h2></div>
          <div className="reasons">
            <div className="reason"><Icon name="shield" size={28} /><strong>比べて選べる</strong><p className="muted">大手チェーンから老舗旅館まで、さまざまな宿を料金と口コミで比べられます。空室と料金は各施設の最新の情報です。</p></div>
            <div className="reason"><Icon name="clock" size={28} /><strong>キャンセルは前日まで無料</strong><p className="muted">宿泊日の前日までは無料でキャンセルできます。予約番号とメールアドレスで、いつでも予約を確認できます。</p></div>
            <div className="reason"><Icon name="card" size={28} /><strong>事前決済でスムーズ</strong><p className="muted">チェックイン時のお支払いは不要。到着後すぐにお部屋へ。</p></div>
          </div>
        </section>
      </div>
    </>
  );
}
