// 初期データ。無いホテル・セール・口コミの見本（宿泊済みの予約つき）だけを足す（何度実行しても二重にならない。既存のホテル・在庫・予約には触らない）
import { readFileSync } from 'node:fs';
import { createPool, type Client } from './db.ts';

// ホテルの種類ごとの部屋タイプ（料金は1室1泊・平日／金土）
type Kind = 'city' | 'biz' | 'ryokan' | 'resort';
interface RoomSeed { code: string; name: string; capacity: number; base: number; weekend: number; rooms: number }
const CITY: RoomSeed[] = [
  { code: 'STD', name: 'スタンダードダブル', capacity: 2, base: 12000, weekend: 16000, rooms: 40 },
  { code: 'TWN', name: 'デラックスツイン', capacity: 2, base: 15000, weekend: 20000, rooms: 30 },
  { code: 'FAM', name: 'ファミリールーム', capacity: 4, base: 24000, weekend: 32000, rooms: 15 },
  { code: 'STE', name: 'スイート', capacity: 2, base: 50000, weekend: 65000, rooms: 5 },
];
const BIZ: RoomSeed[] = [
  { code: 'SGL', name: 'シングル', capacity: 1, base: 7000, weekend: 9000, rooms: 60 },
  { code: 'DBL', name: 'ダブル', capacity: 2, base: 9500, weekend: 12500, rooms: 40 },
  { code: 'TWN', name: 'ツイン', capacity: 2, base: 11000, weekend: 14500, rooms: 30 },
];
const RYOKAN: RoomSeed[] = [
  { code: 'WA', name: '和室', capacity: 4, base: 28000, weekend: 36000, rooms: 12 },
  { code: 'WAYO', name: '和洋室', capacity: 4, base: 36000, weekend: 46000, rooms: 8 },
  { code: 'ROT', name: '露天風呂付き客室', capacity: 2, base: 58000, weekend: 72000, rooms: 4 },
];
const resort = (view: string, villa: string): RoomSeed[] => [
  { code: 'GDN', name: 'ガーデンビュー', capacity: 2, base: 22000, weekend: 30000, rooms: 30 },
  { code: 'VIEW', name: view, capacity: 2, base: 28000, weekend: 36000, rooms: 24 },
  { code: 'FAM', name: 'ファミリースイート', capacity: 4, base: 38000, weekend: 48000, rooms: 12 },
  { code: 'VIL', name: villa, capacity: 4, base: 85000, weekend: 105000, rooms: 4 },
];
const ROOMS_OF: Record<Kind, RoomSeed[]> = { city: CITY, biz: BIZ, ryokan: RYOKAN, resort: resort('オーシャンビュー', 'プールヴィラ') };

