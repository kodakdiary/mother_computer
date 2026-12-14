// お客様向け画面の共通部品（アイコン・評価・検索窓・手順表示）
import { Fragment, useEffect, useState } from 'react';
import { addDays, api, todayJst } from '../api';
import { childrenOf, displayTrail, isSameAsParent, normalizeArea, regions } from '../content/areas';
import { useFavorites, FAV_MAX } from '../content/favorites';
import { AMENITY_LABEL, ratingLabel, type Amenity } from '../content/hotels';
import { Link, navigate } from '../router';

// ---------- アイコン（線画。色は文字色に従う） ----------
// 名前の打ち間違い（存在しないアイコン＝何も描かれない）を型チェックで止めるため、キーを文字列一般に広げない
const ICON_PATHS = {
  wifi: 'M2 9a15 15 0 0 1 20 0M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0M12 19.5h.01',
  breakfast: 'M4 11h13a0 0 0 0 1 0 0 5 5 0 0 1-5 5H9a5 5 0 0 1-5-5zM17 12h1.5a2.5 2.5 0 0 1 0 5H16M8 3v4M12 3v4',
  pool: 'M2 18c2 0 2-1.5 4-1.5S8 18 10 18s2-1.5 4-1.5 2 1.5 4 1.5 2-1.5 4-1.5M8 15V5a2 2 0 0 1 4 0M16 15V5a2 2 0 0 0-4 0M8 9h8',
  bath: 'M3 12h18v2a5 5 0 0 1-5 5H8a5 5 0 0 1-5-5zM6 12V5a2 2 0 0 1 4 0M7 19l-1 2M17 19l1 2',
  restaurant: 'M7 3v8M5 3v5a2 2 0 0 0 4 0V3M7 11v10M17 21V3c-2 1-3 4-3 8h3',
  parking: 'M5 3h14v18H5zM9 17V7h4a3 3 0 0 1 0 6H9',
  gym: 'M6 7v10M18 7v10M3 10v4M21 10v4M6 12h12',
  nosmoke: 'M4 4l16 16M3 15h10M17 15h4v3h-4M8 11a3 3 0 0 1 3-3',
  frontdesk: 'M12 6a3 3 0 1 0 0 .01M4 20a8 8 0 0 1 16 0M3 20h18',
  shuttle: 'M4 6h13l3 5v6H4zM4 11h16M7 17v2M17 17v2M8 14h.01M16 14h.01',
  beach: 'M12 3a8 8 0 0 1 8 8H4a8 8 0 0 1 8-8zM12 11l3 10M2 21h20',
  lounge: 'M4 12V9a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v3M3 12h18v4H3zM5 16v3M19 16v3',
  pin: 'M12 21s7-6.2 7-11.5A7 7 0 0 0 5 9.5C5 14.8 12 21 12 21zM12 12a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5',
  bed: 'M3 18V7M3 13h18v5M21 13v-2a3 3 0 0 0-3-3h-7v5M7 11a1.5 1.5 0 1 0 0-.01',
  size: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
  view: 'M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6',
  people: 'M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2 20a7 7 0 0 1 14 0M16 4.5a3.5 3.5 0 0 1 0 6.5M18 13.5a7 7 0 0 1 4 6.5',
  check: 'M4 12.5l5 5L20 6.5',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2',
  shield: 'M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z M9 12l2 2 4-4',
  card: 'M3 6h18v12H3zM3 10h18M7 15h4',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4',
  calendar: 'M4 6h16v15H4zM4 10h16M8 3v4M16 3v4',
  arrow: 'M5 12h14M13 6l6 6-6 6',
  back: 'M19 12H5M11 6l-6 6 6 6',
  flame: 'M12 3s5 4.5 5 10a5 5 0 0 1-10 0c0-2.5 1.5-4 1.5-4S9 11 11 11c0-3 1-5.5 1-8z',
  onsen: 'M3 14h18v1a5 5 0 0 1-5 5H8a5 5 0 0 1-5-5zM8 4c-1 1.5 1 2.5 0 4M12 4c-1 1.5 1 2.5 0 4M16 4c-1 1.5 1 2.5 0 4',
  laundry: 'M5 3h14v18H5zM5 7h14M8 5h.01M12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8',
  ski: 'M4 20l16-6M7 10l4 4 3-1M14 6a2 2 0 1 0 0-.01M10 9l4-1 2 3',
  spa: 'M12 20c-4 0-7-3-7-7 3 0 5 1 7 3 2-2 4-3 7-3 0 4-3 7-7 7zM12 16c-2-2-2-6 0-10 2 4 2 8 0 10',
  help: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6V14M12 17h.01',
  map: 'M3 6l6-2 6 2 6-2v14l-6 2-6-2-6 2zM9 4v14M15 6v14',
  heart: 'M12 20s-7-4.4-9-9a5 5 0 0 1 9-3 5 5 0 0 1 9 3c-2 4.6-9 9-9 9z',
  mail: 'M3 6h18v12H3zM3 7l9 6 9-6',
  pen: 'M4 20h4L19 9l-4-4L4 16zM14 6l4 4',
} satisfies Record<string, string>;
export function Icon({ name, size = 18, className }: { name: keyof typeof ICON_PATHS | Amenity; size?: number; className?: string }) {
  return (
    <svg className={`icon ${className ?? ''}`} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}

export function AmenityList({ items, limit }: { items: Amenity[]; limit?: number }) {
  const shown = limit ? items.slice(0, limit) : items;
  return (
    <ul className="amenities">
      {shown.map((a) => <li key={a}><Icon name={a} size={16} />{AMENITY_LABEL[a]}</li>)}
      {limit && items.length > limit && <li className="muted">ほか {items.length - limit} 件</li>}
    </ul>
  );
}

// ---------- 評価（10点満点のスコア＋言葉＋件数） ----------
// rating が null（口コミがまだ無い・読み込み前）なら点を出さない
export function Score({ rating, reviews, compact }: { rating: number | null; reviews: number; compact?: boolean }) {
  if (rating == null) {
    return (
      <div className={`score ${compact ? 'score--compact' : ''}`} aria-label="評価はまだありません">
        <span className="score__text"><span className="muted">クチコミ {reviews.toLocaleString()}件</span></span>
      </div>
    );
  }
  return (
    <div className={`score ${compact ? 'score--compact' : ''}`} aria-label={`評価 ${rating.toFixed(1)}（${reviews.toLocaleString()}件）`}>
      <span className="score__num">{rating.toFixed(1)}</span>
      <span className="score__text">
        <strong>{ratingLabel(rating)}</strong>
        <span className="muted">クチコミ {reviews.toLocaleString()}件</span>
      </span>
    </div>
  );
}

export function Stars({ n }: { n: number }) {
  return <span className="stars" aria-label={`${n}つ星`}>{'★'.repeat(n)}</span>;
}

// ---------- 予約の手順（入力 → 確認 → 完了） ----------
export function Steps({ current }: { current: 1 | 2 | 3 }) {
  const steps = ['お客様情報の入力', '内容の確認', '予約完了'];
  return (
    <ol className="steps" aria-label="予約の手順">
      {steps.map((s, i) => {
        const n = i + 1;
        const state = n < current ? 'done' : n === current ? 'current' : 'todo';
        return (
          <li key={s} className={`steps__item steps__item--${state}`} aria-current={state === 'current' ? 'step' : undefined}>
            <span className="steps__dot">{state === 'done' ? <Icon name="check" size={14} /> : n}</span>
            <span className="steps__label">{s}</span>
          </li>
        );
      })}
    </ol>
  );
}

// ---------- 検索窓（トップ・検索結果・ホテル詳細で共通） ----------
export interface SearchQuery { area: string; checkIn: string; checkOut: string; guests: number }

export function defaultQuery(q?: URLSearchParams): SearchQuery {
  const checkIn = q?.get('checkIn') || addDays(todayJst(), 14);
  const checkOut = q?.get('checkOut') || addDays(checkIn, 1);
  // 行き先はエリアの slug。以前の URL（都道府県名）も読み替える
  return { area: normalizeArea(q?.get('area') ?? ''), checkIn, checkOut, guests: Number(q?.get('guests')) || 2 };
}

// 販売している宿泊日の最後（サーバーの見本データ seed.ts の TO の前日）。1回の予約は最長14泊（サーバーの MAX_NIGHTS）
export const SALES_LAST_NIGHT = '2027-03-31';
export const MAX_NIGHTS = 14;

// 同時に走らせる数を絞って順に処理する（ホテルごとの空室検索を一度に投げすぎない）
export async function mapLimit<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  }));
  return out;
}

