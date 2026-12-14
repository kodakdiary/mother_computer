import pg from 'pg';

// DATE 型を文字列（YYYY-MM-DD）のまま扱う。Date に変換するとタイムゾーンで日付がずれるため
pg.types.setTypeParser(pg.types.builtins.DATE, (v) => v);
// bigint（COUNT や SUM）を number に。金額・件数は安全な整数範囲に収まる前提
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (v) => Number(v));

export type Pool = pg.Pool;
export type Client = pg.PoolClient;

export function createPool(databaseUrl: string): pg.Pool {
  return new pg.Pool({ connectionString: databaseUrl, max: 20, idleTimeoutMillis: 30_000 });
}

const RETRYABLE = new Set(['40001', '40P01']); // serialization_failure / deadlock_detected

// トランザクションで fn を実行する。競合で失敗したら数回やり直す
export async function withTx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      const code = (err as { code?: string }).code;
      if (code && RETRYABLE.has(code) && attempt < 4) continue;
      throw err;
    } finally {
      client.release();
    }
  }
}
