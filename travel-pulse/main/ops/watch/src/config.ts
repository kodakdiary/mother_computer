// 運営の見張り（watch）の設定。運営専用（参加者に配るコードには入らない。docs/watch.md）
// 値はタスク定義の環境変数から読む（infra/modules/app-env/watch.tf が入れる）。閾値の既定はここ。大会前に team6 で調整する（要決定）

export interface Thresholds {
  minRequests: number;        // 5分の API の要求数がこれ未満＝お客様がいない（症状の苦情を出さない）
  slowP95Sec: number;         // 「遅い」：API の応答の p95（秒）がこれを超える
  errorRatePct: number;       // 「エラー」：5xx の割合（%）がこれ以上
  minErrors: number;          //   …かつ 5xx がこの件数以上
  queueLagSec: number;        // 「確定の遅れ」：直近の予約イベントの集計の遅れ（秒）がこれを超える
  queueWindowMin: number;     //   …「直近」＝この分数の間に作られたイベント（昔の1件が詰まったままでも、直した後は出さない）
  logBytesPerHour: number;    // 「ログが多い」：アプリのログの1時間の量（バイト）がこれを超える（費用。苦情は出さない）
  saleGraceMin: number;       // セールの開始・終了の前後この分数は、ボタン・帯の早すぎ・遅すぎを言わない（両端で同じ幅）。判定（verdict.ts）も開始−この分より前の最後と、開始＋この分からの最初の確認を使う
  complaintsPerSymptom: number; // 1回の見張りで、症状1つにつき足す苦情の口コミの数
  maxComplaintsPerRun: number;  // 1回の見張りで足す苦情の口コミの合計の上限
  normalPerRun: number;       // 1回の見張りで足す普通の口コミの数（症状と関係なく。お客様がいるときだけ）
  inquiryPerMin: number;      // 送り手（P2）が公開の API へ送る1分の上限（アプリの回数制限は1つの IP から1分に5件。境の揺れに1件の余裕）
  sendBudgetSec: number;      // 送り手を送るのは見張りの起動からこの秒数まで（4分の打ち切りの前に記録を置き終える）
}

// 既定（要決定：team6 で実測して決める）
export const DEFAULT_THRESHOLDS: Thresholds = {
  minRequests: 50,
  slowP95Sec: 3,
  errorRatePct: 2,
  minErrors: 10,
  queueLagSec: 120,
  queueWindowMin: 15,
  logBytesPerHour: 2 * 1024 ** 3,
  saleGraceMin: 10,
  complaintsPerSymptom: 1,
  maxComplaintsPerRun: 3,
  normalPerRun: 1,
  inquiryPerMin: 4,
  sendBudgetSec: 190,
};

export interface Config {
  env: string;              // team1〜6・master
  cluster: string;          // アプリのクラスタ（tp-<環境>）
  albSuffix: string;        // ALB の arn_suffix（CloudWatch の次元）
  apiTgSuffix: string;      // API のターゲットグループの arn_suffix
  logGroups: string[];      // ログの量を見るロググループ
  bucket: string;           // 記録の置き場（運営アカウントの S3）
  topicArn: string;         // 通知（運営アカウントの SNS）
  start: string;            // 見張る期間（RFC3339）。外なら何もしないで終わる
  end: string;
  saleHotel: string;        // セールのボタンを見るホテル
  salePeriod: { start: string; end: string }; // 正しいセールの期間（WATCH_SALE_START・END。判定のときは S3 の上書きが勝つ）
  albDns: string;           // ALB の名前（お客様と同じ入口。Host にこれを付けて、VPC の中の住所へつなぐ）
  edgeHeader: { name: string; value: string } | null; // 入口のパスワードの環境で ALB が求める印（CloudFront と同じ）
  thresholds: Thresholds;
  writes: boolean;          // 口コミ・連絡を DB に書くか（WATCH_WRITES=1。既定は書かない＝予定だけ記録。Terraform の watch.writes）
  b0: 'seed' | 'send';      // 開始の便（B0）：seed＝初期化で DB に入れる（既定。ops/reset.sh --seed-b0）・send＝見張りが 12/14 09:00 から送る（WATCH_B0。docs/watch.md 11.）
}