// お気に入りのボタン（ハート）。押すとブラウザに保存する
export function FavButton({ code, name, className = '' }: { code: string; name: string; className?: string }) {
  const fav = useFavorites();
  const on = fav.has(code);
  return (
    <button type="button" className={`fav-btn ${on ? 'is-on' : ''} ${className}`} aria-pressed={on}
      aria-label={on ? `${name}をお気に入りから外す` : `${name}をお気に入りに追加`} title={on ? 'お気に入りから外す' : 'お気に入りに追加'}
      onClick={(e) => {
        e.preventDefault(); e.stopPropagation();
        if (!fav.toggle(code)) alert(`お気に入りは${FAV_MAX}件までです。お気に入りのページで不要なものを外してください。`);
      }}>
      <Icon name="heart" size={18} />
    </button>
  );
}

// パンくず（トップ › 地方 › 都道府県 › エリア › 今のページ）
export function Breadcrumbs({ area, current, q }: { area?: string; current?: string; q?: SearchQuery }) {
  const trail = area ? displayTrail(area) : [];
  const qs = q ? `?${toQueryString({ ...q, area: '' })}` : '';
  return (
    <nav className="crumbs" aria-label="現在地">
      <ol>
        <li><Link href="/">トップ</Link></li>
        <li><Link href="/areas">エリアから探す</Link></li>
        {trail.map((a, i) => (
          <li key={a.slug}>
            {i === trail.length - 1 && !current ? <span aria-current="page">{a.name}</span> : <Link href={`/areas/${a.slug}${qs}`}>{a.name}</Link>}
          </li>
        ))}
        {current && <li><span aria-current="page">{current}</span></li>}
      </ol>
    </nav>
  );
}

