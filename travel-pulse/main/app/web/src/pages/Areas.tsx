// エリアから探す：日本の地方の地図（自前の簡略図）→ 地方ごとの都道府県・エリア一覧。
// エリアのページ：パンくず・紹介・下の階層のエリア・そのエリアのホテル（日付を入れると空室検索へ）
import { useMemo } from 'react';
import { Breadcrumbs, defaultQuery, Icon, Score, SearchBox, Stars, toQueryString, useHotelsState } from '../components/ui';
import { areaLabel, areaOf, areaTrail, childrenOf, displayChildren, displayTrail, isSameAsParent, isWithin, regions, type Area } from '../content/areas';
import { HOTEL_CONTENT, KIND_LABEL, photo, photoImg, SIZES } from '../content/hotels';
import { Link, navigate, useLocation } from '../router';

// 地方の配置（実際の地図ではなく、位置関係が分かる程度の簡略図。外部の地図サービスは使わない＝鍵・課金なし）
const TILES: Record<string, { x: number; y: number; w: number; h: number }> = {
  hokkaido: { x: 250, y: 10, w: 110, h: 70 },
  tohoku: { x: 230, y: 92, w: 70, h: 80 },
  kanto: { x: 220, y: 184, w: 70, h: 56 },
  chubu: { x: 140, y: 168, w: 74, h: 72 },
  kansai: { x: 92, y: 210, w: 60, h: 56 },
  chugoku: { x: 20, y: 200, w: 66, h: 40 },
  kyushu: { x: 10, y: 252, w: 56, h: 70 },
  'okinawa-region': { x: 10, y: 340, w: 70, h: 30 },
};

function useHotelsByArea() {
  const { list, loaded, failed } = useHotelsState();
  const inArea = (slug: string) => list.filter((h) => HOTEL_CONTENT[h.code] && isWithin(HOTEL_CONTENT[h.code]!.areaSlug, slug));
  return Object.assign(inArea, { loaded, failed });
}

export function Areas() {
  const inArea = useHotelsByArea();
  const q = defaultQuery();
  return (
    <div className="container page">
      <Breadcrumbs />
      <header className="page-head">
        <h1 className="page-title">エリアから探す</h1>
        <p className="muted">地方・都道府県・エリアの順に、泊まりたい場所を選べます。</p>
      </header>
      <div className="areas-layout">
        <figure className="japan-map card" aria-label="地方の地図">
          <svg viewBox="0 0 370 380" role="group" aria-label="日本の地方（簡略図）。地方を選ぶとその地方のページへ">
            {regions().map((r) => {
              const t = TILES[r.slug];
              if (!t) return null;
              const n = inArea(r.slug).length;
              return (
                <a key={r.slug} href={`/areas/${r.slug}`} className="japan-map__link" aria-label={`${r.name}（${n}軒）`} onClick={(e) => { e.preventDefault(); navigate(`/areas/${r.slug}`); }}>
                  <rect x={t.x} y={t.y} width={t.w} height={t.h} rx={8} className="japan-map__tile" />
                  <text x={t.x + t.w / 2} y={t.y + t.h / 2 - 4} textAnchor="middle" className="japan-map__name">{r.name}</text>
                  <text x={t.x + t.w / 2} y={t.y + t.h / 2 + 13} textAnchor="middle" className="japan-map__n">{inArea.loaded ? `${n}軒` : ''}</text>
                </a>
              );
            })}
          </svg>
          <figcaption className="muted">位置関係の目安です（縮尺は正確ではありません）</figcaption>
        </figure>
        <div className="region-list">
          {regions().map((r) => (
            <section key={r.slug} className="region card">
              <h2 className="region__name"><Link href={`/areas/${r.slug}`}>{r.name}</Link><span className="muted">{inArea.loaded ? `${inArea(r.slug).length}軒` : ''}</span></h2>
              {childrenOf(r.slug).map((p) => (
                <div key={p.slug} className="region__pref">
                  {!isSameAsParent(p) && <Link href={`/areas/${p.slug}`} className="region__pref-name">{p.name}</Link>}
                  <ul className="region__areas">
                    {childrenOf(p.slug).map((a) => (
                      <li key={a.slug}><Link href={`/areas/${a.slug}?${toQueryString({ ...q, area: '' })}`}>{a.name}<span className="muted">（{inArea(a.slug).length}）</span></Link></li>
                    ))}
                  </ul>
                </div>
              ))}
            </section>
          ))}
        </div>
      </div>
    </div>
  );
}

