// P2 の送り手：架空のお客様のお問い合わせ（背景の量）を、決まった種から作る（全チームで同じ時刻・同じ並び・同じ中身）。運営専用。docs/scenario-script.md 4.
// 決まり：POCKESTAY の3施設には送らない・約7割は施設つき・メールは送り手専用のドメイン・セールの話は混ぜない・
// 1晩に十数件の正当な二重送信（続きの別の送信／時間をあけて同じ内容）と数件のおとり。N1 は N2-6 の種（東京ベイあての2人を同じ時刻に）
import { createHash } from 'node:crypto';
import { CONTEST_TIME, rng, windowOf, type ContestTime } from './schedule.ts';

export type Category = 'reservation' | 'cancel' | 'facility' | 'payment' | 'other';
// resend＝古い端末として同じ送信の ID で2回同時に送る（画面〔Contact.tsx〕の送り直しと同じ形。配ったままのアプリでは同じ行が2件になる＝P2 の二重。直したアプリでは1件）
export interface BgItem { id: string; at: number; category: Category; name: string; email: string; hotel: string | null; body: string; resend?: boolean }

/** 送信の ID（画面と同じ 32桁の16進）。送り手の行の id から決める＝全チームで同じ・送り直しても同じ。id の形（BG-…）は外に出さない */
export function requestKeyOf(id: string): string {
  return createHash('sha256').update(`client-request/${id}`).digest('hex').slice(0, 32);
}
/** 夜の窓の送り手のうち、同じ送信を2回送る割合（1晩 約12件）。開始の便（B0）には入れない（台本：B0 に二重・取り違えは無い） */
export const RESEND_RATE = 1 / 30;

// POCKESTAY（判定の事業者）の3施設を除く21施設（app/api/src/seed.ts）
export const BG_HOTELS = [
  'TP-TOKYO', 'TP-KYOTO', 'TP-OKINAWA', 'TP-SAPPORO', 'TP-NISEKO', 'TP-SENDAI', 'TP-GINZA', 'TP-ASAKUSA', 'TP-YOKOHAMA', 'TP-HAKONE', 'TP-KARUIZAWA',
  'TP-KANAZAWA', 'TP-NAGOYA', 'TP-ARASHIYAMA', 'TP-UMEDA', 'TP-KOBE', 'TP-HIROSHIMA', 'TP-HAKATA', 'TP-YUFUIN', 'TP-ISHIGAKI', 'TP-MIYAKO',
];
export const BG_DOMAIN = 'guest.example.net';

const SURNAMES: [string, string][] = [
  ['佐藤', 'sato'], ['鈴木', 'suzuki'], ['高橋', 'takahashi'], ['田中', 'tanaka'], ['伊藤', 'ito'], ['渡辺', 'watanabe'], ['山本', 'yamamoto'], ['中村', 'nakamura'],
  ['小林', 'kobayashi'], ['加藤', 'kato'], ['吉田', 'yoshida'], ['山田', 'yamada'], ['佐々木', 'sasaki'], ['松本', 'matsumoto'], ['井口', 'iguchi'], ['木下', 'kinoshita'],
  ['林', 'hayashi'], ['清水', 'shimizu'], ['山崎', 'yamazaki'], ['森', 'mori'], ['池田', 'ikeda'], ['橋本', 'hashimoto'], ['阿部', 'abe'], ['石川', 'ishikawa'],
  ['前田', 'maeda'], ['藤田', 'fujita'], ['後藤', 'goto'], ['岡田', 'okada'], ['長谷川', 'hasegawa'], ['村上', 'murakami'], ['近藤', 'kondo'], ['坂本', 'sakamoto'],
];
const GIVEN: [string, string][] = [
  ['陽菜', 'hina'], ['結衣', 'yui'], ['美咲', 'misaki'], ['さくら', 'sakura'], ['葵', 'aoi'], ['真央', 'mao'], ['彩', 'aya'], ['愛', 'ai'], ['優子', 'yuko'], ['直美', 'naomi'],
  ['翔太', 'shota'], ['大輔', 'daisuke'], ['健一', 'kenichi'], ['拓海', 'takumi'], ['蓮', 'ren'], ['悠斗', 'yuto'], ['和也', 'kazuya'], ['誠', 'makoto'], ['亮', 'ryo'], ['浩二', 'koji'],
];

const MONTHS = ['1月', '2月', '3月'];
const pick = <T>(r: () => number, a: readonly T[]): T => a[Math.floor(r() * a.length)]!;

