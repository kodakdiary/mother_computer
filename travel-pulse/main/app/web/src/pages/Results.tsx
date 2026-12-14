// 検索結果：エリア（地方 › 都道府県 › エリア）に含まれるホテルを、写真・評価・最安料金・残り室数つきで並べる
// 絞り込み：空室・予算・ホテルの種類・星・評価・設備・エリアの内訳。並べ替え：おすすめ・料金・評価・星
import { useEffect, useMemo, useState } from 'react';
import { api, yen } from '../api';
import { AmenityList, Breadcrumbs, defaultQuery, FavButton, Icon, jpDate, loadHotels, mapLimit, Score, SearchBox, Stars, toQueryString } from '../components/ui';
import { areaLabel, areaOf, displayChildren, isWithin } from '../content/areas';
import { AMENITY_LABEL, HOTEL_CONTENT, KIND_LABEL, photoImg, SIZES, type Amenity, type HotelKind } from '../content/hotels';
import { Link, useLocation } from '../router';
import { SaleBadge, useSale } from '../components/sale';

interface Room { roomTypeId: number; code: string; name: string; capacity: number; available: number; totalPrice: number }
interface Avail { hotel: { code: string; name: string }; nights: number; rooms: Room[] }
interface Row { code: string; name: string; city: string; rating: number | null; reviewCount: number; avail: Avail | null; error?: string }

type Sort = 'recommend' | 'price' | 'rating' | 'stars';
const PRICE_STEPS = [0, 15000, 30000, 50000, 80000];
const FILTER_AMENITIES: Amenity[] = ['breakfast', 'onsen', 'bath', 'pool', 'beach', 'parking', 'shuttle', 'spa'];
// ホテルごとに空室を聞く（同時に6件まで）
const PARALLEL = 6;