// 行き先の選択肢（地方ごとにまとめ、地方・都道府県・エリアを字下げで並べる）。
// 地方も選べる（地方のページから来たとき、検索窓に「すべてのエリア」と出さない）。北海道・沖縄のように同名の都道府県は1回だけ
function AreaOptions() {
  return (
    <>
      {regions().map((r) => (
        <optgroup key={r.slug} label={r.name}>
          <option value={r.slug}>{r.name}（すべて）</option>
          {childrenOf(r.slug).map((p) => (
            <Fragment key={p.slug}>
              {!isSameAsParent(p) && <option value={p.slug}>{'\u3000'}{p.name}（すべて）</option>}
              {childrenOf(p.slug).map((a) => <option key={a.slug} value={a.slug}>{isSameAsParent(p) ? '\u3000' : '\u3000\u3000'}{a.name}</option>)}
            </Fragment>
          ))}
        </optgroup>
      ))}
    </>
  );
}

export function toQueryString(s: SearchQuery): string {
  const p = new URLSearchParams({ checkIn: s.checkIn, checkOut: s.checkOut, guests: String(s.guests) });
  if (s.area) p.set('area', s.area);
  return p.toString();
}

// rating：表示中の口コミの平均（10点満点・口コミが無ければ null）。reviewCount：その件数
export interface HotelLite { code: string; name: string; city: string; rating: number | null; reviewCount: number; roomTypes: { id: number; code: string; name: string; capacity: number }[] }
let hotelsCache: Promise<HotelLite[]> | null = null;
export function loadHotels(): Promise<HotelLite[]> {
  hotelsCache ??= api<{ hotels: HotelLite[] }>('/api/hotels').then((r) => r.hotels).catch((e) => { hotelsCache = null; throw e; });
  return hotelsCache;
}
export function useHotelList(): HotelLite[] {
  return useHotelsState().list;
}
// 読み込み中・失敗を区別する（読み込み中に「0軒」「準備中」と出さない）
export function useHotelsState(): { list: HotelLite[]; loaded: boolean; failed: boolean } {
  const [st, setSt] = useState<{ list: HotelLite[]; loaded: boolean; failed: boolean }>({ list: [], loaded: false, failed: false });
  useEffect(() => {
    loadHotels().then((list) => setSt({ list, loaded: true, failed: false })).catch(() => setSt({ list: [], loaded: false, failed: true }));
  }, []);
  return st;
}