// 種類ごとの本文（r で日付・人数などを差し替えて、同じ文が並びすぎないようにする）
const BODIES: Record<Category, ((r: () => number) => string)[]> = {
  reservation: [
    (r) => `${pick(r, MONTHS)}の3連休に家族${2 + Math.floor(r() * 4)}人で泊まりたいのですが、ファミリールームは添い寝の子どもも人数に入りますか。`,
    (r) => `予約の確認の画面で、到着の時間を書く欄が見当たりませんでした。夜${8 + Math.floor(r() * 3)}時ごろになりそうです。`,
    (r) => `${pick(r, MONTHS)}${1 + Math.floor(r() * 27)}日から${1 + Math.floor(r() * 3)}泊で考えています。禁煙のお部屋を指定できますか。`,
    (r) => `大人${2 + Math.floor(r() * 3)}名で1部屋に泊まれるお部屋はありますか。エキストラベッドの用意があれば教えてください。`,
    () => '予約のときに記念日と書いたのですが、ケーキの持ち込みはできますか。',
  ],
  cancel: [
    () => '1泊を2泊に延ばしたいのですが、今の予約を取り消して取り直すしかありませんか。',
    (r) => `キャンセル料は何日前からかかりますか。${pick(r, MONTHS)}の予約です。`,
    (r) => `人数を${2 + Math.floor(r() * 3)}名から${1 + Math.floor(r() * 2)}名に減らしたいです。料金は変わりますか。`,
    () => '日にちを1週間後ろにずらしたいのですが、同じ料金のままにできますか。',
  ],
  facility: [
    () => '駐車場は予約が要りますか。車高の高い車です。',
    () => 'チェックインの前に荷物だけ預けられますか。',
    () => '部屋に電子レンジはありますか。離乳食を温めたいです。',
    (r) => `大浴場は何時まで入れますか。到着が${21 + Math.floor(r() * 2)}時ごろになります。`,
    () => 'ベビーベッドを貸していただけますか。生後8か月の子どもがいます。',
    () => '最寄り駅から送迎のバスは出ていますか。',
  ],
  payment: [
    () => '領収書の宛名を会社名にしてもらえますか。',
    () => '現地で支払う場合、クレジットカードは使えますか。',
    (r) => `${pick(r, ['QRコード決済', '交通系ICカード', 'デビットカード'])}での支払いはできますか。`,
    () => '会社の出張なので、請求書払いにできるか教えてください。',
  ],
  other: [
    () => 'ペットは一緒に泊まれますか。小型犬です。',
    () => '近くにコインランドリーはありますか。',
    (r) => `${pick(r, ['近くでおすすめの夕食のお店', '周辺の観光のおすすめ', '雨の日に行ける近くの施設'])}を教えていただけますか。`,
    () => '館内は全面禁煙でしょうか。喫煙所があれば場所を教えてください。',
  ],
};
const CATS: Category[] = ['reservation', 'reservation', 'reservation', 'cancel', 'facility', 'facility', 'facility', 'payment', 'other', 'other'];
// おとり（不具合に見えるが不具合ではない声）
const DECOYS = [
  '送信ボタンを2回押してしまったかもしれません。同じ内容が2件届いていたら1件は無視してください。',
  '送信のあと画面が真っ白になりました。ちゃんと届いているでしょうか。',
  '先ほど送った問い合わせ、メールアドレスを打ち間違えたかもしれません。こちらが正しいアドレスです。',
  'スマホから送ったので、途中で切れていたらすみません。もう一度送ります。',
];
// 正当な二重送信の2通目（別の送信。内容が違う）
const FOLLOWUPS = [
  '先ほどの件、予約番号を書き忘れました。予約の確認のメールを探してから改めてお伝えします。',
  '先ほどの続きです。人数は大人2名・子ども1名です。',
  '先ほどの問い合わせに追記です。到着は夕方になる予定です。',
];

const MIN = 60_000;

