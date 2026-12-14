// 予約イベントを SQS（ローカルは ElasticMQ）へ送る。
// outbox に書いた行を送る方式なので、送信に失敗しても worker の掃き出しで後から送られる。
import { SQSClient, SendMessageBatchCommand } from '@aws-sdk/client-sqs';
import type { Pool } from './db.ts';

// requestTimeoutMs：応答を待つ上限。API（送信）は短く、worker（最大10秒待つ受信）はそれより長くする
export function createSqs(region: string, endpoint: string | undefined, requestTimeoutMs = 3000): SQSClient {
  return new SQSClient({
    region,
    ...(endpoint ? { endpoint } : {}),
    maxAttempts: 2,
    // SQS が遅い・止まっているときに長く待たない（予約の受付を巻き込まない）。
    // throwOnRequestTimeout が無いと時間切れは「警告」だけで待ち続ける（AWS 初回起動で発覚）
    requestHandler: { connectionTimeout: 1000, requestTimeout: requestTimeoutMs, throwOnRequestTimeout: true },
  });
}

interface OutboxRow {
  id: number;
  type: string;
  payload: unknown;
}

const CLAIM_SECONDS = 30;

// 未送信の outbox を最大 limit 件送る。送れた件数を返す。
// ① 行を確保してすぐコミット（DB 接続を握ったまま SQS を待たない）
// ② SQS へ送る  ③ 送れた行だけ sent_at を記録。送れなかった行は確保の期限切れ後に再送される
export async function flushOutbox(pool: Pool, sqs: SQSClient, queueUrl: string, limit = 50): Promise<number> {
  const { rows } = await pool.query<OutboxRow>(
    `UPDATE outbox SET claimed_until = now() + make_interval(secs => $2)
      WHERE id IN (SELECT id FROM outbox
                    WHERE sent_at IS NULL AND (claimed_until IS NULL OR claimed_until < now())
                    ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED)
      RETURNING id, type, payload`,
    [limit, CLAIM_SECONDS],
  );
  rows.sort((a, b) => a.id - b.id);
  let sent = 0;
  for (let i = 0; i < rows.length; i += 10) {
    const batch = rows.slice(i, i + 10);
    const res = await sqs.send(
      new SendMessageBatchCommand({
        QueueUrl: queueUrl,
        Entries: batch.map((r) => ({
          Id: String(r.id),
          MessageBody: JSON.stringify({ outboxId: r.id, type: r.type, payload: r.payload }),
        })),
      }),
    );
    const okIds = (res.Successful ?? []).map((s) => Number(s.Id));
    if (okIds.length > 0) {
      await pool.query('UPDATE outbox SET sent_at = now() WHERE id = ANY($1::bigint[])', [okIds]);
      sent += okIds.length;
    }
  }
  return sent;
}