export function AreaPage({ slug }: { slug: string }) {
  const { query } = useLocation();
  const area = areaOf(slug);
  const q = { ...defaultQuery(query), area: slug };
  const inArea = useHotelsByArea();
  const hotels = inArea(slug);
  const kids = displayChildren(slug);
  const lead = area?.lead ?? areaTrail(slug).reverse().find((a) => a.lead)?.lead;
  // 見出しの写真：評価のいちばん高いホテルの写真
  const top = useMemo(() => [...hotels].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0))[0], [hotels]);

  if (!area) {
    return (
      <div className="container page empty">
        <h1 className="page-title">エリアが見つかりません</h1>
        <Link className="btn" href="/areas">エリアから探す</Link>
      </div>
    );
  }
  return (
    <>
      <section className="area-hero" style={top ? { backgroundImage: `url("${photo(HOTEL_CONTENT[top.code]!.hero)}")` } : undefined}>
        <div className="hero__shade" />
        <div className="container area-hero__inner">
          <p className="hero__eyebrow">{displayTrail(slug).slice(0, -1).map((a) => a.name).join(' › ') || '国内'}</p>
          <h1 className="hero__title">{area.name}のホテル</h1>
          {lead && <p className="hero__lead">{lead}</p>}
          <SearchBox initial={q} variant="hero" key={slug} />
        </div>
      </section>
      <div className="container page">
        <Breadcrumbs area={slug} />
        {kids.length > 0 && (
          <section className="section">
            <div className="section__head"><h2>{area.name}のエリア</h2></div>
            <div className="chips chips--links">
              {kids.map((k: Area) => (
                <Link key={k.slug} href={`/areas/${k.slug}?${toQueryString({ ...q, area: '' })}`}>{k.name}<span className="muted">{inArea.loaded ? `${inArea(k.slug).length}軒` : ''}</span></Link>
              ))}
            </div>
          </section>
        )}
        <section className="section">
          <div className="section__head section__head--row">
            <h2>{areaLabel(slug) || area.name}のホテル{inArea.loaded && `（${hotels.length}軒）`}</h2>
            <Link className="panel__link" href={`/search?${toQueryString(q)}`}>空室と料金を見る<Icon name="arrow" size={14} /></Link>
          </div>
          {inArea.failed && <p className="error" role="alert">ホテルの一覧を読み込めませんでした。再読み込みしてください。</p>}
          {!inArea.loaded && !inArea.failed && [0, 1].map((i) => <div key={i} className="area-hotel card area-hotel--skeleton" aria-hidden="true" />)}
          {inArea.loaded && hotels.length === 0 && <div className="empty card"><p>このエリアのホテルは準備中です。</p></div>}
          <div className="area-hotels">
            {hotels.map((h) => {
              const c = HOTEL_CONTENT[h.code]!;
              return (
                <Link key={h.code} href={`/hotels/${h.code}?${toQueryString({ ...q, area: '' })}`} className="area-hotel card">
                  <img {...photoImg(c.hero, SIZES.side)} alt="" loading="lazy" />
                  <div className="area-hotel__body">
                    <span className="hotel-card__area"><Icon name="pin" size={14} />{c.area}<span className="kind-tag">{KIND_LABEL[c.kind]}</span></span>
                    <strong className="area-hotel__name">{h.name} <Stars n={c.stars} /></strong>
                    <span className="muted area-hotel__catch">{c.catch}</span>
                    <Score rating={h.rating} reviews={h.reviewCount} compact />
                  </div>
                </Link>
              );
            })}
          </div>
        </section>
      </div>
    </>
  );
}
