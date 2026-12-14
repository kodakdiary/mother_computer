// worker：キューの予約イベントを受け取り、日次売上（daily_sales）を集計する。
// あわせて、送り損ねた outbox を定期的に掃き出す。
import { DeleteMessageCommand, ReceiveMessageCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { Pool } from './db.ts';
import { withTx } from './db.ts';
import { flushOutbox } from './queue.ts';

interface EventBody {
  outboxId: number;
  type: string;
  payload: { reservationId: number; hotelId: number; amount: number };
}

// 1イベントを処理する。同じ outboxId は1回しか数えない（SQS は重複配信があり得る）
export async function applyEvent(pool: Pool, ev: EventBody): Promise<'applied' | 'duplicate' | 'ignored'> {
  if (ev.type !== 'reservation.confirmed' && ev.type !== 'reservation.cancelled') return 'ignored';
  const p = ev.payload;
  if (!Number.isInteger(ev.outboxId) || !p || !Number.isInteger(p.hotelId) || !Number.isInteger(p.amount) || p.amount < 0) {
    // 削除せずに失敗させる → 何度か再配信された後、DLQ（退避先）へ移る
    throw new Error(`invalid event: outboxId=${String(ev.outboxId)}`);
  }
  return withTx(pool, async (c) => {
    const ins = await c.query('INSERT INTO processed_events (outbox_id) VALUES ($1) ON CONFLICT DO NOTHING', [ev.outboxId]);
    if (ins.rowCount === 0) return 'duplicate';
    // 計上日はイベントが起きた日
    const { rows } = await c.query<{ d: string }>(`SELECT created_at::date AS d FROM outbox WHERE id = $1`, [ev.outboxId]);
    if (!rows[0]) throw new Error(`outbox ${ev.outboxId} が見つかりません`);
    const confirmed = ev.type === 'reservation.confirmed';
    await c.query(
      `INSERT INTO daily_sales (hotel_id, sales_date, gross, refunds, bookings, cancels)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (hotel_id, sales_date) DO UPDATE SET
         gross = daily_sales.gross + EXCLUDED.gross,
         bookings = daily_sales.bookings + EXCLUDED.bookings,
         cancels = daily_sales.cancels + EXCLUDED.cancels`,
      [ev.payload.hotelId, rows[0].d, confirmed ? ev.payload.amount : 0, confirmed ? 0 : ev.payload.amount, confirmed ? 1 : 0, confirmed ? 0 : 1],
    );
    return 'applied';
  });
}

export const POLL_WAIT_SECONDS = 10;

export async function pollOnce(pool: Pool, sqs: SQSClient, queueUrl: string, waitSeconds = POLL_WAIT_SECONDS): Promise<number> {
  const res = await sqs.send(new ReceiveMessageCommand({ QueueUrl: queueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: waitSeconds }));
  let n = 0;
  for (const m of res.Messages ?? []) {
    // 1通の失敗で残りを止めない。失敗したものは削除しない → 再配信 → 繰り返し失敗すれば DLQ へ
    try {
      await applyEvent(pool, JSON.parse(m.Body ?? '') as EventBody);
      await sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: m.ReceiptHandle }));
      n++;
    } catch (err) {
      console.error(JSON.stringify({ msg: 'event failed (will be redelivered, then moved to DLQ)', id: m.MessageId, err: String(err) }));
    }
  }
  return n;
}

// `node src/worker.ts` で起動したときだけ常駐する
if (process.argv[1]?.endsWith('worker.ts')) {
  const { loadConfig } = await import('./config.ts');
  const { createPool } = await import('./db.ts');
  const { createSqs } = await import('./queue.ts');
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);
  // 受信は最大 POLL_WAIT_SECONDS 待つので、応答の上限はそれより長く
  const sqs = createSqs(config.awsRegion, config.sqsEndpoint, (POLL_WAIT_SECONDS + 5) * 1000);
  let stopping = false;
  process.on('SIGTERM', () => (stopping = true));
  process.on('SIGINT', () => (stopping = true));

  const sweeper = setInterval(() => {
    flushOutbox(pool, sqs, config.sqsQueueUrl).catch((err) => console.error(JSON.stringify({ msg: 'outbox sweep failed', err: String(err) })));
  }, 5000);

  console.log(JSON.stringify({ msg: 'worker started' }));
  while (!stopping) {
    try {
      const n = await pollOnce(pool, sqs, config.sqsQueueUrl);
      if (n > 0) console.log(JSON.stringify({ msg: 'events processed', count: n }));
    } catch (err) {
      console.error(JSON.stringify({ msg: 'poll failed', err: String(err) }));
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  clearInterval(sweeper);
  await pool.end();
  process.exit(0);
}
