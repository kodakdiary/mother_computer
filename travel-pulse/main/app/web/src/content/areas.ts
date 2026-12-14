// エリアの階層（地方 › 都道府県 › エリア）。画面の見せ方だけで、DB には入れない（ホテルは content/hotels.ts の area で紐づく）
export type AreaKind = 'region' | 'pref' | 'area';
export interface Area {
  slug: string;
  name: string;
  kind: AreaKind;
  parent?: string;
  lead?: string; // エリアのページの紹介文（都道府県・エリア）
}

export const AREAS: Area[] = [
  { slug: 'hokkaido', name: '北海道', kind: 'region' },
  { slug: 'hokkaido-pref', name: '北海道', kind: 'pref', parent: 'hokkaido', lead: '雪と食の大地。都市の夜も、パウダースノーのリゾートも。' },
  { slug: 'sapporo', name: '札幌・すすきの', kind: 'area', parent: 'hokkaido-pref', lead: '北の繁華街すすきのを歩いて楽しめる、観光にも出張にも便利なエリア。' },
  { slug: 'niseko', name: 'ニセコ', kind: 'area', parent: 'hokkaido-pref', lead: '世界が認める雪質。冬はスキー、夏は高原のアクティビティ。' },

  { slug: 'tohoku', name: '東北', kind: 'region' },
  { slug: 'miyagi', name: '宮城', kind: 'pref', parent: 'tohoku', lead: '杜の都・仙台を起点に、松島や温泉地へ。' },
  { slug: 'sendai', name: '仙台駅周辺', kind: 'area', parent: 'miyagi', lead: '新幹線の駅から徒歩圏。東北を巡る旅の拠点に。' },

  { slug: 'kanto', name: '関東', kind: 'region' },
  { slug: 'tokyo', name: '東京', kind: 'pref', parent: 'kanto', lead: 'ベイエリアの夜景から下町の情緒まで。目的に合わせて街を選べます。' },
  { slug: 'odaiba', name: '湾岸・お台場', kind: 'area', parent: 'tokyo', lead: '東京湾の夜景とウォーターフロント。羽田空港へのアクセスも良好。' },
  { slug: 'ginza', name: '銀座・東京駅', kind: 'area', parent: 'tokyo', lead: '洗練された街並みと名店が集まる、東京の中心。' },
  { slug: 'shinjuku', name: '新宿', kind: 'area', parent: 'tokyo', lead: '眠らない街。交通の要所で、どこへ行くにも便利。' },
  { slug: 'asakusa', name: '浅草・上野', kind: 'area', parent: 'tokyo', lead: '下町の風情と寺社めぐり。東京の昔ながらの顔に出会える。' },
  { slug: 'kanagawa', name: '神奈川', kind: 'pref', parent: 'kanto', lead: '港町・横浜と、名湯・箱根。都心から気軽に行ける週末旅。' },
  { slug: 'yokohama', name: '横浜・みなとみらい', kind: 'area', parent: 'kanagawa', lead: '港の夜景と異国情緒。中華街や赤レンガ倉庫も徒歩圏。' },
  { slug: 'hakone', name: '箱根', kind: 'area', parent: 'kanagawa', lead: '湖と山と温泉。富士山を望む、関東を代表する温泉地。' },

  { slug: 'chubu', name: '中部', kind: 'region' },
  { slug: 'nagano', name: '長野', kind: 'pref', parent: 'chubu', lead: '高原の避暑地と信州の自然。' },
  { slug: 'karuizawa', name: '軽井沢', kind: 'area', parent: 'nagano', lead: '森に包まれる高原リゾート。新幹線で東京から約1時間。' },
  { slug: 'ishikawa', name: '石川', kind: 'pref', parent: 'chubu', lead: '加賀百万石の文化と、日本海の幸。' },
  { slug: 'kanazawa', name: '金沢', kind: 'area', parent: 'ishikawa', lead: '茶屋街と名園。工芸と美食の城下町。' },
  { slug: 'aichi', name: '愛知', kind: 'pref', parent: 'chubu', lead: 'ものづくりの中心地。名古屋めしも楽しみのひとつ。' },
  { slug: 'nagoya', name: '名古屋駅周辺', kind: 'area', parent: 'aichi', lead: '新幹線・在来線・地下鉄が集まる、出張に便利なエリア。' },

  { slug: 'kansai', name: '関西', kind: 'region' },
  { slug: 'kyoto', name: '京都', kind: 'pref', parent: 'kansai', lead: '千年の都。季節ごとに表情を変える寺社と町並み。' },
  { slug: 'shijo', name: '四条・河原町', kind: 'area', parent: 'kyoto', lead: '祇園・錦市場まで歩ける、京都観光のど真ん中。' },
  { slug: 'arashiyama', name: '嵐山', kind: 'area', parent: 'kyoto', lead: '竹林の小径と渡月橋。喧騒を離れた洛西の景勝地。' },
  { slug: 'osaka', name: '大阪', kind: 'pref', parent: 'kansai', lead: '食い倒れの街。キタもミナミも、夜まで賑やか。' },
  { slug: 'umeda', name: '梅田', kind: 'area', parent: 'osaka', lead: '大阪の玄関口。高層ビルと地下街が広がるキタの中心。' },
  { slug: 'namba', name: 'なんば・心斎橋', kind: 'area', parent: 'osaka', lead: '道頓堀と食べ歩き。関西空港へも乗り換えなし。' },
  { slug: 'hyogo', name: '兵庫', kind: 'pref', parent: 'kansai', lead: '港町・神戸と、山と海の近い暮らし。' },
  { slug: 'kobe', name: '神戸・ハーバーランド', kind: 'area', parent: 'hyogo', lead: '海辺の夜景と異人館。洋菓子と神戸牛の街。' },

  { slug: 'chugoku', name: '中国', kind: 'region' },
  { slug: 'hiroshima-pref', name: '広島', kind: 'pref', parent: 'chugoku', lead: '平和記念公園と宮島。瀬戸内の穏やかな海。' },
  { slug: 'hiroshima', name: '広島市内', kind: 'area', parent: 'hiroshima-pref', lead: '路面電車で巡る街。宮島へのフェリーも便利。' },

  { slug: 'kyushu', name: '九州', kind: 'region' },
  { slug: 'fukuoka', name: '福岡', kind: 'pref', parent: 'kyushu', lead: '空港から都心まで近い、食の街。屋台の夜も名物。' },
  { slug: 'hakata', name: '博多・天神', kind: 'area', parent: 'fukuoka', lead: '博多駅と天神の繁華街。観光にもビジネスにも。' },
  { slug: 'oita', name: '大分', kind: 'pref', parent: 'kyushu', lead: '源泉数日本一の温泉県。' },
  { slug: 'yufuin', name: '湯布院', kind: 'area', parent: 'oita', lead: '朝霧の金鱗湖と由布岳。静かな山あいの温泉郷。' },

  { slug: 'okinawa-region', name: '沖縄', kind: 'region' },
  { slug: 'okinawa', name: '沖縄', kind: 'pref', parent: 'okinawa-region', lead: '透き通る海と、ゆったり流れる島時間。' },
  { slug: 'naha', name: '那覇・国際通り', kind: 'area', parent: 'okinawa', lead: '空港から近い県都。食べ歩きとお土産選びに。' },
  { slug: 'onna', name: '恩納村', kind: 'area', parent: 'okinawa', lead: '西海岸のリゾートエリア。白い砂浜と夕日。' },
  { slug: 'ishigaki', name: '石垣島', kind: 'area', parent: 'okinawa', lead: '八重山の玄関口。川平湾の青と星空。' },
  { slug: 'miyako', name: '宮古島', kind: 'area', parent: 'okinawa', lead: '宮古ブルーと呼ばれる海。長い橋で離島へドライブ。' },
];