// 閾値の上書き（WATCH_THRESHOLDS に JSON。知らない項目・数でない値は止める＝打ち間違いを黙って捨てない）
export function parseThresholds(raw: string | undefined): Thresholds {
  const t: Thresholds = { ...DEFAULT_THRESHOLDS };
  if (!raw || raw.trim() === '' || raw.trim() === '{}') return t;
  let v: unknown;
  try { v = JSON.parse(raw); } catch { throw new Error('WATCH_THRESHOLDS が JSON として読めない'); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('WATCH_THRESHOLDS は {"項目": 数} の形');
  for (const [k, x] of Object.entries(v)) {
    if (!(k in t)) throw new Error(`WATCH_THRESHOLDS の知らない項目: ${k}`);
    if (typeof x !== 'number' || !Number.isFinite(x) || x < 0) throw new Error(`WATCH_THRESHOLDS の ${k} は0以上の数`);
    (t as unknown as Record<string, number>)[k] = x;
  }
  return t;
}

export function loadConfig(e: NodeJS.ProcessEnv = process.env): Config {
  const need = (k: string) => {
    const v = e[k];
    if (!v) throw new Error(`環境変数 ${k} が無い`);
    return v;
  };
  const env = need('WATCH_ENV');
  if (!/^(master|team[1-6])$/.test(env)) throw new Error(`WATCH_ENV が違う: ${env}`);
  const start = need('WATCH_START'), end = need('WATCH_END');
  if (!(Date.parse(start) < Date.parse(end))) throw new Error('WATCH_START・WATCH_END が読めないか、始まりが終わりより後');
  return {
    env,
    cluster: need('WATCH_CLUSTER'),
    albSuffix: need('WATCH_ALB_SUFFIX'),
    apiTgSuffix: need('WATCH_API_TG_SUFFIX'),
    logGroups: need('WATCH_LOG_GROUPS').split(',').map((s) => s.trim()).filter(Boolean),
    bucket: need('WATCH_BUCKET'),
    topicArn: need('WATCH_TOPIC_ARN'),
    start,
    end,
    saleHotel: e.WATCH_SALE_HOTEL || 'TP-HAKONE',
    salePeriod: (() => {
      const p = { start: e.WATCH_SALE_START || '2026-12-16T21:00:00+09:00', end: e.WATCH_SALE_END || '2026-12-18T00:00:00+09:00' };
      if (!(Date.parse(p.start) < Date.parse(p.end))) throw new Error('WATCH_SALE_START・WATCH_SALE_END が読めないか、始まりが終わりより後');
      return p;
    })(),
    albDns: need('WATCH_ALB_DNS'),
    edgeHeader: (() => {
      const h = e.WATCH_EDGE_HEADER ?? '';
      if (h === '') return null;
      const i = h.indexOf(':');
      if (i <= 0) throw new Error('WATCH_EDGE_HEADER は 名前:値');
      return { name: h.slice(0, i), value: h.slice(i + 1) };
    })(),
    thresholds: parseThresholds(e.WATCH_THRESHOLDS),
    writes: (() => {
      const w = e.WATCH_WRITES ?? '';
      if (!['', '0', '1'].includes(w)) throw new Error(`WATCH_WRITES は 1 か 0: ${w}`);
      return w === '1';
    })(),
    b0: (() => {
      const b = e.WATCH_B0 ?? '';
      if (!['', 'seed', 'send'].includes(b)) throw new Error(`WATCH_B0 は seed か send: ${b}`);
      return b === 'send' ? 'send' : 'seed';
    })(),
  };
}