export function SearchBox({ initial, variant = 'bar', showArea = true }: { initial: SearchQuery; variant?: 'hero' | 'bar'; showArea?: boolean }) {
  const [q, setQ] = useState(initial);
  const set = <K extends keyof SearchQuery>(k: K, v: SearchQuery[K]) => setQ((p) => ({ ...p, [k]: v }));
  const error = q.checkOut <= q.checkIn ? 'チェックアウトはチェックインより後の日付にしてください'
    : nightsBetween(q.checkIn, q.checkOut) > MAX_NIGHTS ? `ご予約は1回${MAX_NIGHTS}泊までです`
    : q.checkIn > SALES_LAST_NIGHT ? `${jpDate(SALES_LAST_NIGHT)}の宿泊分まで販売しています` : '';

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (error) return;
    navigate(`/search?${toQueryString(q)}`);
  }
  return (
    <form className={`searchbox searchbox--${variant} ${showArea ? '' : 'searchbox--noarea'}`} onSubmit={submit} role="search">
      {showArea && (
        <label className="searchbox__area">
          <span><Icon name="pin" size={14} />行き先</span>
          <select value={q.area} onChange={(e) => set('area', e.target.value)}>
            <option value="">すべてのエリア</option>
            <AreaOptions />
          </select>
        </label>
      )}
      <label>
        <span><Icon name="calendar" size={14} />チェックイン</span>
        <input type="date" value={q.checkIn} min={todayJst()} max={SALES_LAST_NIGHT} onChange={(e) => {
          const v = e.target.value;
          setQ((p) => ({ ...p, checkIn: v, checkOut: p.checkOut <= v ? addDays(v, 1) : p.checkOut }));
        }} required />
      </label>
      <label>
        <span><Icon name="calendar" size={14} />チェックアウト</span>
        <input type="date" value={q.checkOut} min={addDays(q.checkIn, 1)} max={[addDays(q.checkIn, MAX_NIGHTS), addDays(SALES_LAST_NIGHT, 1)].sort()[0]} onChange={(e) => set('checkOut', e.target.value)} required />
      </label>
      <label className="searchbox__guests">
        <span><Icon name="people" size={14} />人数</span>
        <select value={q.guests} onChange={(e) => set('guests', Number(e.target.value))}>
          {[1, 2, 3, 4].map((n) => <option key={n} value={n}>大人 {n}名</option>)}
        </select>
      </label>
      <button type="submit" className="searchbox__submit"><Icon name="search" size={18} />検索</button>
      {error && <p className="searchbox__error">{error}</p>}
    </form>
  );
}

// 泊数
export function nightsBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

// 日付の見せ方（2026-12-11 → 12月11日(金)）
export function jpDate(d: string): string {
  const t = new Date(`${d}T00:00:00Z`);
  return `${t.getUTCMonth() + 1}月${t.getUTCDate()}日(${'日月火水木金土'[t.getUTCDay()]})`;
}
