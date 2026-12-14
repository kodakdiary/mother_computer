// 負荷試験の共通部分：HTTP を投げて、時間と結果（状態コード・エラーコード）を記録する。
// 追加パッケージなし（Node 24 の fetch だけ）。HTTP しか使わないので、ローカルでも AWS でも同じように動く

export interface Sample {
  name: string;
  status: number; // 0 = 届かなかった（接続失敗・タイムアウト）
  code: string; // API のエラーコード（成功は 'ok'）
  ms: number;
  unexpected: boolean; // 想定外（5xx・通信失敗・想定していない 4xx）
}

export interface Res<T = unknown> {
  status: number;
  code: string;
  body: T;
  ms: number;
}

export class Recorder {
  samples: Sample[] = [];
  add(s: Sample) {
    this.samples.push(s);
  }
  get unexpected() {
    return this.samples.filter((s) => s.unexpected).length;
  }
}

export interface Target {
  base: string;
  adminToken?: string;
  timeoutMs: number;
}

// 1回の HTTP。expect に書いたエラーコード（満室など業務上の正しい拒否）は「想定内」として数える
export async function call<T = unknown>(
  t: Target,
  rec: Recorder | null,
  name: string,
  path: string,
  opts: { method?: string; json?: unknown; admin?: boolean; headers?: Record<string, string>; expect?: string[] } = {},
): Promise<Res<T>> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.json !== undefined) headers['content-type'] = 'application/json';
  if (opts.admin) headers.authorization = `Bearer ${t.adminToken ?? ''}`;
  const started = performance.now();
  let status = 0;
  let code = 'ok';
  let body: unknown = null;
  try {
    const res = await fetch(t.base + path, {
      method: opts.method ?? 'GET',
      headers,
      body: opts.json === undefined ? undefined : JSON.stringify(opts.json),
      signal: AbortSignal.timeout(t.timeoutMs),
    });
    status = res.status;
    body = await res.json().catch(() => null);
    if (!res.ok) code = (body as { error?: { code?: string } } | null)?.error?.code ?? `http_${status}`;
  } catch (err) {
    code = (err as Error).name === 'TimeoutError' ? 'timeout' : 'network_error';
  }
  const ms = performance.now() - started;
  const unexpected = status === 0 || status >= 500 || (status >= 400 && !(opts.expect ?? []).includes(code));
  rec?.add({ name, status, code, ms, unexpected });
  return { status, code, body: body as T, ms };
}

// concurrency 本の利用者を同時に走らせ、durationMs のあいだ fn を繰り返す
export async function runFor(durationMs: number, concurrency: number, fn: (worker: number) => Promise<void>): Promise<number> {
  const started = Date.now();
  const deadline = started + durationMs;
  await Promise.all(
    Array.from({ length: concurrency }, async (_, w) => {
      while (Date.now() < deadline) await fn(w);
    }),
  );
  return Date.now() - started;
}

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, i)]!;
}

// 結果を表で出す（名前ごとの件数・毎秒件数・応答時間・結果の内訳）
export function printSummary(rec: Recorder, elapsedMs: number): void {
  const names = [...new Set(rec.samples.map((s) => s.name))];
  const rows = names.map((name) => {
    const ss = rec.samples.filter((s) => s.name === name);
    const ms = ss.map((s) => s.ms).sort((a, b) => a - b);
    const breakdown = new Map<string, number>();
    for (const s of ss) {
      const k = s.status === 0 ? s.code : s.code === 'ok' ? String(s.status) : `${s.status} ${s.code}`;
      breakdown.set(k, (breakdown.get(k) ?? 0) + 1);
    }
    return {
      処理: name,
      件数: ss.length,
      毎秒: Number((ss.length / (elapsedMs / 1000)).toFixed(1)),
      'p50(ms)': Math.round(percentile(ms, 50)),
      'p95(ms)': Math.round(percentile(ms, 95)),
      'p99(ms)': Math.round(percentile(ms, 99)),
      '最大(ms)': Math.round(ms.at(-1) ?? 0),
      想定外: ss.filter((s) => s.unexpected).length,
      内訳: [...breakdown].map(([k, v]) => `${k}:${v}`).join(' '),
    };
  });
  console.table(rows);
  console.log(`所要 ${(elapsedMs / 1000).toFixed(1)} 秒・合計 ${rec.samples.length} 件・想定外 ${rec.unexpected} 件`);
}

// 日付（日本時間の今日から n 日後）
export function jstDate(offsetDays = 0): string {
  const now = new Date(Date.now() + 9 * 3_600_000);
  now.setUTCDate(now.getUTCDate() + offsetDays);
  return now.toISOString().slice(0, 10);
}

export const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export const pick = <T>(xs: readonly T[]): T => xs[Math.floor(Math.random() * xs.length)]!;
export const randInt = (lo: number, hi: number) => lo + Math.floor(Math.random() * (hi - lo + 1));