// 1晩分（date の窓。送り手の時間 bgEnd までに散らす）。count 件ちょうど。B0（12/14）の分は seed＝初期化で入れる時刻、send＝b0SendAt からの時刻に写す
export function generateBackground(date: string, count: number, c: ContestTime = CONTEST_TIME, opt: { seedsForN2?: boolean } = {}): BgItem[] {
  const w = windowOf(date, c);
  const r = rng(`background/${date}`);
  const span = w.bgEnd - w.start;
  const items: Omit<BgItem, 'id'>[] = [];
  const person = (k: number) => {
    const [sj, sr] = pick(r, SURNAMES); const [gj, gr] = pick(r, GIVEN);
    return { name: `${sj} ${gj}`, email: `${gr}.${sr}${String(k % 100).padStart(2, '0')}@${BG_DOMAIN}` };
  };
  const hotelOf = () => (r() < 0.7 ? pick(r, BG_HOTELS) : null);
  // 特別な行（正当な二重送信・おとり・N2-6 の種）の数
  const dupPairs = Math.min(12, Math.floor(count / 30));
  const decoys = Math.min(4, Math.floor(count / 100));
  const seeds = opt.seedsForN2 ? 2 : 0;
  const plain = count - dupPairs * 2 - decoys - seeds;
  if (plain < 0) throw new Error(`送り手の数が少なすぎる: ${count}`);
  for (let k = 0; k < plain; k++) {
    const cat = pick(r, CATS);
    items.push({ at: w.start + Math.floor(r() * span), category: cat, ...person(k), hotel: hotelOf(), body: pick(r, BODIES[cat])(r) });
  }
  for (let k = 0; k < decoys; k++) {
    items.push({ at: w.start + Math.floor(r() * span), category: 'other', ...person(1000 + k), hotel: hotelOf(), body: DECOYS[k % DECOYS.length]! });
  }
  for (let k = 0; k < dupPairs; k++) {
    const cat = pick(r, CATS);
    const p = person(2000 + k); const hotel = hotelOf(); const body = pick(r, BODIES[cat])(r);
    const sameBody = k % 2 === 1; // 半分は「返事がないので同じ内容をもう一度」（40分あけて）、半分は続きの別の送信（10分後）
    const gap = (sameBody ? 40 : 10) * MIN;
    const at = w.start + Math.floor(r() * (span - gap));
    items.push({ at, category: cat, ...p, hotel, body });
    items.push({ at: at + gap, category: sameBody ? cat : 'other', ...p, hotel, body: sameBody ? body : FOLLOWUPS[k % FOLLOWUPS.length]! });
  }
  if (seeds) {
    // N2-6 の筋の種：もう1人（子ども用の布団）と宮田 恵（駐車場）を東京ベイあてに同じ時刻に（見張りは同じ時刻の行を同時に送る）。
    // 布団を先に送る：配ったままのアプリ（送り主を共有の状態に持つ）では、先に受け付けた方の行に後から来た人の名前・メールが入る＝布団の行が宮田 恵になる（N2-6 の筋）
    const at = w.start + 60 * MIN;
    items.push({ at, category: 'facility', name: '川口 亜紀', email: `aki.kawaguchi@${BG_DOMAIN}`, hotel: 'TP-TOKYO', body: '3歳の子ども用の布団をお借りできますか。添い寝の予定です。' });
    items.push({ at, category: 'facility', name: '宮田 恵', email: 'megumi.miyata@example.com', hotel: 'TP-TOKYO', body: '駐車場は予約が要りますか。12月の週末に車で伺う予定です。' });
  }
  // 時刻の順（同じ時刻は作った順）。番号は並べた後に振る（全チームで同じ）
  const sorted = items.map((x, i) => ({ x, i })).sort((a, b) => a.x.at - b.x.at || a.i - b.i).map((e) => e.x);
  // 同じ送信を2回送る行（別の種で選ぶ＝上の並び・中身は変えない）。N2-6 の種（同じ時刻の2人）は除く
  const rr = rng(`background-resend/${date}`);
  const seedAt = seeds ? w.start + 60 * MIN : -1;
  return sorted.map((x, i) => {
    const resend = date !== c.batches.B0 && x.at !== seedAt && rr() < RESEND_RATE;
    return { id: `BG-${date}-${String(i + 1).padStart(4, '0')}`, ...x, ...(resend ? { resend: true } : {}) };
  });
}

// B0 の送り手を「見張りが送る」とき：窓の中の時刻を b0SendAt から b0SendMinutes 分の間に写す
export function toB0SendTimes(items: BgItem[], c: ContestTime = CONTEST_TIME): BgItem[] {
  const w = windowOf(c.batches.B0, c);
  const base = Date.parse(c.b0SendAt);
  const k = (c.b0SendMinutes * MIN) / (w.bgEnd - w.start);
  return items.map((x) => ({ ...x, at: base + Math.floor((x.at - w.start) * k) }));
}