interface HotelSeed { code: string; name: string; city: string; kind: Kind; factor: number; operator: string; rooms?: RoomSeed[] }
// 先頭3軒は最初からあるホテル（テスト・負荷試験・セールが使う。部屋と料金を変えない）。
// 予約プラットフォーム MothCom Travel.com に掲載する、独立した宿泊事業者のホテル（12/4 に自社チェーンの設定から変更）。
// 名前・会社はすべて架空（12/4 に各社名・ブランド名を完全一致で Web 検索し、該当なし。商標の登録は見ていない）。コード（TP-…）は内部の ID なので変えない
export const HOTELS: HotelSeed[] = [
  { code: 'TP-TOKYO', name: 'ザ・ヴェルトリア東京ベイ', city: '東京', kind: 'city', factor: 1.0, operator: 'VELTORIA' },
  { code: 'TP-KYOTO', name: 'ザ・ヴェルトリア京都四条', city: '京都', kind: 'city', factor: 1.1, operator: 'VELTORIA' },
  { code: 'TP-OKINAWA', name: 'アオカジリゾート沖縄', city: '沖縄', kind: 'city', factor: 1.2, operator: 'AOKAJI' },
  { code: 'TP-SAPPORO', name: 'ハルナギイン札幌すすきの', city: '北海道', kind: 'biz', factor: 1.0, operator: 'HARUNAGI' },
  { code: 'TP-NISEKO', name: 'ソトネ ニセコ', city: '北海道', kind: 'resort', factor: 1.2, operator: 'SOTONE', rooms: resort('マウンテンビュー', 'ログヴィラ') },
  { code: 'TP-SENDAI', name: 'ハルナギイン仙台駅前', city: '宮城', kind: 'biz', factor: 0.9, operator: 'HARUNAGI' },
  { code: 'TP-GINZA', name: 'ザ・ヴェルトリア銀座', city: '東京', kind: 'city', factor: 1.5, operator: 'VELTORIA' },
  { code: 'TP-SHINJUKU', name: 'ポッケステイ新宿', city: '東京', kind: 'biz', factor: 1.25, operator: 'POCKESTAY' },
  { code: 'TP-ASAKUSA', name: 'HODOKE 浅草', city: '東京', kind: 'ryokan', factor: 0.8, operator: 'HODOKE' },
  { code: 'TP-YOKOHAMA', name: 'ザ・ヴェルトリア横浜ベイ', city: '神奈川', kind: 'city', factor: 1.05, operator: 'VELTORIA' },
  { code: 'TP-HAKONE', name: '湯宿 静瀬 箱根', city: '神奈川', kind: 'ryokan', factor: 1.2, operator: 'SHIZUSE' },
  { code: 'TP-KARUIZAWA', name: 'ソトネ 軽井沢', city: '長野', kind: 'resort', factor: 1.0, operator: 'SOTONE', rooms: resort('フォレストビュー', 'コテージ') },
  { code: 'TP-KANAZAWA', name: '湯宿 静瀬 金沢', city: '石川', kind: 'ryokan', factor: 1.0, operator: 'SHIZUSE' },
  { code: 'TP-NAGOYA', name: 'ハルナギイン名古屋駅前', city: '愛知', kind: 'biz', factor: 1.0, operator: 'HARUNAGI' },
  { code: 'TP-ARASHIYAMA', name: '嵐山 葛乃屋', city: '京都', kind: 'ryokan', factor: 1.3, operator: 'KUZUNOYA' },
  { code: 'TP-UMEDA', name: 'ホテル リンデクロス大阪梅田', city: '大阪', kind: 'city', factor: 1.15, operator: 'LINDECROSS' },
  { code: 'TP-NAMBA', name: 'ポッケステイなんば', city: '大阪', kind: 'biz', factor: 1.05, operator: 'POCKESTAY' },
  { code: 'TP-KOBE', name: 'ホテル ミオラ神戸ハーバー', city: '兵庫', kind: 'city', factor: 1.0, operator: 'MIORA' },
  { code: 'TP-HIROSHIMA', name: 'ハルナギイン広島', city: '広島', kind: 'biz', factor: 0.9, operator: 'HARUNAGI' },
  { code: 'TP-HAKATA', name: 'ホテル リンデクロス博多', city: '福岡', kind: 'city', factor: 0.95, operator: 'LINDECROSS' },
  { code: 'TP-YUFUIN', name: '湯宿 静瀬 湯布院', city: '大分', kind: 'ryokan', factor: 1.1, operator: 'SHIZUSE' },
  { code: 'TP-NAHA', name: 'ポッケステイ那覇国際通り', city: '沖縄', kind: 'biz', factor: 0.95, operator: 'POCKESTAY' },
  { code: 'TP-ISHIGAKI', name: 'アオカジリゾート石垣', city: '沖縄', kind: 'resort', factor: 1.1, operator: 'AOKAJI' },
  { code: 'TP-MIYAKO', name: 'アオカジリゾート宮古島', city: '沖縄', kind: 'resort', factor: 1.15, operator: 'AOKAJI' },
];
// 宿泊事業者（運営会社）。数はコードに書かない（表に足せば増える）。手数料率は運営会社の取り分（案。採否は小鷹さんと）
export const OPERATORS = [
  { code: 'HARUNAGI', name: '株式会社ハルナギホテルズ', brand: 'ハルナギイン', segment: '大手ビジネスホテルチェーン', commission: 0.10, profile: '主要都市の駅前に展開。大浴場と朝食つきの安定した品質。出張客が中心で平日に強い' },
  { code: 'VELTORIA', name: 'ヴェルトリア・ホテルズ株式会社', brand: 'ザ・ヴェルトリア', segment: '高級ホテルチェーン', commission: 0.15, profile: '都心とベイエリアの高級ホテル。スイートとクラブラウンジが看板' },
  { code: 'POCKESTAY', name: '株式会社ポッケステイ', brand: 'ポッケステイ', segment: '低価格帯ホテルチェーン', commission: 0.08, profile: '自動チェックインと小さめの部屋で価格を抑える。直前の値下げが多い' },
  { code: 'SHIZUSE', name: '株式会社静瀬', brand: '湯宿 静瀬', segment: '温泉旅館グループ', commission: 0.12, profile: '名湯の地の旅館。部屋食と貸切風呂。週末と連休に集中' },
  { code: 'AOKAJI', name: 'アオカジリゾーツ株式会社', brand: 'アオカジリゾート', segment: '観光・リゾートホテル', commission: 0.14, profile: '沖縄の本島と離島。オーシャンビューとヴィラ。季節の波が大きい' },
  { code: 'LINDECROSS', name: '株式会社リンデクロス', brand: 'ホテル リンデクロス', segment: '都市型シティホテル', commission: 0.12, profile: '大阪・福岡の繁華街。ビジネスにも観光にも使える中〜上価格帯' },
  { code: 'SOTONE', name: '株式会社ソトネ', brand: 'ソトネ', segment: '自然・体験型宿泊施設', commission: 0.13, profile: '森や雪山のヴィラでアクティビティ。冬と夏に偏り、連泊が多い' },
  { code: 'MIORA', name: '株式会社ミオラ神戸', brand: 'ホテル ミオラ', segment: '独立系高級ホテル', commission: 0.18, profile: '神戸港に面した全室ハーバービュー。1軒だけで交渉力が弱く手数料が高い' },
  { code: 'KUZUNOYA', name: '株式会社葛乃屋', brand: '嵐山 葛乃屋', segment: '地方の老舗旅館', commission: 0.16, profile: '明治創業。京懐石と庭園。少ない部屋を高単価で' },
  { code: 'HODOKE', name: '株式会社ホドケ', brand: 'HODOKE', segment: '若者向けデザインホテル', commission: 0.11, profile: '「ほどける」がコンセプト。畳とこもれる空間を現代風に。SNS の口コミで広がる' },
];

