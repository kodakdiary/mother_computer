// AWS 向け：DB の接続先を部品（DB_HOST 等）から組み立てる
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.ts';

test('DATABASE_URL が無いときは部品から組み立て、記号入りのパスワードも壊さない', () => {
  const saved = { ...process.env };
  try {
    delete process.env.DATABASE_URL;
    Object.assign(process.env, {
      DB_HOST: 'db.example.internal',
      DB_NAME: 'travelpulse',
      DB_USER: 'travelpulse',
      DB_PASSWORD: 'p@ss:w/rd#?%',
      DB_SSL_ROOT_CERT: '/app/rds-ca.pem',
      REDIS_URL: 'rediss://cache.example.internal:6379',
      SQS_QUEUE_URL: 'https://sqs.ap-northeast-1.amazonaws.com/000000000000/q',
      AUTH_MODE: 'dev',
      ADMIN_DEV_TOKEN: 'x'.repeat(32),
      NODE_ENV: 'staging',
    });
    const u = new URL(loadConfig().databaseUrl);
    assert.equal(u.hostname, 'db.example.internal');
    assert.equal(u.port, '5432');
    assert.equal(decodeURIComponent(u.password), 'p@ss:w/rd#?%');
    assert.equal(u.searchParams.get('sslmode'), 'verify-full');
    assert.equal(u.searchParams.get('sslrootcert'), '/app/rds-ca.pem');
  } finally {
    process.env = saved;
  }
});

test('DB の部品が欠けていたら起動しない', () => {
  const saved = { ...process.env };
  try {
    delete process.env.DATABASE_URL;
    delete process.env.DB_HOST;
    Object.assign(process.env, { REDIS_URL: 'redis://x', SQS_QUEUE_URL: 'http://x', ADMIN_DEV_TOKEN: 'x'.repeat(32) });
    assert.throws(() => loadConfig(), /DB_HOST/);
  } finally {
    process.env = saved;
  }
});
