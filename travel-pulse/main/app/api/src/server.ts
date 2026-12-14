import { Redis } from 'ioredis';
import { buildApp } from './app.ts';
import { loadConfig } from './config.ts';
import { createPool } from './db.ts';
import { migrate } from './migrate.ts';
import { createSqs } from './queue.ts';
import { seed } from './seed.ts';

const config = loadConfig();
if (process.env.MIGRATE_ON_START === 'true') await migrate(config.databaseUrl);
// 初期データ（無いホテル・見本のセール・口コミの見本だけを足す。既存のデータは変えない。何度起動しても二重にならない）
// 注意：AWS は SEED_ON_START が既定で有効。見本データを増やして配備すると、動いている環境（大会中のチーム環境も）に行が足される
// 口コミの見本が入らないときはエラーを記録して起動を続ける（再起動を繰り返さない）
if (process.env.SEED_ON_START === 'true') await seed(config.databaseUrl, { strict: false });

const pool = createPool(config.databaseUrl);
const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 2 });
const sqs = createSqs(config.awsRegion, config.sqsEndpoint);
const app = buildApp({ config, pool, redis, sqs });

const shutdown = async () => {
  await app.close();
  await pool.end();
  redis.disconnect();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ host: '0.0.0.0', port: config.port });