const BY_SLUG = new Map(AREAS.map((a) => [a.slug, a]));
export const areaOf = (slug: string): Area | undefined => BY_SLUG.get(slug);
export const childrenOf = (slug: string): Area[] => AREAS.filter((a) => a.parent === slug);
export const regions = (): Area[] => AREAS.filter((a) => a.kind === 'region');

// 地方から自分までの並び（パンくず用）
export function areaTrail(slug: string): Area[] {
  const out: Area[] = [];
  for (let a = BY_SLUG.get(slug); a; a = a.parent ? BY_SLUG.get(a.parent) : undefined) out.unshift(a);
  return out;
}

// 地方と同じ名前の都道府県（北海道・沖縄）は、見せるときは1段にまとめる（「北海道 › 北海道」にしない）
const sameAsParent = (a: Area) => !!a.parent && BY_SLUG.get(a.parent)?.name === a.name;
// パンくず用：同名の段を除いた並び
export function displayTrail(slug: string): Area[] {
  return areaTrail(slug).filter((a) => !sameAsParent(a));
}
// 1つ下の階層（同名の都道府県1つだけなら、その下のエリアを出す）
export function displayChildren(slug: string): Area[] {
  const kids = childrenOf(slug);
  return kids.length === 1 && sameAsParent(kids[0]!) ? childrenOf(kids[0]!.slug) : kids;
}
export const isSameAsParent = sameAsParent;

// slug が ancestor の内側か（自分自身を含む）
export function isWithin(slug: string, ancestor: string): boolean {
  return areaTrail(slug).some((a) => a.slug === ancestor);
}

// 表示名（「東京・湾岸・お台場」のように都道府県とエリア）。北海道・沖縄のように地方と同名の都道府県は1回だけ
export function areaLabel(slug: string): string {
  const t = areaTrail(slug).filter((a) => a.kind !== 'region');
  return t.map((a) => a.name).join('・');
}

// 検索の「行き先」の古い値（都道府県名 '東京' 等）を slug に読み替える。以前の URL を壊さない
export function normalizeArea(v: string): string {
  if (!v || BY_SLUG.has(v)) return v;
  return AREAS.find((a) => a.kind === 'pref' && a.name === v)?.slug ?? '';
}
