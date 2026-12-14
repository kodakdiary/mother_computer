// テスト用：毎回まっさらなテスト専用 DB を作り、本物の Postgres / Valkey / ElasticMQ で動かす。
// 実行: npm test（app/.env の値を --env-file で読む。値は表示しない）
import pg from 'pg';
import { Redis } from 'ioredis';
import { CreateQueueCommand, PurgeQueueCommand } from '@aws-sdk/client-sqs';
import { buildApp, type Deps } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { createPool } from '../src/db.ts';
import { migrate } from '../src/migrate.ts';
import { createSqs } from '../src/queue.ts';
import { seed } from '../src/seed.ts';

const PW = process.env.LOCAL_DB_PASSWORD;
if (!PW) throw new Error('LOCAL_DB_PASSWORD が未設定です（npm test で実行してください）');
export const ADMIN = process.env.ADMIN_DEV_TOKEN ?? '';
const base = `postgres://travelpulse:${encodeURIComponent(PW)}@127.0.0.1:5432`;
const TEST_DB = 'travelpulse_test';

// opts でログイン方式などを差し替えられる（Cognito のテスト用）
export async function setup(opts: { config?: Partial<Config>; adminCheck?: Deps['adminCheck'] } = {}) {
  const admin = new pg.Client({ connectionString: `${base}/travelpulse` });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${TEST_DB}`);
  await admin.end();
  const url = `${base}/${TEST_DB}`;
  await migrate(url);
  await seed(url);

  const sqs = createSqs('ap-northeast-1', 'http://127.0.0.1:9324');
  process.env.AWS_ACCESS_KEY_ID ??= 'local';
  process.env.AWS_SECRET_ACCESS_KEY ??= 'local';
  const q = await sqs.send(new CreateQueueCommand({ QueueName: 'travel-pulse-test' }));
  await sqs.send(new PurgeQueueCommand({ QueueUrl: q.QueueUrl! })).catch(() => {});
  const redis = new Redis('redis://127.0.0.1:6379/1');
  await redis.flushdb();
  const pool = createPool(url);
  const config: Config = {
    env: 'test',
    port: 0,
    databaseUrl: url,
    redisUrl: 'redis://127.0.0.1:6379/1',
    sqsQueueUrl: q.QueueUrl!,
    sqsEndpoint: 'http://127.0.0.1:9324',
    awsRegion: 'ap-northeast-1',
    authMode: 'dev',
    adminDevToken: ADMIN,
    cognitoUserPoolId: undefined,
    cognitoClientId: undefined,
    lookupRateLimitPerMin: 20,
    bookingRateLimitPerMin: 0,
    feedbackRateLimitPerMin: 1000,
    trustProxyHops: 0,
    ...opts.config,
  };
  const app = buildApp({ config, pool, redis, sqs, adminCheck: opts.adminCheck });
  await app.ready();
  return {
    app,
    pool,
    redis,
    sqs,
    queueUrl: q.QueueUrl!,
    async close() {
      await app.close();
      await pool.end();
      redis.disconnect();
    },
  };
}

export async function roomTypeId(pool: pg.Pool, hotel: string, code: string): Promise<number> {
  const { rows } = await pool.query<{ id: number }>(
    'SELECT rt.id FROM room_types rt JOIN hotels h ON h.id = rt.hotel_id WHERE h.code = $1 AND rt.code = $2',
    [hotel, code],
  );
  return rows[0]!.id;
}

let seq = 0;
export function guest(extra: Record<string, unknown> = {}) {
  seq++;
  return { guests: 2, name: `テスト 太郎${seq}`, email: `guest${seq}@example.com`, phone: '090-0000-0000', ...extra };
}