export function Results() {
  const { query } = useLocation();
  const q = defaultQuery(query);
  const key = toQueryString(q);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState('');
  const [sort, setSort] = useState<Sort>('recommend');
  const [onlyAvailable, setOnlyAvailable] = useState(true);
  const [maxPrice, setMaxPrice] = useState(0);
  const [kinds, setKinds] = useState<HotelKind[]>([]);
  const [minStars, setMinStars] = useState(0);
  const [minRating, setMinRating] = useState(0);
  const [amen, setAmen] = useState<Amenity[]>([]);
  const [sub, setSub] = useState(''); // エリアの内訳での絞り込み
  const [filtersOpen, setFiltersOpen] = useState(false); // スマホでは絞り込みを開閉
  const { sale } = useSale();
  const saleHotels = useMemo(() => new Set(sale?.items.map((i) => i.hotelCode) ?? []), [sale]);

  // 条件で空室を探す（ホテルごとに空室を聞き、終わったら一覧に入れる）
  function search() {
    setRows(null);
    setError('');
    // 条件を変えて検索し直したら、絞り込みはすべて外す（種類だけは URL の kind から）。スマホの絞り込みパネルは閉じる
    setSub(''); setMaxPrice(0); setMinStars(0); setMinRating(0); setAmen([]); setFiltersOpen(false);
    // トップの「宿のタイプから探す」から来たときは、その種類で絞った状態で開く
    const k = query.get('kind');
    setKinds(k && k in KIND_LABEL ? [k as HotelKind] : []);
    loadHotels()
      .then((hotels) => mapLimit(
        hotels.filter((h) => !q.area || isWithin(HOTEL_CONTENT[h.code]?.areaSlug ?? '', q.area)),
        PARALLEL,
        async (h): Promise<Row> => {
          const qs = new URLSearchParams({ hotel: h.code, checkIn: q.checkIn, checkOut: q.checkOut, guests: String(q.guests) });
          try {
            return { ...h, avail: await api<Avail>(`/api/availability?${qs}`) };
          } catch (e) {
            return { ...h, avail: null, error: (e as Error).message };
          }
        },
      ))
      .then((r) => setRows(r))
      .catch((e) => setError((e as Error).message));
  }
  useEffect(() => { search(); }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  const withMin = useMemo(() => (rows ?? []).map((r) => {
    const open = r.avail?.rooms.filter((x) => x.available > 0) ?? [];
    const min = open.length ? Math.min(...open.map((x) => x.totalPrice)) : null;
    const left = open.reduce((a, x) => a + x.available, 0);
    return { ...r, min, left, content: HOTEL_CONTENT[r.code] };
  }), [rows]);

  // エリアの内訳（今のエリアの1つ下の階層ごとの件数）
  const subAreas = useMemo(() => {
    const base = q.area ? displayChildren(q.area) : [];
    return base.map((a) => ({ a, n: withMin.filter((r) => r.content && isWithin(r.content.areaSlug, a.slug)).length })).filter((x) => x.n > 0);
  }, [withMin, q.area]);

  const view = useMemo(() => {
    let list = withMin
      .filter((r) => (onlyAvailable ? r.min !== null : true))
      .filter((r) => (maxPrice ? r.min !== null && r.min <= maxPrice : true))
      .filter((r) => !kinds.length || (r.content && kinds.includes(r.content.kind)))
      .filter((r) => !minStars || (r.content?.stars ?? 0) >= minStars)
      .filter((r) => !minRating || (r.rating ?? 0) >= minRating)
      .filter((r) => amen.every((a) => r.content?.amenities.includes(a)))
      .filter((r) => !sub || (r.content && isWithin(r.content.areaSlug, sub)));
    if (sort === 'price') list = [...list].sort((a, b) => (a.min ?? Infinity) - (b.min ?? Infinity));
    if (sort === 'rating') list = [...list].sort((a, b) => (b.rating ?? 0) - (a.rating ?? 0));
    if (sort === 'stars') list = [...list].sort((a, b) => (b.content?.stars ?? 0) - (a.content?.stars ?? 0) || (b.rating ?? 0) - (a.rating ?? 0));
    if (sort === 'recommend') list = [...list].sort((a, b) => Number(b.min !== null) - Number(a.min !== null) || (b.rating ?? 0) * Math.log10(Math.max(b.reviewCount, 10)) - (a.rating ?? 0) * Math.log10(Math.max(a.reviewCount, 10)));
    return list;
  }, [withMin, sort, onlyAvailable, maxPrice, kinds, minStars, minRating, amen, sub]);

  const nights = rows?.find((r) => r.avail)?.avail?.nights ?? 1;
  const firstError = rows?.find((r) => r.error)?.error;
  // 全部のホテルで空室を確認できなかった（日付の誤り・通信の失敗）ときは、エラーだけを出す
  const allFailed = !!rows && rows.length > 0 && rows.every((r) => r.error);

  // スマホの絞り込みパネル：Esc で閉じる・開いている間は後ろをスクロールさせない
  useEffect(() => {
    if (!filtersOpen) return;
    const on = (e: KeyboardEvent) => { if (e.key === 'Escape') setFiltersOpen(false); };
    addEventListener('keydown', on);
    document.body.style.overflow = 'hidden';
    document.querySelector<HTMLElement>('.filters.is-open')?.focus();
    return () => { removeEventListener('keydown', on); document.body.style.overflow = ''; };
  }, [filtersOpen]);
  const toggle = <T,>(list: T[], v: T, set: (x: T[]) => void) => set(list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  const active = Number(!!maxPrice) + kinds.length + Number(!!minStars) + Number(!!minRating) + amen.length + Number(!!sub);
  const clearAll = () => { setMaxPrice(0); setKinds([]); setMinStars(0); setMinRating(0); setAmen([]); setSub(''); };
  const title = q.area ? areaLabel(q.area) || areaOf(q.area)?.name : 'すべてのエリア';

  return (
    <>
      <div className="searchbar-band">
        <div className="container"><SearchBox initial={q} key={key} /></div>
      </div>
      <div className="container">
        {q.area && <Breadcrumbs area={q.area} current="検索結果" q={q} />}
      </div>
      <div className="container page page--results">
        {filtersOpen && <div className="filters-backdrop" onClick={() => setFiltersOpen(false)} aria-hidden="true" />}
        <aside className={`filters ${filtersOpen ? 'is-open' : ''}`} aria-label="絞り込み" tabIndex={-1}>
          <div className="filters__head">
            <h2 className="filters__title">絞り込み{active > 0 && <span className="filters__count">{active}</span>}</h2>
            {active > 0 && <button type="button" className="btn-ghost small" onClick={clearAll}>すべて解除</button>}
            {filtersOpen && <button type="button" className="btn-ghost small filters__close" onClick={() => setFiltersOpen(false)} aria-label="絞り込みを閉じる">閉じる</button>}
          </div>
          {subAreas.length > 1 && (
            <fieldset>
              <legend>エリア</legend>
              <label className="check"><input type="radio" name="sub" checked={!sub} onChange={() => setSub('')} />すべて</label>
              {subAreas.map(({ a, n }) => (
                <label key={a.slug} className="check"><input type="radio" name="sub" checked={sub === a.slug} onChange={() => setSub(a.slug)} />{a.name}<span className="check__n">{n}</span></label>
              ))}
            </fieldset>
          )}
          <fieldset>
            <legend>空室</legend>
            <label className="check"><input type="checkbox" checked={onlyAvailable} onChange={(e) => setOnlyAvailable(e.target.checked)} />空室があるホテルのみ</label>
          </fieldset>
          <fieldset>
            <legend>ご予算（{nights}泊・1室）</legend>
            {PRICE_STEPS.map((p) => (
              <label key={p} className="check">
                <input type="radio" name="price" checked={maxPrice === p} onChange={() => setMaxPrice(p)} />
                {p === 0 ? '指定なし' : `${yen(p)} 以下`}
              </label>
            ))}
          </fieldset>
          <fieldset>
            <legend>ホテルの種類</legend>
            {(Object.keys(KIND_LABEL) as HotelKind[]).map((k) => (
              <label key={k} className="check"><input type="checkbox" checked={kinds.includes(k)} onChange={() => toggle(kinds, k, setKinds)} />{KIND_LABEL[k]}</label>
            ))}
          </fieldset>
          <fieldset>
            <legend>星の数</legend>
            {[0, 3, 4, 5].map((s) => (
              <label key={s} className="check"><input type="radio" name="stars" checked={minStars === s} onChange={() => setMinStars(s)} />{s === 0 ? '指定なし' : s === 5 ? '5つ星' : `${s}つ星以上`}</label>
            ))}
          </fieldset>
          <fieldset>
            <legend>お客様の評価</legend>
            {[0, 6, 7, 8].map((s) => (
              <label key={s} className="check"><input type="radio" name="rating" checked={minRating === s} onChange={() => setMinRating(s)} />{s === 0 ? '指定なし' : `${s} 以上`}</label>
            ))}
          </fieldset>
          <fieldset>
            <legend>設備・サービス</legend>
            {FILTER_AMENITIES.map((a) => (
              <label key={a} className="check"><input type="checkbox" checked={amen.includes(a)} onChange={() => toggle(amen, a, setAmen)} />{AMENITY_LABEL[a]}</label>
            ))}
          </fieldset>
          <button type="button" className="filters__done" onClick={() => setFiltersOpen(false)}>{rows ? `${view.length}件を表示` : '閉じる'}</button>
        </aside>

        <section className="results">
          <div className="results__head">
            <div>
              <h1 className="results__title">{title}のホテル</h1>
              <p className="muted">{jpDate(q.checkIn)} 〜 {jpDate(q.checkOut)}・{nights}泊・大人{q.guests}名{rows && `・${view.length}件`}</p>
            </div>
            <div className="results__tools">
              <button type="button" className="secondary small filters-toggle" onClick={() => setFiltersOpen(true)} aria-expanded={filtersOpen}>
                絞り込み{active > 0 && `（${active}）`}
              </button>
              <label className="sort">並べ替え
                <select value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
                  <option value="recommend">おすすめ順</option>
                  <option value="price">料金の安い順</option>
                  <option value="rating">評価の高い順</option>
                  <option value="stars">星の多い順</option>
                </select>
              </label>
            </div>
          </div>

          {error && <p className="error" role="alert">{error}</p>}
          {allFailed && <p className="error" role="alert">空室を確認できませんでした：{firstError}</p>}
          {!allFailed && firstError && <p className="error" role="alert">一部のホテルの空室を確認できませんでした：{firstError}</p>}
          {!rows && !error && [0, 1, 2].map((i) => <div key={i} className="hotel-card hotel-card--skeleton" aria-hidden="true" />)}
          {rows && !allFailed && view.length === 0 && (
            <div className="empty card">
              <h2>条件に合うホテルが見つかりませんでした</h2>
              <p className="muted">日付や人数を変えるか、絞り込みを外してお試しください。</p>
              {active > 0 && <button type="button" className="secondary" onClick={clearAll}>絞り込みをすべて解除</button>}
            </div>
          )}

          {view.map((r) => {
            const c = r.content;
            const href = `/hotels/${r.code}?${toQueryString({ ...q, area: '' })}`;
            return (
              <article key={r.code} className="hotel-card">
                <div className="fav-wrap hotel-card__photo-wrap">
                  <Link href={href} className="hotel-card__photo"><img {...photoImg(c?.hero ?? '', SIZES.result)} alt={`${r.name}の写真`} loading="lazy" /></Link>
                  <FavButton code={r.code} name={r.name} className="fav-wrap__btn" />
                </div>
                <div className="hotel-card__body">
                  <div className="hotel-card__top">
                    <div>
                      <p className="hotel-card__area"><Icon name="pin" size={14} />{c?.area ?? r.city}{c && <span className="kind-tag">{KIND_LABEL[c.kind]}</span>}</p>
                      <h2 className="hotel-card__name"><Link href={href}>{r.name}</Link> {c && <Stars n={c.stars} />}{saleHotels.has(r.code) && <SaleBadge state={sale?.state} />}</h2>
                    </div>
                    <Score rating={r.rating} reviews={r.reviewCount} compact />
                  </div>
                  {c && <p className="hotel-card__catch">{c.catch}</p>}
                  {c && <AmenityList items={c.amenities} limit={4} />}
                  {c && <ul className="hotel-card__highlights">{c.highlights.map((h) => <li key={h}><Icon name="check" size={14} />{h}</li>)}</ul>}
                </div>
                <div className="hotel-card__price">
                  {r.min !== null ? (
                    <>
                      {r.left <= 5 && <span className="urgent">残り{r.left}室</span>}
                      <span className="muted">{nights}泊・大人{q.guests}名</span>
                      <span className="price">{yen(r.min)}<small>〜</small></span>
                      <span className="muted">税・サービス料込み</span>
                      <Link href={href} className="btn">空室を見る</Link>
                    </>
                  ) : r.avail ? (
                    <>
                      <span className="soldout">満室</span>
                      <span className="muted">この日程は空室がありません</span>
                    </>
                  ) : (
                    <>
                      <span className="soldout">確認できません</span>
                      <span className="muted">時間をおいてお試しください</span>
                    </>
                  )}
                </div>
              </article>
            );
          })}
        </section>
      </div>
    </>
  );
}
