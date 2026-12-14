// 検査用の置き場（S3）の偽物：ETag は中身から決まる（S3 と同じく中身が変われば変わる）。If-Match・If-None-Match: * が合わなければ 412（ok:false）
import { fnv1a } from '../src/schedule.ts';
import type { CasObject } from '../src/store.ts';

export function memCas(map: Map<string, string>, key: string, stats = { puts: 0, conflicts: 0 }): CasObject & { stats: typeof stats } {
  const tag = (b: string) => `"${fnv1a(b).toString(16)}-${b.length}"`;
  return {
    stats,
    get: async () => { const b = map.get(key); return b === undefined ? { body: null, etag: null } : { body: b, etag: tag(b) }; },
    put: async (body, cond) => {
      stats.puts++;
      const cur = map.get(key);
      const ok = 'ifMatch' in cond ? cur !== undefined && tag(cur) === cond.ifMatch : cur === undefined;
      if (!ok) { stats.conflicts++; return { ok: false }; }
      map.set(key, body);
      return { ok: true, etag: tag(body) };
    },
  };
}
