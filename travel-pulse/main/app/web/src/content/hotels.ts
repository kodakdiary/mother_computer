// ホテルの掲載情報（紹介文・写真・設備・評価・部屋の説明・エリア）。
// 予約・在庫・料金はサーバー（DB）が正。ここは見せ方だけで、DB には入れない（予約の仕組みに影響させない）。
// ホテル・住所はすべて架空（サイト下部にデモである旨を表示）。評価と口コミの件数は DB の口コミから（/api/hotels）。ホテル名・会社は架空（各事業者のブランド名付き。DB の見本データ app/api/src/seed.ts が正）
import widths from '../assets/photos/widths.json';
const photos = import.meta.glob<string>('../assets/photos/*.webp', { eager: true, import: 'default' });
export const photo = (name: string): string => photos[`../assets/photos/${name}.webp`] ?? '';
export const hasPhoto = (name: string): boolean => `../assets/photos/${name}.webp` in photos;

// 写真の軽い版（scripts/photos/make-small.cjs で作る）：sm＝幅800px（全部）、md＝幅1200px（元が1200pxより大きい写真だけ）。
// 元は1200〜1800px（20MB）で、スマホでも全部そのまま読んでいた（⑤）。srcset（各版の実際の幅）と枠の大きさ（sizes）を渡し、
// 端末の画素密度に合わせてどれを読むかはブラウザが決める。版の幅・元の幅は widths.json（make-small.cjs が書く実測値。
// 1200と決め打ちすると3倍密度のスマホが元の1800pxを読む＝敵対的レビュー。指紋入りの manifest.json は JS に入れない）
const small = import.meta.glob<string>('../assets/photos/sm/*.webp', { eager: true, import: 'default' });
const medium = import.meta.glob<string>('../assets/photos/md/*.webp', { eager: true, import: 'default' });
// 枠の大きさ。CSS（styles-customer.css・styles-catalog.css）の段組みに合わせる。列の変わり目は枠ごとに違うので各行に書く。
// 写真はすべて縦横比3:2。枠いっぱいに切り抜く写真（object-fit: cover）は、高さで決まる幅（高さ×1.5）も見込む。合っているかは scripts/screen-check/photos.cjs で測る
export const SIZES = {
  // 検索結果のカード：列は280px（1100px以下は220px）だが、高さに合わせて切り抜くと PC で約490px・それ以下で約340px。
  // 641〜720px は本文の列が狭く折り返してカードが高くなり約490px
  result: '(max-width: 640px) 100vw, (max-width: 720px) 500px, (max-width: 1100px) 360px, 500px',
  row: '(max-width: 640px) 100vw, 360px', // 部屋のカード（列は240〜300px。高さに合わせて切り抜くと実際は約340px）
  // 宿のカード（トップ・ほかのホテル）：列は minmax(280px,1fr) で641px以上は2列以上。4:3の枠に切り抜くので幅の1.125倍
  dest: '(max-width: 640px) 100vw, (max-width: 920px) 57vw, 400px',
  place: '(max-width: 720px) 50vw, 360px', // 人気の行き先（スマホ2列）
  kind: '(max-width: 900px) 50vw, 270px', // 宿のタイプ（4列・900px 以下2列）
  side: '240px', // エリア・お気に入りの横並びカード（幅140px・高さに合わせて切り抜く）
  sale: '(max-width: 690px) 100vw, (max-width: 1100px) 50vw, 360px', // タイムセール（列は minmax(320px,1fr)。約690px以上で2列）
  summary: '(max-width: 900px) 100vw, 340px', // 予約のまとめ（900px 以下は全幅で一番上）
  // 予約確認：列は240pxだが高さは本文（約290px〜。タブレットでは折り返してさらに高い）に合わせて切り抜く＝幅は約440〜560px
  reservation: '(max-width: 640px) 100vw, 480px',
  // ホテルの大きな写真：721px以上は高さ408px固定（.gallery の行200px×2）で切り抜くので、幅は常に約612px以上
  main: '(max-width: 720px) 100vw, 620px',
  thumb: '(max-width: 720px) 50vw, (max-width: 1120px) 25vw, 300px', // ホテルの小さな写真
  viewer: '(max-height: 500px) 75vw, (max-width: 1200px) 100vw, 1200px', // 写真ビューア（横持ちのスマホは高さで決まり幅いっぱいにならない）
} as const;
const widthOf = (widths as { w: Record<string, number> }).w;
const VER = (widths as { sizes: { sm: number; md: number } }).sizes;
export function photoImg(name: string, sizes: string): { src: string; srcSet?: string; sizes?: string } {
  const src = photo(name);
  const w = widthOf[name];
  const sm = small[`../assets/photos/sm/${name}.webp`];
  if (!src || !w || !sm) return { src };
  const md = medium[`../assets/photos/md/${name}.webp`];
  return { src, srcSet: [`${sm} ${VER.sm}w`, md && `${md} ${VER.md}w`, `${src} ${w}w`].filter(Boolean).join(', '), sizes };
}

