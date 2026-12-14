// 運営の見張り（watch）：仕掛け waste（使っていない固定 IP・ディスク・その写し。infra/modules/app-env/faults.tf）が今もあるかを毎回見て、
// 消えた時刻を運営の S3 の <環境>/waste.json に残す。運営専用。docs/watch.md 15.
// 決まり：
//  - 3つの資源は名前（Name の札）で探す：固定 IP＝tp-<環境>-spare・ディスク＝tp-<環境>-data・写し＝tp-<環境>-data-backup（faults.tf と同じ。ops/score/evidence.sh waste も同じ名前）
//  - 一度見つけた資源は番号（ID）も覚え、次からは名前と番号の両方で探す（札の名前を変えただけで「消えた」にしない）
//  - firstSeenAt＝初めて見つけた回・lastSeenAt＝最後に見つけた回・removedAt＝見つけた後で初めて無かった回（＝消えた時刻。見張りは5分ごとなので、消したのは lastSeenAt〜removedAt の間）
//  - 消えた後にまた見えたら（再出現。GPT 3回目①・12/12）、その消えた時刻は取り消す（removedAt を null に戻し、取り消した分は removals に残す・seenAgainAt＝最後にまた見えた回）。
//    次に無かった回で removedAt を取り直す（前は一度付いたら戻さず、9:05 消える→9:10 また見える→9:30 消える で 9:05 のまま順位に使っていた）
//  - 見張りの観測の空白（最後に見た回から消えた回まで WASTE_MAX_GAP_MS より空いた）中に消えたときは、消えた時刻がその幅のどこか分からない。
//    印は付けず、採点（ops/score/score-lib.ts の wasteCell）が lastSeenAt と removedAt の幅から判定不能にする（順位を確定しない）
//  - 一度も見つけていない資源は removedAt を付けない（仕掛けが入っていない・見張りが始まる前に消した＝採点は判定不能）
//  - 読めない回（AWS の失敗・記録が読めない・壊れている）は置かない（前の記録を空から上書きしない。失敗は見張りの記録と通知に残る）

export const WASTE_KINDS = ['eip', 'volume', 'snapshot'] as const;
export type WasteKind = (typeof WASTE_KINDS)[number];
export const WASTE_LABEL: Record<WasteKind, string> = { eip: '固定IP', volume: 'ディスク', snapshot: '写し' };

export function wasteNames(env: string): Record<WasteKind, string> {
  return { eip: `tp-${env}-spare`, volume: `tp-${env}-data`, snapshot: `tp-${env}-data-backup` };
}

export interface WasteResource {
  name: string;
  ids: string[];                 // 見つけた番号（固定 IP は割り当ての番号 eipalloc-…）
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  removedAt: string | null;
  seenAgainAt: string | null;    // 消えた後にまた見えた最後の回（そのとき removedAt は取り消して null に戻す）
  removals?: { removedAt: string; seenAgainAt: string }[]; // 取り消した「消えた時刻」（また見えた）の履歴（古い順）
}
export interface WasteRecord {
  version: 1;
  env: string;
  resources: Record<WasteKind, WasteResource>;
  allRemovedAt: string | null;   // 3つとも消えた時刻（3つの removedAt の一番遅いもの。どれかが一度も見つかっていなければ null）
  firstCheckedAt: string | null;
  lastCheckedAt: string | null;
  checks: number;
}

// 外とのやりとり（本物は aws-waste.ts・偽物は test/waste.test.ts）
export interface WasteIo {
  get(key: string): Promise<string | null>;
  put(key: string, body: string): Promise<void>;
  // 今ある番号（名前の札で探した分と、覚えている番号で探した分を合わせて返す）
  find(kind: WasteKind, name: string, knownIds: string[]): Promise<string[]>;
}

export interface WasteReport {
  key: string;
  present: Record<WasteKind, boolean>;
  removedAt: Record<WasteKind, string | null>;
  allRemovedAt: string | null;
}

export function emptyWaste(env: string): WasteRecord {
  const n = wasteNames(env);
  const r = (k: WasteKind): WasteResource => ({ name: n[k], ids: [], firstSeenAt: null, lastSeenAt: null, removedAt: null, seenAgainAt: null });
  return { version: 1, env, resources: { eip: r('eip'), volume: r('volume'), snapshot: r('snapshot') }, allRemovedAt: null, firstCheckedAt: null, lastCheckedAt: null, checks: 0 };
}