/** 施設の部屋タイプ（料金は施設の係数をかける前） */
export const roomsOf = (h: HotelSeed): RoomSeed[] => h.rooms ?? ROOMS_OF[h.kind];
/** 1室1泊の料金（金曜・土曜の夜は週末料金）。在庫の表の料金と同じ計算 */
export function priceOf(h: HotelSeed, rt: RoomSeed, date: string): number {
  const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
  return Math.round(((dow === 5 || dow === 6 ? rt.weekend : rt.base) * h.factor) / 100) * 100;
}

const FROM = '2026-11-01';
const TO = '2027-04-01';

// 冬のタイムセール。開始・終了は日本時間（終了の時刻は含まない＝12/17 23:59 まで）
export const TIME_SALE = { code: 'WINTER-2026', title: '冬の旅 タイムセール', startsAt: '2026-12-16 21:00', endsAt: '2026-12-18 00:00' };

// タイムセールの対象（部屋・宿泊日・価格・室数）。コードが同じものは入れ直さない
export const CAMPAIGNS = [
  { code: 'DEMO-FLASH', title: '【数量限定】東京ベイ スイート 半額', hotel: 'TP-TOKYO', room: 'STE', stay: '2026-12-24', price: 25000, quota: 100 },
  { code: 'DEMO-HAKONE', title: '【数量限定】箱根 露天風呂付き客室 30%OFF', hotel: 'TP-HAKONE', room: 'ROT', stay: '2026-12-19', price: 60500, quota: 100 },
  { code: 'DEMO-ISHIGAKI', title: '【数量限定】石垣 オーシャンビュー 冬の早割', hotel: 'TP-ISHIGAKI', room: 'VIEW', stay: '2027-01-16', price: 27700, quota: 100 },
];

