// お気に入り：ハートを押したホテルの一覧（ブラウザに保存）
import { defaultQuery, FavButton, Icon, Score, Stars, toQueryString, useHotelsState } from '../components/ui';
import { useFavorites } from '../content/favorites';
import { HOTEL_CONTENT, KIND_LABEL, photoImg, SIZES } from '../content/hotels';
import { Link } from '../router';

export function Favorites() {
  const fav = useFavorites();
  const { list: hotels, loaded, failed } = useHotelsState();
  const q = toQueryString({ ...defaultQuery(), area: '' });
  const items = fav.list.map((code) => hotels.find((h) => h.code === code)).filter((h): h is NonNullable<typeof h> => !!h && !!HOTEL_CONTENT[h.code]);
  return (
    <div className="container page">
      <header className="page-head">
        <h1 className="page-title"><Icon name="heart" size={26} /> お気に入り</h1>
        <p className="muted">このブラウザに保存しています（別の端末やブラウザには引き継がれません）。</p>
      </header>
      {failed && <p className="error" role="alert">ホテルの一覧を読み込めませんでした。再読み込みしてください。</p>}
      {loaded && items.length === 0 && (
        <div className="empty card">
          <h2>お気に入りはまだありません</h2>
          <p className="muted">ホテルの写真や名前の横にあるハートを押すと、ここに集められます。</p>
          <Link className="btn" href="/areas">エリアから探す</Link>
        </div>
      )}
      <div className="area-hotels">
        {items.map((h) => {
          const c = HOTEL_CONTENT[h.code]!;
          return (
            // ボタンをリンクの中に入れない（入れ子の操作部品にしない）。カードの右上に重ねる
            <div key={h.code} className="fav-wrap">
            <Link href={`/hotels/${h.code}?${q}`} className="area-hotel card">
              <img {...photoImg(c.hero, SIZES.side)} alt="" loading="lazy" />
              <div className="area-hotel__body">
                <span className="hotel-card__area"><Icon name="pin" size={14} />{c.area}<span className="kind-tag">{KIND_LABEL[c.kind]}</span></span>
                <strong className="area-hotel__name">{h.name} <Stars n={c.stars} /></strong>
                <Score rating={h.rating} reviews={h.reviewCount} compact />
              </div>
            </Link>
            <FavButton code={h.code} name={h.name} className="fav-wrap__btn" />
            </div>
          );
        })}
      </div>
    </div>
  );
}