export type Amenity = 'wifi' | 'breakfast' | 'pool' | 'bath' | 'restaurant' | 'parking' | 'gym' | 'nosmoke' | 'frontdesk' | 'shuttle' | 'beach' | 'lounge' | 'onsen' | 'laundry' | 'ski' | 'spa';
export const AMENITY_LABEL: Record<Amenity, string> = {
  wifi: '無料 Wi-Fi', breakfast: '朝食あり', pool: 'プール', bath: '大浴場', restaurant: 'レストラン', parking: '駐車場',
  gym: 'フィットネス', nosmoke: '全室禁煙', frontdesk: '24時間フロント', shuttle: '送迎あり', beach: 'ビーチ徒歩1分', lounge: 'ラウンジ',
  onsen: '天然温泉', laundry: 'コインランドリー', ski: 'スキー場隣接', spa: 'スパ',
};

export type HotelKind = 'city' | 'biz' | 'ryokan' | 'resort';
export const KIND_LABEL: Record<HotelKind, string> = { city: 'シティホテル', biz: 'ビジネスホテル', ryokan: '旅館', resort: 'リゾート' };

export interface RoomContent {
  photos: string[];
  size: number; // ㎡
  bed: string;
  view: string;
  features: string[];
}

export interface HotelContent {
  kind: HotelKind;
  areaSlug: string; // content/areas.ts のエリア
  area: string; // 表示用（例：東京・お台場）
  catch: string;
  description: string;
  address: string;
  access: string;
  stars: number;
  hero: string;
  gallery: string[];
  amenities: Amenity[];
  highlights: string[];
  rooms: Record<string, RoomContent>; // 部屋タイプのコードごと（DB の room_types.code）
}

// ---------- 種類ごとの部屋の見せ方（新しく足したホテルで共通に使う） ----------
const cityRooms = (view: string, bay: string): Record<string, RoomContent> => ({
  STD: { photos: ['city-double', 'city-bath'], size: 24, bed: 'ダブルベッド 1台（160cm）', view: 'シティビュー', features: ['ネスプレッソ', '加湿空気清浄機', 'レインシャワー'] },
  TWN: { photos: ['city-twin', 'city-bath'], size: 32, bed: 'シングルベッド 2台（120cm）', view, features: [`${view}確約`, 'ワークデスク', 'バスタブ付き'] },
  FAM: { photos: ['city-family', 'city-bath'], size: 44, bed: 'セミダブル 2台＋ソファベッド', view: 'シティビュー', features: ['最大4名', 'お子様用アメニティ', '電子レンジ'] },
  STE: { photos: ['city-suite', 'city-double', 'city-bath'], size: 70, bed: 'キングベッド 1台（200cm）', view: bay, features: ['リビングルーム', 'ラウンジ利用可', 'ビューバス'] },
});
const bizRooms = (): Record<string, RoomContent> => ({
  SGL: { photos: ['biz-single', 'biz-bath'], size: 14, bed: 'シングルベッド 1台（120cm）', view: 'シティビュー', features: ['ワークデスク', '高速 Wi-Fi', '加湿空気清浄機'] },
  DBL: { photos: ['biz-double', 'biz-bath'], size: 17, bed: 'ダブルベッド 1台（140cm）', view: 'シティビュー', features: ['ワークデスク', 'ズボンプレッサー', '電子レンジ（フロア共用）'] },
  TWN: { photos: ['biz-twin', 'biz-bath'], size: 22, bed: 'シングルベッド 2台（110cm）', view: 'シティビュー', features: ['ソファ', 'バス・トイレ別', '冷蔵庫'] },
});
// 温泉地でない旅館（浅草）は、客室の風呂を温泉と書かない・夕食なし
const ryokanRooms = (view: string, town = false): Record<string, RoomContent> => ({
  WA: { photos: ['ryokan-washitsu', 'ryokan-washitsu2'], size: 38, bed: 'お布団（最大4名）', view, features: ['広縁', '浴衣・作務衣', 'お茶とお茶菓子'] },
  WAYO: { photos: ['ryokan-wayo', 'ryokan-washitsu2'], size: 48, bed: 'セミダブル 2台＋和室（お布団2組）', view, features: ['最大4名', 'ベッドと畳の両方', '広縁'] },
  ROT: { photos: town ? ['ryokan-onsen', 'ryokan-washitsu2'] : ['ryokan-rotenburo-room', 'ryokan-onsen'], size: 55, bed: 'ツインベッド＋和室', view, features: town ? ['テラスに檜の客室風呂', '朝食はお部屋食', 'レイトチェックアウト 12時'] : ['客室露天風呂（源泉かけ流し）', '夕食はお部屋食', 'レイトチェックアウト 12時'] },
});
const resortRooms = (viewPhoto: string, view: string, villa: string): Record<string, RoomContent> => ({
  GDN: { photos: ['resort-garden', 'city-bath'], size: 36, bed: 'ダブルベッド 1台（180cm）', view: 'ガーデンビュー', features: ['バルコニー', 'ネスプレッソ', 'バスタブ付き'] },
  VIEW: { photos: [viewPhoto, 'city-bath'], size: 40, bed: 'シングルベッド 2台（120cm）', view, features: [`${view}確約`, 'バルコニー', 'ソファ'] },
  FAM: { photos: ['resort-family', 'resort-garden'], size: 60, bed: 'セミダブル 2台＋ソファベッド', view: 'ガーデンビュー', features: ['最大4名', 'キッチネット', 'お子様用アメニティ'] },
  VIL: { photos: ['resort-villa', viewPhoto], size: 110, bed: 'キングベッド 1台＋ツインベッド', view, features: ['一棟貸し', villa === 'プールヴィラ' ? 'プライベートプール' : '暖炉とテラス', 'ラウンジ利用可'] },
});