// 見本データを入れる本体。呼び出し側のトランザクションの中で動かす（ops/reset の「消して入れ直す」を1つに確定するため）。
// 足したら true（何もしなければ false）
// strict=false（起動時）：口コミの見本が入らなくても（件数が合わない・ファイルが読めない）エラーを記録して起動を続ける
// （見本の口コミだけ取り消し、ホテル・在庫などはそのまま）。テスト・初期化（reset）は strict のまま＝止める
export async function seedWithClient(client: Client, opts: { strict?: boolean } = {}): Promise<boolean> {
  let added = 0;
  for (const o of OPERATORS) {
    const r = await client.query(
      `INSERT INTO operators (code, name, brand, segment, commission_rate, profile) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (code) DO NOTHING`,
      [o.code, o.name, o.brand, o.segment, o.commission, o.profile],
    );
    added += r.rowCount ?? 0;
  }
  const have = new Set((await client.query<{ code: string }>('SELECT code FROM hotels')).rows.map((r) => r.code));
  for (const h of HOTELS) {
    if (have.has(h.code)) continue;
    added++;
    const hid = (await client.query<{ id: number }>(
      'INSERT INTO hotels (code, name, city, operator_id) VALUES ($1,$2,$3,(SELECT id FROM operators WHERE code = $4)) RETURNING id',
      [h.code, h.name, h.city, h.operator],
    )).rows[0]!.id;
    for (const rt of roomsOf(h)) {
      const base = Math.round((rt.base * h.factor) / 100) * 100;
      const weekend = Math.round((rt.weekend * h.factor) / 100) * 100;
      const rid = (
        await client.query<{ id: number }>(
          `INSERT INTO room_types (hotel_id, code, name, capacity, base_price, weekend_price, default_rooms)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          [hid, rt.code, rt.name, rt.capacity, base, weekend, rt.rooms],
        )
      ).rows[0]!.id;
      // 金曜・土曜の夜は週末料金
      await client.query(
        `INSERT INTO inventory (room_type_id, stay_date, total, price)
         SELECT $1, d::date, $2::int, CASE WHEN EXTRACT(ISODOW FROM d) IN (5, 6) THEN $4::int ELSE $3::int END
           FROM generate_series($5::date, $6::date - 1, interval '1 day') AS d`,
        [rid, rt.rooms, base, weekend, FROM, TO],
      );
    }
  }
  // すでにあるホテル（前の版で入れたもの）に持ち主が無ければ付ける。名前は変えない
  for (const h of HOTELS) {
    const r = await client.query('UPDATE hotels SET operator_id = (SELECT id FROM operators WHERE code = $2) WHERE code = $1 AND operator_id IS NULL', [h.code, h.operator]);
    added += r.rowCount ?? 0;
  }
  const sale = await client.query(
    `INSERT INTO time_sales (code, title, starts_at, ends_at) VALUES ($1, $2, $3, $4) ON CONFLICT (code) DO NOTHING`,
    [TIME_SALE.code, TIME_SALE.title, TIME_SALE.startsAt, TIME_SALE.endsAt],
  );
  added += sale.rowCount ?? 0;
  const today = (await client.query<{ d: string }>(`SELECT ((now() AT TIME ZONE 'Asia/Tokyo')::date)::text AS d`)).rows[0]!.d;
  for (const c of CAMPAIGNS) {
    // 宿泊日を過ぎたセールは入れない。受付はセールの期間（宿泊日の0時を越えない）
    if (c.stay <= today) continue;
    const r = await client.query(
      `INSERT INTO campaigns (code, title, room_type_id, stay_date, price, quota, starts_at, ends_at, sale_id)
       SELECT $1, $2, rt.id, $5::date, $6, $7, s.starts_at AT TIME ZONE 'Asia/Tokyo',
              LEAST(s.ends_at, ($5::date)::timestamp) AT TIME ZONE 'Asia/Tokyo', s.id
         FROM room_types rt JOIN hotels h ON h.id = rt.hotel_id, time_sales s
        WHERE h.code = $3 AND rt.code = $4 AND s.code = $8
       ON CONFLICT (code) DO NOTHING`,
      [c.code, c.title, c.hotel, c.room, c.stay, c.price, c.quota, TIME_SALE.code],
    );
    // 0行のとき：同じコードが既にあるなら正常。無いならホテル・部屋のコードの打ち間違い → 黙って飛ばさず止める
    if (!r.rowCount && !(await client.query('SELECT 1 FROM campaigns WHERE code = $1', [c.code])).rowCount) {
      throw new Error(`見本のセール ${c.code} の部屋（${c.hotel} / ${c.room}）が見つかりません`);
    }
    added += r.rowCount ?? 0;
  }
  // 前の版で入れた見本のセール（催しに入っていないもの）は、冬のタイムセールに入れて期間をそろえる。売れた数は変えない
  const linked = await client.query(
    `UPDATE campaigns c SET sale_id = s.id, starts_at = s.starts_at AT TIME ZONE 'Asia/Tokyo',
            ends_at = LEAST(s.ends_at, c.stay_date::timestamp) AT TIME ZONE 'Asia/Tokyo'
       FROM time_sales s
      WHERE s.code = $1 AND c.sale_id IS NULL AND c.code = ANY($2::text[]) AND c.stay_date::timestamp > s.starts_at`,
    [TIME_SALE.code, CAMPAIGNS.map((c) => c.code)],
  );
  added += linked.rowCount ?? 0;
  if (opts.strict === false) {
    await client.query('SAVEPOINT seed_reviews');
    try {
      added += await seedReviews(client);
      await client.query('RELEASE SAVEPOINT seed_reviews');
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT seed_reviews');
      console.error(JSON.stringify({ level: 'error', msg: '口コミの見本を入れられなかった（起動は続ける）', err: err instanceof Error ? err.message : String(err) }));
    }
  } else {
    added += await seedReviews(client);
  }
  return added > 0;
}

// 口コミの見本（data/reviews.json）。1件ごとに宿泊済みの予約を1件付ける（口コミは予約に1件ずつ）。
// 宿泊は在庫の表の期間（FROM）より前なので、在庫・決済・売上の集計には触れない。
// 1回の INSERT でまとめて入れる（小さな CPU でも起動・初期化を遅くしない）。全部入っていれば何もしない
interface ReviewData { columns: string[]; rows: unknown[][] }
let reviewData: ReviewData | null = null;
export function reviewSeed(): ReviewData {
  reviewData ??= JSON.parse(readFileSync(new URL('./data/reviews.json', import.meta.url), 'utf8')) as ReviewData;
  return reviewData;
}

async function seedReviews(client: Client): Promise<number> {
  const { columns, rows } = reviewSeed();
  if (!rows.length) return 0;
  const col = (name: string) => {
    const i = columns.indexOf(name);
    if (i < 0) throw new Error(`口コミの見本に列 ${name} が無い`);
    return i;
  };
  const codes = rows.map((r) => r[col('code')] as string);
  const have = await client.query<{ n: number }>(
    `SELECT (SELECT COUNT(*) FROM reservations r JOIN reviews rv ON rv.reservation_id = r.id WHERE r.code = ANY($1::text[]))::int AS n`, [codes]);
  if (have.rows[0]!.n === rows.length) return 0;
  const json = JSON.stringify(rows);
  const v = (name: string) => `x->>${col(name)}`;
  const res = await client.query(
    `INSERT INTO reservations (code, hotel_id, room_type_id, check_in, check_out, nights, guests, guest_name, email, phone, total_amount, status, created_at)
     SELECT ${v('code')}, h.id, rt.id, (${v('checkIn')})::date, (${v('checkIn')})::date + (${v('nights')})::int, (${v('nights')})::int, (${v('guests')})::int,
            ${v('guestName')}, ${v('email')}, ${v('phone')}, (${v('amount')})::int, 'checked_in', (${v('reservedAt')})::timestamptz
       FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS t(x, n)
       JOIN hotels h ON h.code = ${v('hotel')} JOIN room_types rt ON rt.hotel_id = h.id AND rt.code = ${v('room')}
      ORDER BY n
     ON CONFLICT (code) DO NOTHING`,
    [json],
  );
  const rev = await client.query(
    `INSERT INTO reviews (hotel_id, reservation_id, score, cleanliness, location, staff, facilities, comfort, value,
                          traveler_type, title, good, bad, display_name, created_at)
     SELECT r.hotel_id, r.id, (${v('score')})::int, (${v('cleanliness')})::int, (${v('location')})::int, (${v('staff')})::int,
            (${v('facilities')})::int, (${v('comfort')})::int, (${v('value')})::int, ${v('travelerType')}, ${v('title')}, ${v('good')}, ${v('bad')},
            ${v('displayName')}, (${v('reviewedAt')})::timestamptz
       FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS t(x, n) JOIN reservations r ON r.code = ${v('code')}
      ORDER BY n
     ON CONFLICT (reservation_id) DO NOTHING`,
    [json],
  );
  // 施設・部屋のコードが合わない行があれば黙って飛ばさず止める
  const got = await client.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM reservations r JOIN reviews rv ON rv.reservation_id = r.id WHERE r.code = ANY($1::text[])`, [codes]);
  if (got.rows[0]!.n !== rows.length) throw new Error(`口コミの見本が ${rows.length} 件のうち ${got.rows[0]!.n} 件しか入らない（施設・部屋のコードを確かめる）`);
  return (res.rowCount ?? 0) + (rev.rowCount ?? 0);
}

export async function seed(databaseUrl: string, opts: { strict?: boolean } = {}): Promise<boolean> {
  const pool = createPool(databaseUrl);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // API が複数台同時に起動しても1台だけが入れる（他は終わるのを待ってから「入っている」と判断）
    await client.query('SELECT pg_advisory_xact_lock(727201)');
    const added = await seedWithClient(client, opts);
    await client.query('COMMIT');
    return added;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

if (process.argv[1]?.endsWith('seed.ts')) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL が未設定です');
    process.exit(1);
  }
  seed(url)
    .then((done) => console.log(JSON.stringify({ msg: done ? 'seeded' : 'already seeded' })))
    .catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
}