/** 見張りは5分ごと。最後に見た回から消えた回までこれより空いたら、消えた時刻（5分の枠）を決められない（採点の wasteCell と同じ値） */
export const WASTE_MAX_GAP_MS = 8 * 60_000;

const isTime = (v: unknown): v is string | null => v === null || (typeof v === 'string' && Number.isFinite(Date.parse(v)));

// 記録を読む。無い＝空から。形が違う＝壊れている（呼ぶ側は置かない）
export function parseWaste(raw: string | null, env: string): { rec: WasteRecord; broken: boolean } {
  if (raw === null) return { rec: emptyWaste(env), broken: false };
  try {
    const v = JSON.parse(raw) as WasteRecord;
    if (v?.version !== 1 || v.env !== env || !v.resources) throw new Error();
    for (const k of WASTE_KINDS) {
      const x = v.resources[k];
      if (!x || !Array.isArray(x.ids) || !x.ids.every((i) => typeof i === 'string')) throw new Error();
      if (![x.firstSeenAt, x.lastSeenAt, x.removedAt, x.seenAgainAt].every(isTime)) throw new Error();
      if (x.removals !== undefined && !(Array.isArray(x.removals) && x.removals.every((y) => y && typeof y.removedAt === 'string' && typeof y.seenAgainAt === 'string'))) throw new Error();
    }
    if (typeof v.checks !== 'number') throw new Error();
    return { rec: v, broken: false };
  } catch {
    return { rec: emptyWaste(env), broken: true };
  }
}

// 1回分の見え方（kind ごとに今ある番号）から、次の記録を作る（前の記録は変えない）
export function updateWaste(prev: WasteRecord, found: Record<WasteKind, string[]>, now: Date): WasteRecord {
  const at = now.toISOString();
  const r: WasteRecord = structuredClone(prev);
  for (const k of WASTE_KINDS) {
    const x = r.resources[k];
    const ids = found[k];
    if (ids.length > 0) {
      x.ids = [...new Set([...x.ids, ...ids])].sort();
      x.firstSeenAt ??= at;
      x.lastSeenAt = at;
      if (x.removedAt !== null) {
        // また見えた＝消えた時刻を取り消す（次に無かった回で取り直す）
        x.removals = [...(x.removals ?? []), { removedAt: x.removedAt, seenAgainAt: at }];
        x.removedAt = null;
        x.seenAgainAt = at;
      }
    } else if (x.firstSeenAt !== null && x.removedAt === null) {
      x.removedAt = at;
    }
  }
  const rs = WASTE_KINDS.map((k) => r.resources[k].removedAt);
  r.allRemovedAt = rs.every((x) => x !== null) ? rs.reduce((a, b) => (Date.parse(b!) > Date.parse(a!) ? b : a))! : null;
  r.firstCheckedAt ??= at;
  r.lastCheckedAt = at;
  r.checks += 1;
  return r;
}

export async function wasteOnce(o: { env: string; now: Date; log?: (m: string) => void }, io: WasteIo): Promise<WasteReport> {
  const key = `${o.env}/waste.json`;
  const raw = await io.get(key); // 読めない（AWS の失敗）は投げる＝置かない
  const { rec: prev, broken } = parseWaste(raw, o.env);
  if (broken) throw new Error('waste.json が壊れている（上書きしない。人が直す。docs/watch.md 15.）');
  const found = {} as Record<WasteKind, string[]>;
  await Promise.all(WASTE_KINDS.map(async (k) => { found[k] = await io.find(k, prev.resources[k].name, prev.resources[k].ids); }));
  const next = updateWaste(prev, found, o.now);
  await io.put(key, JSON.stringify(next));
  const present = Object.fromEntries(WASTE_KINDS.map((k) => [k, found[k].length > 0])) as Record<WasteKind, boolean>;
  const removedAt = Object.fromEntries(WASTE_KINDS.map((k) => [k, next.resources[k].removedAt])) as Record<WasteKind, string | null>;
  for (const k of WASTE_KINDS) {
    if (prev.resources[k].removedAt === null && next.resources[k].removedAt !== null) o.log?.(`むだ ${WASTE_LABEL[k]}（${next.resources[k].name}）が消えた（${next.resources[k].removedAt}）`);
    if (prev.resources[k].removedAt !== null && next.resources[k].removedAt === null) o.log?.(`むだ ${WASTE_LABEL[k]}（${next.resources[k].name}）がまた見えた（消えた時刻 ${prev.resources[k].removedAt} を取り消した）`);
  }
  return { key, present, removedAt, allRemovedAt: next.allRemovedAt };
}