export const HOTEL_CONTENT: Record<string, HotelContent> = {
  // ---------- 最初からある3軒 ----------
  'TP-TOKYO': {
    kind: 'city', areaSlug: 'odaiba',
    area: '東京・お台場',
    catch: 'ベイエリアの夜景を独り占めする、都会のリトリート',
    description:
      'レインボーブリッジを望むウォーターフロントに建つシティホテル。全室から東京湾またはシティビューを楽しめます。羽田空港からのアクセスも良く、ビジネスにも観光にも最適です。',
    address: '東京都江東区有明 9-9-9（架空）',
    access: 'ゆりかもめ「有明」駅から徒歩3分／羽田空港から車で20分',
    stars: 4,
    hero: 'tokyo-hero',
    gallery: ['tokyo-hero', 'tokyo-lobby', 'tokyo-nightview', 'tokyo-restaurant', 'tokyo-breakfast', 'tokyo-dusk'],
    amenities: ['wifi', 'breakfast', 'restaurant', 'gym', 'lounge', 'frontdesk', 'nosmoke', 'parking'],
    highlights: ['高層階から東京湾の夜景', '駅から徒歩3分', '朝食ビュッフェが好評'],
    rooms: {
      STD: { photos: ['tokyo-std', 'bath-1'], size: 22, bed: 'ダブルベッド 1台（160cm）', view: 'シティビュー', features: ['ネスプレッソ', '加湿空気清浄機', 'レインシャワー'] },
      TWN: { photos: ['tokyo-twn', 'bath-1'], size: 30, bed: 'シングルベッド 2台（120cm）', view: 'ベイビュー', features: ['ベイビュー確約', 'ワークデスク', 'バスタブ付き'] },
      FAM: { photos: ['tokyo-fam', 'bath-1'], size: 42, bed: 'セミダブル 2台＋ソファベッド', view: 'シティビュー', features: ['最大4名', 'お子様用アメニティ', '電子レンジ'] },
      STE: { photos: ['tokyo-ste', 'tokyo-nightview', 'bath-2'], size: 68, bed: 'キングベッド 1台（200cm）', view: 'ベイビュー（高層階）', features: ['リビングルーム', 'ラウンジ利用可', 'ビューバス'] },
    },
  },
  'TP-KYOTO': {
    kind: 'city', areaSlug: 'shijo',
    area: '京都・四条',
    catch: '町家の静けさと、現代の心地よさが重なる宿',
    description:
      '祇園・四条河原町まで徒歩圏内。京町家の意匠を取り入れた館内で、畳の和室から洋室までお選びいただけます。朝は京のおばんざいを取り入れた和朝食をご用意しています。',
    address: '京都府京都市下京区四条通 9-9（架空）',
    access: '阪急「京都河原町」駅から徒歩5分／京都駅から車で12分',
    stars: 4,
    hero: 'kyoto-hero',
    gallery: ['kyoto-hero', 'kyoto-tatami', 'kyoto-pagoda', 'kyoto-tatami2', 'kyoto-breakfast', 'kyoto-std'],
    amenities: ['wifi', 'breakfast', 'bath', 'restaurant', 'frontdesk', 'nosmoke'],
    highlights: ['祇園まで徒歩10分', '天然木と畳の客室', '大浴場あり'],
    rooms: {
      STD: { photos: ['kyoto-std', 'bath-2'], size: 20, bed: 'ダブルベッド 1台（160cm）', view: '中庭ビュー', features: ['檜の香りのアメニティ', 'レインシャワー', '作務衣'] },
      TWN: { photos: ['kyoto-twn', 'bath-2'], size: 26, bed: 'シングルベッド 2台（110cm）', view: '町並みビュー', features: ['クラシックな木製家具', 'バスタブ付き', '作務衣'] },
      FAM: { photos: ['kyoto-tatami', 'kyoto-tatami2'], size: 48, bed: 'お布団 4組（和室）', view: '中庭ビュー', features: ['最大4名', '畳の和室', '小さなお子様も安心'] },
      STE: { photos: ['kyoto-ste', 'kyoto-tatami2', 'bath-2'], size: 60, bed: 'キングベッド 1台＋和室', view: '坪庭付き', features: ['専用坪庭', '和洋室', '檜風呂'] },
    },
  },
  'TP-OKINAWA': {
    kind: 'resort', areaSlug: 'onna',
    area: '沖縄・恩納村',
    catch: '透き通る海まで徒歩1分。何もしない贅沢を',
    description:
      '白い砂浜と遠浅の海に面したビーチリゾート。ガーデンプールやオーシャンビューの客室で、ゆったりとした南国の時間をお過ごしください。那覇空港からの送迎もご用意しています。',
    address: '沖縄県国頭郡恩納村 9-9（架空）',
    access: '那覇空港から車で60分（送迎バスあり・要予約）',
    stars: 5,
    hero: 'okinawa-hero',
    gallery: ['okinawa-hero', 'okinawa-hotel', 'okinawa-pool', 'okinawa-beach', 'okinawa-twn', 'okinawa-breakfast'],
    amenities: ['wifi', 'breakfast', 'pool', 'beach', 'restaurant', 'shuttle', 'parking', 'nosmoke'],
    highlights: ['プライベートビーチ', 'インフィニティプール', '空港送迎あり'],
    rooms: {
      STD: { photos: ['okinawa-std', 'bath-1'], size: 32, bed: 'ダブルベッド 1台（180cm）', view: 'ガーデンビュー', features: ['バルコニー', 'ビーチタオル', 'レインシャワー'] },
      TWN: { photos: ['okinawa-twn', 'okinawa-beach', 'bath-1'], size: 38, bed: 'シングルベッド 2台（120cm）', view: 'オーシャンビュー', features: ['オーシャンビュー確約', 'バルコニー', 'バスタブ付き'] },
      FAM: { photos: ['okinawa-fam', 'bath-1'], size: 52, bed: 'セミダブル 2台＋ソファベッド', view: 'ガーデンビュー', features: ['最大4名', 'お子様用アメニティ', 'キッチネット'] },
      STE: { photos: ['okinawa-ste', 'okinawa-pool', 'bath-2'], size: 90, bed: 'キングベッド 1台（200cm）', view: 'オーシャンビュー（最上階）', features: ['リビング＆ダイニング', 'ジェットバス', 'プールサイドカバナ利用可'] },
    },
  },

  // ---------- 北海道 ----------
  'TP-SAPPORO': {
    kind: 'biz', areaSlug: 'sapporo', area: '北海道・札幌すすきの',
    catch: 'すすきのの夜も、朝の市場も、歩いて楽しむ',
    description: '地下鉄の駅から徒歩2分。雪の日も地下歩行空間で大通・札幌駅方面へ移動できます。朝食では北海道の海の幸を使ったミニ海鮮丼が人気です。',
    address: '北海道札幌市中央区南4条西 9-9（架空）',
    access: '地下鉄「すすきの」駅から徒歩2分／新千歳空港から電車で45分',
    stars: 3,
    hero: 'sapporo-hero', gallery: ['sapporo-hero', 'sapporo-extra', 'biz-double', 'biz-twin'],
    amenities: ['wifi', 'breakfast', 'bath', 'laundry', 'frontdesk', 'nosmoke'],
    highlights: ['地下鉄駅から徒歩2分', '朝食のミニ海鮮丼', '大浴場で温まれる'],
    rooms: bizRooms(),
  },
  'TP-NISEKO': {
    kind: 'resort', areaSlug: 'niseko', area: '北海道・ニセコ',
    catch: 'ゲレンデまで歩いて30秒。パウダースノーの朝へ',
    description: 'スキー場のゴンドラ乗り場に隣接するマウンテンリゾート。暖炉のラウンジ、天然温泉、北海道の食材を使ったディナーで、滑った後の時間もゆっくりお過ごしください。夏は高原のアクティビティの拠点に。',
    address: '北海道虻田郡倶知安町 9-9（架空）',
    access: '新千歳空港から車で2時間（冬季は空港シャトルあり・要予約）',
    stars: 5,
    hero: 'niseko-hero', gallery: ['niseko-hero', 'niseko-extra', 'resort-mountain', 'resort-family', 'resort-villa', 'resort-breakfast'],
    amenities: ['wifi', 'breakfast', 'onsen', 'restaurant', 'ski', 'shuttle', 'parking', 'lounge'],
    highlights: ['スキー場に隣接', '暖炉のラウンジ', '天然温泉'],
    rooms: resortRooms('resort-mountain', 'マウンテンビュー', 'ログヴィラ'),
  },

  // ---------- 東北 ----------
  'TP-SENDAI': {
    kind: 'biz', areaSlug: 'sendai', area: '宮城・仙台駅周辺',
    catch: '新幹線を降りて5分。東北を巡る旅の拠点に',
    description: '仙台駅の西口から徒歩5分。広めのデスクと高速 Wi-Fi で、出張の作業もはかどります。朝食には牛たんのミニ丼や地元のずんだ餅もご用意しています。',
    address: '宮城県仙台市青葉区中央 9-9（架空）',
    access: 'JR「仙台」駅から徒歩5分／仙台空港から電車で25分',
    stars: 3,
    hero: 'sendai-hero', gallery: ['sendai-hero', 'sendai-extra', 'biz-single', 'biz-twin'],
    amenities: ['wifi', 'breakfast', 'laundry', 'frontdesk', 'nosmoke', 'parking'],
    highlights: ['仙台駅から徒歩5分', '広いワークデスク', '朝食に牛たん'],
    rooms: bizRooms(),
  },

  // ---------- 関東 ----------
  'TP-GINZA': {
    kind: 'city', areaSlug: 'ginza', area: '東京・銀座',
    catch: '銀座の中心で、上質な静けさを',
    description: '銀座の目抜き通りから一本入った、落ち着いたラグジュアリーホテル。最上階のバーからは東京タワーと都心の夜景を一望できます。東京駅へも車で5分。',
    address: '東京都中央区銀座 9-9-9（架空）',
    access: '東京メトロ「銀座」駅から徒歩2分／東京駅から車で5分',
    stars: 5,
    hero: 'ginza-hero', gallery: ['ginza-hero', 'ginza-extra', 'city-suite', 'city-twin', 'city-breakfast'],
    amenities: ['wifi', 'breakfast', 'restaurant', 'lounge', 'spa', 'gym', 'frontdesk', 'nosmoke'],
    highlights: ['銀座駅から徒歩2分', '最上階のルーフトップバー', 'スパとフィットネス'],
    rooms: cityRooms('タワービュー', 'タワービュー（最上階）'),
  },
  'TP-SHINJUKU': {
    kind: 'biz', areaSlug: 'shinjuku', area: '東京・新宿',
    catch: '新宿駅から歩いて6分。どこへ行くにも身軽に',
    description: '新宿駅の南口から徒歩6分。コンパクトながら機能的な客室で、観光にも出張にも使いやすいホテルです。羽田・成田への直行バスが発着する新宿のバスターミナルも徒歩圏です。',
    address: '東京都渋谷区代々木 9-9（架空）',
    access: 'JR「新宿」駅南口から徒歩6分',
    stars: 3,
    hero: 'shinjuku-hero', gallery: ['shinjuku-hero', 'shinjuku-extra', 'biz-double', 'biz-single'],
    amenities: ['wifi', 'laundry', 'frontdesk', 'nosmoke'],
    highlights: ['新宿駅から徒歩6分', '空港バスの発着地が近い', '24時間フロント'],
    rooms: bizRooms(),
  },
  'TP-ASAKUSA': {
    kind: 'ryokan', areaSlug: 'asakusa', area: '東京・浅草',
    catch: '下町の路地に佇む、都会の小さな宿',
    description: '浅草寺まで歩いて7分。路地に面した数寄屋造りの小さな宿で、畳の客室と檜の湯船がお迎えします。夕食は付けず、浅草の食べ歩きを楽しむ方に人気です。',
    address: '東京都台東区浅草 9-9（架空）',
    access: '東京メトロ「浅草」駅から徒歩5分',
    stars: 4,
    hero: 'asakusa-hero', gallery: ['asakusa-hero', 'asakusa-extra', 'ryokan-washitsu', 'ryokan-onsen'],
    amenities: ['wifi', 'breakfast', 'bath', 'nosmoke', 'frontdesk'],
    highlights: ['浅草寺まで徒歩7分', '檜の大浴場', '着物の着付けプランあり'],
    rooms: ryokanRooms('路地の坪庭ビュー', true),
  },
  'TP-YOKOHAMA': {
    kind: 'city', areaSlug: 'yokohama', area: '神奈川・横浜みなとみらい',
    catch: '港の灯りに包まれる、ベイサイドの一夜',
    description: 'みなとみらいの海沿いに建つシティホテル。観覧車と港の夜景を客室から楽しめます。赤レンガ倉庫や中華街へも散歩がてら歩いて行けます。',
    address: '神奈川県横浜市西区みなとみらい 9-9（架空）',
    access: 'みなとみらい線「みなとみらい」駅から徒歩4分',
    stars: 4,
    hero: 'yokohama-hero', gallery: ['yokohama-hero', 'yokohama-extra', 'city-twin', 'city-family', 'city-breakfast'],
    amenities: ['wifi', 'breakfast', 'restaurant', 'pool', 'gym', 'parking', 'nosmoke'],
    highlights: ['港の夜景', '中華街へ徒歩15分', '屋内プール'],
    rooms: cityRooms('ハーバービュー', 'ハーバービュー（高層階）'),
  },
  'TP-HAKONE': {
    kind: 'ryokan', areaSlug: 'hakone', area: '神奈川・箱根',
    catch: '富士を望む湯に、ただ身をゆだねる',
    description: '芦ノ湖を見下ろす高台の温泉旅館。源泉かけ流しの露天風呂から、晴れた日には富士山を望めます。夕食は相模湾の魚と箱根西麓の野菜を使った会席料理です。',
    address: '神奈川県足柄下郡箱根町 9-9（架空）',
    access: '箱根湯本駅から車で30分（送迎あり・要予約）',
    stars: 5,
    hero: 'hakone-hero', gallery: ['hakone-hero', 'hakone-extra', 'ryokan-rotenburo-room', 'ryokan-wayo', 'ryokan-kaiseki'],
    amenities: ['wifi', 'breakfast', 'onsen', 'restaurant', 'shuttle', 'parking', 'nosmoke'],
    highlights: ['露天風呂から富士山', '源泉かけ流し', '会席料理の夕食'],
    rooms: ryokanRooms('芦ノ湖ビュー'),
  },

  // ---------- 中部 ----------
  'TP-KARUIZAWA': {
    kind: 'resort', areaSlug: 'karuizawa', area: '長野・軽井沢',
    catch: '森の音で目覚める、高原の休日',
    description: '旧軽井沢の森の中に点在するコテージとホテル棟。テラスで朝食をとり、自転車で町を巡る――そんな過ごし方がよく似合います。冬は暖炉のあるコテージが人気です。',
    address: '長野県北佐久郡軽井沢町 9-9（架空）',
    access: '北陸新幹線「軽井沢」駅から車で10分',
    stars: 4,
    hero: 'karuizawa-hero', gallery: ['karuizawa-hero', 'karuizawa-extra', 'resort-mountain', 'resort-villa', 'resort-breakfast'],
    amenities: ['wifi', 'breakfast', 'restaurant', 'spa', 'parking', 'nosmoke'],
    highlights: ['森の中のコテージ', 'テラスで朝食', 'レンタサイクル無料'],
    rooms: resortRooms('resort-mountain', 'フォレストビュー', 'コテージ'),
  },
  'TP-KANAZAWA': {
    kind: 'ryokan', areaSlug: 'kanazawa', area: '石川・金沢',
    catch: '茶屋街の情緒と、加賀の美味に浸る',
    description: 'ひがし茶屋街まで歩いて5分の老舗の宿。加賀友禅のしつらいの客室で、日本海の幸を使った会席料理をお楽しみいただけます。兼六園へもタクシーで10分です。',
    address: '石川県金沢市東山 9-9（架空）',
    access: 'JR「金沢」駅から車で10分',
    stars: 4,
    hero: 'kanazawa-hero', gallery: ['kanazawa-hero', 'kanazawa-extra', 'ryokan-washitsu2', 'ryokan-kaiseki'],
    amenities: ['wifi', 'breakfast', 'bath', 'restaurant', 'parking', 'nosmoke'],
    highlights: ['ひがし茶屋街へ徒歩5分', '日本海の幸の会席', '加賀友禅のしつらい'],
    rooms: ryokanRooms('中庭ビュー'),
  },
  'TP-NAGOYA': {
    kind: 'biz', areaSlug: 'nagoya', area: '愛知・名古屋駅周辺',
    catch: '名古屋駅から徒歩3分。朝はゆっくり、移動はすばやく',
    description: '名古屋駅の太閤通口から徒歩3分。新幹線の始発にも余裕で間に合います。朝食の名古屋名物モーニングも好評です。',
    address: '愛知県名古屋市中村区椿町 9-9（架空）',
    access: 'JR「名古屋」駅から徒歩3分',
    stars: 3,
    hero: 'nagoya-hero', gallery: ['nagoya-hero', 'nagoya-extra', 'biz-twin', 'biz-single'],
    amenities: ['wifi', 'breakfast', 'bath', 'laundry', 'frontdesk', 'nosmoke'],
    highlights: ['名古屋駅から徒歩3分', '大浴場あり', '名物モーニング'],
    rooms: bizRooms(),
  },

  // ---------- 関西 ----------
  'TP-ARASHIYAMA': {
    kind: 'ryokan', areaSlug: 'arashiyama', area: '京都・嵐山',
    catch: '保津川のせせらぎと、竹林の静けさ',
    description: '渡月橋を望む川沿いの旅館。夕暮れどきの竹林の小径の散策、朝の川霧――嵐山の美しい時間を宿から楽しめます。京料理の会席と、檜の露天風呂をご用意しています。',
    address: '京都府京都市右京区嵯峨 9-9（架空）',
    access: '嵐電「嵐山」駅から徒歩6分／京都駅から車で30分',
    stars: 5,
    hero: 'arashiyama-hero', gallery: ['arashiyama-hero', 'arashiyama-extra', 'ryokan-rotenburo-room', 'ryokan-washitsu', 'ryokan-kaiseki'],
    amenities: ['wifi', 'breakfast', 'onsen', 'restaurant', 'parking', 'nosmoke'],
    highlights: ['渡月橋を望む', '京料理の会席', '檜の露天風呂'],
    rooms: ryokanRooms('川ビュー'),
  },
  'TP-UMEDA': {
    kind: 'city', areaSlug: 'umeda', area: '大阪・梅田',
    catch: 'キタの夜景を、地上35階のラウンジから',
    description: '梅田の高層ビルの上層階に位置するシティホテル。大阪駅と地下でつながり、雨の日も濡れずに移動できます。ラウンジからは大阪の街の灯りが一望です。',
    address: '大阪府大阪市北区梅田 9-9（架空）',
    access: 'JR「大阪」駅から地下通路で徒歩5分',
    stars: 4,
    hero: 'umeda-hero', gallery: ['umeda-hero', 'umeda-extra', 'city-double', 'city-suite', 'city-breakfast'],
    amenities: ['wifi', 'breakfast', 'restaurant', 'lounge', 'gym', 'frontdesk', 'nosmoke'],
    highlights: ['大阪駅と地下で直結', '上層階の夜景', 'クラブラウンジ'],
    rooms: cityRooms('シティビュー（高層階）', 'パノラマビュー'),
  },
  'TP-NAMBA': {
    kind: 'biz', areaSlug: 'namba', area: '大阪・なんば',
    catch: '道頓堀まで徒歩3分。食べ歩きの拠点に',
    description: 'なんば駅から徒歩4分。道頓堀・心斎橋・黒門市場へ歩いて行けます。関西空港へは南海電車で乗り換えなし。',
    address: '大阪府大阪市中央区難波 9-9（架空）',
    access: '南海「なんば」駅から徒歩4分／関西空港から電車で40分',
    stars: 3,
    hero: 'namba-hero', gallery: ['namba-hero', 'namba-extra', 'biz-double', 'biz-twin'],
    amenities: ['wifi', 'laundry', 'frontdesk', 'nosmoke'],
    highlights: ['道頓堀へ徒歩3分', '関西空港へ乗り換えなし', 'コインランドリー'],
    rooms: bizRooms(),
  },
  'TP-KOBE': {
    kind: 'city', areaSlug: 'kobe', area: '兵庫・神戸ハーバーランド',
    catch: '海と山に抱かれた、港町のホテル',
    description: '神戸港に面したハーバーランドのホテル。ポートタワーと港の夜景、六甲の山並みを客室から楽しめます。南京町や旧居留地へも歩いて行けます。',
    address: '兵庫県神戸市中央区東川崎町 9-9（架空）',
    access: 'JR「神戸」駅から徒歩5分',
    stars: 4,
    hero: 'kobe-hero', gallery: ['kobe-hero', 'kobe-extra', 'city-twin', 'city-family'],
    amenities: ['wifi', 'breakfast', 'restaurant', 'parking', 'nosmoke', 'frontdesk'],
    highlights: ['港の夜景', '南京町へ徒歩10分', '朝食に神戸のパン'],
    rooms: cityRooms('ハーバービュー', 'ハーバービュー（高層階）'),
  },

  // ---------- 中国 ----------
  'TP-HIROSHIMA': {
    kind: 'biz', areaSlug: 'hiroshima', area: '広島・広島市内',
    catch: '平和記念公園へ歩いて10分。宮島へも便利',
    description: '紙屋町の電停から徒歩2分。平和記念公園や原爆ドームへ歩いて行けます。宮島へは路面電車とフェリーで。朝食には広島のお好み焼きをご用意しています。',
    address: '広島県広島市中区紙屋町 9-9（架空）',
    access: '広島電鉄「紙屋町」電停から徒歩2分／広島駅から路面電車で15分',
    stars: 3,
    hero: 'hiroshima-hero', gallery: ['hiroshima-hero', 'hiroshima-extra', 'biz-twin', 'biz-double'],
    amenities: ['wifi', 'breakfast', 'laundry', 'frontdesk', 'nosmoke'],
    highlights: ['平和記念公園へ徒歩10分', '電停から徒歩2分', '朝食にお好み焼き'],
    rooms: bizRooms(),
  },

  // ---------- 九州 ----------
  'TP-HAKATA': {
    kind: 'city', areaSlug: 'hakata', area: '福岡・博多',
    catch: '空港から15分。博多の夜を、思いきり',
    description: '博多駅から徒歩4分、中洲の屋台街へもすぐのシティホテル。福岡空港から地下鉄で2駅と、到着した日から旅を楽しめます。',
    address: '福岡県福岡市博多区博多駅前 9-9（架空）',
    access: 'JR「博多」駅から徒歩4分／福岡空港から地下鉄で5分',
    stars: 4,
    hero: 'hakata-hero', gallery: ['hakata-hero', 'hakata-extra', 'city-double', 'city-family', 'city-breakfast'],
    amenities: ['wifi', 'breakfast', 'restaurant', 'bath', 'frontdesk', 'nosmoke'],
    highlights: ['博多駅から徒歩4分', '屋台街まで徒歩圏', '大浴場あり'],
    rooms: cityRooms('シティビュー', 'シティビュー（高層階）'),
  },
  'TP-YUFUIN': {
    kind: 'ryokan', areaSlug: 'yufuin', area: '大分・湯布院',
    catch: '朝霧の由布岳と、離れの湯',
    description: '由布岳のふもと、田園に囲まれた離れの宿。全室に源泉かけ流しの露天風呂を備えた客室もあります。朝は金鱗湖の朝霧の散歩がおすすめです。',
    address: '大分県由布市湯布院町 9-9（架空）',
    access: 'JR「由布院」駅から車で5分（送迎あり）',
    stars: 4,
    hero: 'yufuin-hero', gallery: ['yufuin-hero', 'yufuin-extra', 'ryokan-rotenburo-room', 'ryokan-onsen', 'ryokan-wayo'],
    amenities: ['wifi', 'breakfast', 'onsen', 'restaurant', 'shuttle', 'parking', 'nosmoke'],
    highlights: ['源泉かけ流し', '由布岳を望む露天風呂', '豊後牛の会席'],
    rooms: ryokanRooms('由布岳ビュー'),
  },

  // ---------- 沖縄 ----------
  'TP-NAHA': {
    kind: 'biz', areaSlug: 'naha', area: '沖縄・那覇',
    catch: '国際通りまで徒歩1分。南国の街歩きを',
    description: '国際通りに面したホテル。ゆいレールの駅から徒歩4分で、那覇空港からも気軽にアクセスできます。屋上テラスからは那覇の街並みを一望できます。',
    address: '沖縄県那覇市牧志 9-9（架空）',
    access: 'ゆいレール「牧志」駅から徒歩4分／那覇空港からゆいレールで15分',
    stars: 3,
    hero: 'naha-hero', gallery: ['naha-hero', 'naha-extra', 'biz-twin', 'biz-double'],
    amenities: ['wifi', 'breakfast', 'laundry', 'frontdesk', 'nosmoke'],
    highlights: ['国際通りまで徒歩1分', '屋上テラス', '朝食に沖縄料理'],
    rooms: bizRooms(),
  },
  'TP-ISHIGAKI': {
    kind: 'resort', areaSlug: 'ishigaki', area: '沖縄・石垣島',
    catch: '川平湾の青に、いちばん近いリゾート',
    description: '石垣島の北西、静かな入り江に面したリゾート。プールヴィラではプライベートプールから海と星空を独り占めできます。シュノーケルやカヤックのツアーも館内で手配できます。',
    address: '沖縄県石垣市川平 9-9（架空）',
    access: '新石垣空港から車で40分（送迎あり・要予約）',
    stars: 5,
    hero: 'ishigaki-hero', gallery: ['ishigaki-hero', 'ishigaki-extra', 'resort-ocean', 'resort-villa', 'resort-breakfast'],
    amenities: ['wifi', 'breakfast', 'pool', 'beach', 'restaurant', 'shuttle', 'spa', 'parking'],
    highlights: ['プライベートプール付きヴィラ', '星空観察ツアー', '空港送迎あり'],
    rooms: resortRooms('resort-ocean', 'オーシャンビュー', 'プールヴィラ'),
  },
  'TP-MIYAKO': {
    kind: 'resort', areaSlug: 'miyako', area: '沖縄・宮古島',
    catch: '宮古ブルーを、一日中眺めて過ごす',
    description: '東洋一とも言われる白い砂浜に面したリゾート。夕日のインフィニティプールと、島の食材を使ったダイニングが自慢です。伊良部大橋へのドライブもおすすめです。',
    address: '沖縄県宮古島市平良 9-9（架空）',
    access: '宮古空港から車で20分',
    stars: 5,
    hero: 'miyako-hero', gallery: ['miyako-hero', 'miyako-extra', 'resort-ocean', 'resort-family', 'resort-breakfast'],
    amenities: ['wifi', 'breakfast', 'pool', 'beach', 'restaurant', 'spa', 'parking', 'nosmoke'],
    highlights: ['白い砂浜に面する', '夕日のインフィニティプール', '島食材のダイニング'],
    rooms: resortRooms('resort-ocean', 'オーシャンビュー', 'プールヴィラ'),
  },
};

// 評価の言葉（10点満点）
export function ratingLabel(score: number): string {
  if (score >= 9) return 'すばらしい';
  if (score >= 8.5) return 'とても良い';
  if (score >= 8) return '良い';
  if (score >= 7) return '満足';
  if (score >= 6) return 'ふつう';
  return '残念';
}
