// 運営の見張り（watch）の本物の測り方・置き方（AWS・DB・画面）。運営専用。docs/watch.md
// 権限は見張りのタスクの役割（infra/modules/app-env/watch.tf の tp-<環境>-ops-watch）だけ：
//   CloudWatch の数値を読む・ALB の VPC の中の住所を読む・運営の置き場の自分の環境の場所に置く／読む・運営の通知に送る
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { CloudWatchClient, GetMetricDataCommand, type MetricDataQuery } from '@aws-sdk/client-cloudwatch';
import { DescribeNetworkInterfacesCommand, EC2Client } from '@aws-sdk/client-ec2';
import { GetObjectCommand, ListObjectsV2Command, NoSuchKey, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import pg from 'pg';
import { requestKeyOf } from './background.ts';
import type { Config } from './config.ts';
import type { AlbMetrics, QueueMetrics } from './decide.ts';
import { sanitize } from './run.ts';
import type { CasObject } from './store.ts';

const REGION = process.env.AWS_REGION || 'ap-northeast-1';
const cw = new CloudWatchClient({ region: REGION });
const ec2 = new EC2Client({ region: REGION });
const s3 = new S3Client({ region: REGION });
const sns = new SNSClient({ region: REGION });

const minute = (t: number) => Math.floor(t / 60_000) * 60_000;

// 1分ごとの値を5分ぶん読む（直近の1分は数値の反映が遅いので外す）。p95 は API のターゲットグループの分ごとの p95 を要求数で重み付けして平均（近似）。
// 要求数・5xx は ALB 全体（API のタスクが全部落ちても ALB が数える＝お客様がいるのに全部エラー、を見逃さない）
export async function albMetrics(cfg: Config, now: Date): Promise<AlbMetrics> {
  const end = new Date(minute(now.getTime()) - 60_000);
  const start = new Date(end.getTime() - 5 * 60_000);
  const tg = [{ Name: 'LoadBalancer', Value: cfg.albSuffix }, { Name: 'TargetGroup', Value: cfg.apiTgSuffix }];
  const lb = [{ Name: 'LoadBalancer', Value: cfg.albSuffix }];
  const q = (id: string, name: string, dims: typeof lb, stat: string): MetricDataQuery => ({
    Id: id, MetricStat: { Metric: { Namespace: 'AWS/ApplicationELB', MetricName: name, Dimensions: dims }, Period: 60, Stat: stat }, ReturnData: true,
  });
  const r = await cw.send(new GetMetricDataCommand({
    StartTime: start, EndTime: end, ScanBy: 'TimestampAscending',
    MetricDataQueries: [
      q('req', 'RequestCount', lb, 'Sum'),
      q('apireq', 'RequestCount', tg, 'Sum'),
      q('p95', 'TargetResponseTime', tg, 'p95'),
      q('avg', 'TargetResponseTime', tg, 'Average'),
      q('t5xx', 'HTTPCode_Target_5XX_Count', lb, 'Sum'),
      q('e5xx', 'HTTPCode_ELB_5XX_Count', lb, 'Sum'),
    ],
  }));
  const series = (id: string) => {
    const x = r.MetricDataResults?.find((s) => s.Id === id);
    const m = new Map<number, number>();
    (x?.Timestamps ?? []).forEach((ts, i) => m.set(new Date(ts).getTime(), x!.Values![i]!));
    return m;
  };
  const req = series('req'), apiReq = series('apireq'), p95 = series('p95'), avg = series('avg');
  const sum = (m: Map<number, number>) => [...m.values()].reduce((a, b) => a + b, 0);
  const weighted = (m: Map<number, number>) => {
    let w = 0, s = 0;
    for (const [ts, v] of m) { const n = apiReq.get(ts) ?? 0; if (n > 0) { w += n; s += v * n; } }
    return w > 0 ? s / w : null;
  };
  return { requests: sum(req), p95: weighted(p95), avg: weighted(avg), target5xx: sum(series('t5xx')), elb5xx: sum(series('e5xx')) };
}

// アプリのログ（API・画面・worker）の直近1時間の量（CloudWatch Logs の IncomingBytes）
export async function logBytesHour(cfg: Config, now: Date): Promise<number> {
  const end = new Date(minute(now.getTime()));
  const start = new Date(end.getTime() - 3600_000);
  const r = await cw.send(new GetMetricDataCommand({
    StartTime: start, EndTime: end,
    MetricDataQueries: cfg.logGroups.map((g, i) => ({
      Id: `g${i}`, ReturnData: true,
      MetricStat: { Metric: { Namespace: 'AWS/Logs', MetricName: 'IncomingBytes', Dimensions: [{ Name: 'LogGroupName', Value: g }] }, Period: 300, Stat: 'Sum' },
    })),
  }));
  return (r.MetricDataResults ?? []).flatMap((s) => s.Values ?? []).reduce((a, b) => a + b, 0);
}

// ---- DB（運営の DB の利用者＝初期化の道具と同じ。パスワードは起動時に Secrets Manager から入る）。測るのは読むだけの取引（dbReads）、書くのは write.ts ----
// 1回の見張りで接続は1本（読むのも書くのも同じ接続。main.ts が開いて最後に閉じる）。
// 接続の名前（application_name）は付けない（アプリと見分けやすい名前を DB の接続一覧に出さない。台帳 L-76）
export function dbClient(): pg.Client {
  const e = process.env;
  return new pg.Client({
    host: e.DB_HOST, port: Number(e.DB_PORT || 5432), database: e.DB_NAME, user: e.DB_USER, password: e.DB_PASSWORD,
    // AWS ではタスク定義が必ず DB_SSL_ROOT_CERT を渡す（検証付きの暗号化）。無いのは CI の使い捨ての DB だけ
    ssl: e.DB_SSL_ROOT_CERT ? { ca: readFileSync(e.DB_SSL_ROOT_CERT, 'utf8'), rejectUnauthorized: true } : false,
    connectionTimeoutMillis: 10_000, statement_timeout: 10_000,
  });
}

type Q = Pick<pg.Client, 'query'>;

// 測るために読むもの（読むだけの取引1つ）：
//  - 予約イベントの集計の遅れ（admin のダッシュボードの「集計の遅れ」と同じ数え方）。判断に使うのは直近 windowMin 分に作られたものだけ
//  - 負荷配信が直近5分に作った予約の数（メールが「<需要 ID>@demand.example.com」。ops/contest/contest-lib.ts の demandEmail）
//  - チームの DB のセールの期間（突き合わせの記録だけ。日本時間のセッションで壁時計の文字にしてから +09:00。列を timestamptz に直されても同じに読める）
export async function dbReads(c: Q, windowMin: number): Promise<{ queue: QueueMetrics; salePeriod: { start: string; end: string } | null }> {
  await c.query('BEGIN TRANSACTION READ ONLY');
  try {
    await c.query("SET LOCAL TIME ZONE 'Asia/Tokyo'");
    const p = (await c.query(`SELECT COUNT(*)::int AS pending, EXTRACT(EPOCH FROM now() - MIN(o.created_at))::int AS oldest,
                                     EXTRACT(EPOCH FROM now() - MIN(o.created_at) FILTER (WHERE o.created_at > now() - make_interval(mins => $1::int)))::int AS recent
                                FROM outbox o WHERE NOT EXISTS (SELECT 1 FROM processed_events p WHERE p.outbox_id = o.id)`, [windowMin])).rows[0];
    const l = (await c.query(`SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM p.processed_at - o.created_at)) AS lag
                                FROM processed_events p JOIN outbox o ON o.id = p.outbox_id WHERE p.processed_at > now() - interval '5 minutes'`)).rows[0];
    const g = (await c.query(`SELECT COUNT(*)::int AS n FROM reservations
                               WHERE created_at > now() - interval '5 minutes' AND email LIKE '%@demand.example.com'`)).rows[0];
    let sale: { start: string; end: string } | null = null;
    if ((await c.query("SELECT to_regclass('time_sales') IS NOT NULL AS ok")).rows[0].ok) {
      const row = (await c.query(`SELECT to_char(starts_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS s, to_char(ends_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS e
                                    FROM time_sales ORDER BY starts_at DESC, id DESC LIMIT 1`)).rows[0];
      if (row) sale = { start: `${row.s}+09:00`, end: `${row.e}+09:00` };
    }
    return {
      queue: {
        pending: Number(p.pending), oldestPendingSec: p.oldest === null ? null : Number(p.oldest),
        recentOldestPendingSec: p.recent === null ? null : Number(p.recent),
        lagP95Sec: l.lag === null ? null : Number(l.lag), recentGenReservations: Number(g.n),
      },
      salePeriod: sale,
    };
  } finally {
    await c.query('ROLLBACK').catch(() => {}); // 読むだけなので取り消して終える（失敗した取引も閉じる）
  }
}

// ALB の VPC の中の住所（ALB のネットワークの口。説明が「ELB app/<名前>/<番号>」）。見張りはここへつなぎ、Host に ALB の名前を付ける
// （お客様と同じ入口・同じ振り分け・ALB が付ける X-Forwarded-* も同じ。公開の住所へ出ると送信元がタスクの公開 IP になり SG で許せない）
export async function albAddress(cfg: Config): Promise<string> {
  const r = await ec2.send(new DescribeNetworkInterfacesCommand({ Filters: [{ Name: 'description', Values: [`ELB ${cfg.albSuffix}`] }] }));
  const ips = (r.NetworkInterfaces ?? []).filter((n) => n.Status === 'in-use').map((n) => n.PrivateIpAddress).filter((x): x is string => !!x).sort();
  if (ips.length === 0) throw new Error('ALB の VPC の中の住所が見つからない');
  return ips[0]!;
}

// ---- 置き場（運営アカウントの S3。自分の環境の場所だけ）・通知（運営アカウントの SNS） ----
export async function getObject(cfg: Config, key: string): Promise<string | null> {
  try {
    const r = await s3.send(new GetObjectCommand({ Bucket: cfg.bucket, Key: key }));
    return (await r.Body?.transformToString('utf-8')) ?? null;
  } catch (e) {
    if (e instanceof NoSuchKey || (e as { name?: string }).name === 'NoSuchKey') return null;
    // 一覧の権限が自分の場所に絞ってあると、無いものを読んで「拒否」が返ることがある。自分の場所の一覧で、本当に無いかを確かめる
    if ((e as { name?: string }).name === 'AccessDenied') {
      const l = await s3.send(new ListObjectsV2Command({ Bucket: cfg.bucket, Prefix: key, MaxKeys: 1 }));
      if (!(l.Contents ?? []).some((o) => o.Key === key)) return null;
    }
    throw e;
  }
}
export async function putObject(cfg: Config, key: string, body: string | Uint8Array, contentType: string): Promise<void> {
  await s3.send(new PutObjectCommand({ Bucket: cfg.bucket, Key: key, Body: body, ContentType: contentType }));
}
// 届け物の記録（delivery.json）用：ETag 付きで読む・条件付きで置く（src/store.ts。見張りの回・種・初期化の後の消去の取り合いを防ぐ）
export function casObject(cfg: Config, key: string): CasObject {
  return {
    get: async () => {
      try {
        const r = await s3.send(new GetObjectCommand({ Bucket: cfg.bucket, Key: key }));
        return { body: (await r.Body?.transformToString('utf-8')) ?? null, etag: r.ETag ?? null };
      } catch (e) {
        // 無い（NoSuchKey、または一覧で無いと確かめた AccessDenied）なら getObject と同じく null
        if ((await getObject(cfg, key)) === null) return { body: null, etag: null };
        throw e;
      }
    },
    put: async (body, cond) => {
      try {
        const r = await s3.send(new PutObjectCommand({
          Bucket: cfg.bucket, Key: key, Body: body, ContentType: 'application/json',
          ...('ifMatch' in cond ? { IfMatch: cond.ifMatch } : { IfNoneMatch: '*' }),
        }));
        return { ok: true, etag: r.ETag ?? null };
      } catch (e) {
        // 412＝条件が合わない（ほかが先に置いた）・409＝同じものへの条件付きの書き込みが重なった：どちらも読み直して置き直す
        const st = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        if (st === 412 || st === 409) return { ok: false };
        throw e;
      }
    },
  };
}
export async function notify(cfg: Config, subject: string, text: string): Promise<void> {
  await sns.send(new PublishCommand({ TopicArn: cfg.topicArn, Subject: subject.slice(0, 99), Message: sanitize(text).slice(0, 4000) }));
}

// 送り手（P2）のお問い合わせを、お客様と同じ入口（ALB の VPC の中の住所・Host は ALB の名前）から公開の API へ送る（POST /api/inquiries）。
// 送り元の IP は見張りのタスクの住所（ALB が X-Forwarded-For に付ける。アプリは ALB の1段だけ信用＝偽れない）＝アプリの回数制限は1分に5件
export function postInquiry(
  o: { host: string; address: string; port?: number; edgeHeader: { name: string; value: string } | null; userAgent: string },
  q: { category: string; name: string; email: string; hotel: string | null; body: string; clientRequestId: string },
): Promise<{ status: number; code?: string }> {
  // 画面（app/web/src/pages/Contact.tsx）と同じ形（施設なしは送らない・送信の ID は画面と同じ 32桁の16進＝overview X3）。q.clientRequestId は送り手の行の id（外には出さない）
  const payload = JSON.stringify({ category: q.category, ...(q.hotel ? { hotel: q.hotel } : {}), name: q.name, email: q.email, body: q.body, clientRequestId: requestKeyOf(q.clientRequestId) });
  return new Promise((resolve, reject) => {
    const req = request({
      host: o.address, port: o.port ?? 80, method: 'POST', path: '/api/inquiries', timeout: 15_000,
      headers: {
        host: o.host, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), accept: 'application/json',
        'accept-language': 'ja-JP,ja;q=0.9', 'user-agent': o.userAgent, origin: `http://${o.host}`, referer: `http://${o.host}/contact`,
        ...(o.edgeHeader ? { [o.edgeHeader.name]: o.edgeHeader.value } : {}),
      },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { if (text.length < 4096) text += c; });
      res.on('end', () => {
        let code: string | undefined;
        try { const v = JSON.parse(text) as { inquiry?: { code?: unknown } }; if (typeof v.inquiry?.code === 'string') code = v.inquiry.code; } catch { /* 本文は記録しない */ }
        resolve({ status: res.statusCode ?? 0, code });
      });
    });
    req.on('timeout', () => req.destroy(new Error('時間切れ（15秒）')));
    req.on('error', reject);
    req.end(payload);
  });
}
