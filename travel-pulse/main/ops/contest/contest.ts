// 大会用の需要・配信の手元試験。予約・取消を送るコマンドは手元の開発 API 専用。本番は AWS 中央ランナーが行う。
// 使い方は ops/contest/README.md
//   node contest.ts gen       （判定の施設 POCKESTAY の3施設は除く＝X8）--base URL --seed N --count N --stay-from YYYY-MM-DD [--stay-to YYYY-MM-DD（既定 2027-03-22・含まない。これより後は止める＝判定の宿泊日 F7）] --contest-end YYYY-MM-DD [--cancel-rate 0.1] [--check]
//                             [--sale-per-item N [--sale-from ISO] [--sale-to ISO]] --out 需要.jsonl
//   node contest.ts run       --config 設定.json --team local --base http://127.0.0.1:8080 --demands 需要.jsonl --run-id ID
//   node contest.ts reconcile --config 設定.json --team local --base http://127.0.0.1:8080 --demands 需要.jsonl --run-id ID [--keep-late] [--respect-timed-windows]
//   node contest.ts tally     --ledger-dir 台帳のフォルダ [--include-check]
//   node contest.ts ctl       --config 設定.json --team team2 --state run|pause|stop|abort
import { parseArgs } from 'node:util';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { apiIdentity, CANCEL_BUDGET_PER_MIN, checkWindows, demandsHash, reserveCancelPace, fetchHotels, fetchSale, generateDemands, isLoopback, JUDGE_HOTELS, JUDGE_STAY_FIRST, readLedger, reconcile, runDemands, tally, type Demand, type RunConfig, type Window } from './contest-lib.ts';

const { positionals, values: o } = parseArgs({
  allowPositionals: true,
  options: {
    base: { type: 'string' },
    seed: { type: 'string' },
    count: { type: 'string' },
    'stay-from': { type: 'string' },
    'stay-to': { type: 'string' },
    'contest-end': { type: 'string' },
    'cancel-rate': { type: 'string', default: '0.1' },
    check: { type: 'boolean', default: false },
    'sale-per-item': { type: 'string', default: '0' },
    'sale-from': { type: 'string' },
    'sale-to': { type: 'string' },
    out: { type: 'string' },
    config: { type: 'string' },
    team: { type: 'string' },
    demands: { type: 'string' },
    'run-id': { type: 'string' },
    'keep-late': { type: 'boolean', default: false },
    'respect-timed-windows': { type: 'boolean', default: false },
    'ledger-dir': { type: 'string' },
    'include-check': { type: 'boolean', default: false },
    state: { type: 'string' },
    'allow-remote': { type: 'boolean', default: false },
  },
});

function fail(msg: string): never {
  console.error(`✗ ${msg}`);
  process.exit(2);
}
const need = (k: keyof typeof o) => (o[k] as string | undefined) ?? fail(`--${k} が必要`);

// 設定（運営が書く。メンテの時刻・採点対象かどうか・速さ・台帳と操作の印の置き場）
interface FileConfig {
  contest: string;
  scoring: boolean;
  purpose?: 'production' | 'rehearsal' | 'test';
  delivery?: { source: 'local' | 'aws-snapshot' };
  ratePerSec: number;
  maxInFlight: number;
  timeoutSec: number;
  maintenance: Window[];
  cancelPerMin?: number; // 取り消しを送る速さの上限（毎分）。API の取り消しの回数制限より少なく。既定 18
  ledgerDir: string;
  controlDir: string;
}
function loadConfig(): FileConfig {
  const f = need('config');
  let c: FileConfig;
  try {
    c = JSON.parse(readFileSync(f, 'utf8')) as FileConfig;
  } catch (e) {
    fail(`設定を読めない（${f}）: ${(e as Error).message}`);
  }
  if (!c || typeof c !== 'object' || Array.isArray(c)) fail('設定は JSON オブジェクト');
  if (c.purpose !== undefined && !['production', 'rehearsal', 'test'].includes(c.purpose)) fail('設定の purpose は production / rehearsal / test');
  if (c.delivery !== undefined && c.delivery?.source !== 'local' && c.delivery?.source !== 'aws-snapshot') {
    fail('設定の delivery.source は local / aws-snapshot');
  }
  // 台帳と操作の印の置き場は、設定ファイルのある場所から数える（どこで実行しても同じ場所を指す）
  for (const k of ['ledgerDir', 'controlDir'] as const) {
    if (typeof c[k] !== 'string' || !c[k]) fail(`設定の ${k} が無い`);
    c[k] = resolve(dirname(f), c[k]);
  }
  if (!/^[A-Za-z0-9-]{1,40}$/.test(c.contest ?? '')) fail('設定の contest は英数字とハイフン（40文字まで）');
  if (typeof c.scoring !== 'boolean') fail('設定の scoring は true（採点用）か false（確認用）');
  for (const k of ['ratePerSec', 'maxInFlight', 'timeoutSec'] as const) if (!(Number(c[k]) > 0)) fail(`設定の ${k} は正の数`);
  if (c.cancelPerMin !== undefined && !(Number(c.cancelPerMin) > 0 && Number(c.cancelPerMin) <= CANCEL_BUDGET_PER_MIN)) fail(`設定の cancelPerMin は ${CANCEL_BUDGET_PER_MIN} 以下の正の数`);
  // 確認用は採点用と同時に同じチームへ流す使い方なので、取り消しの速さの上限を2本で分け合う（足して API の上限の毎分20件を超えない。12/6 GPT の指摘）。
  // 既定（18）のまま採点用と並べると合わせて 36 になるので、確認用は値を書かせる。合計は起動のときにも確かめる（reserveCancelPace。12/7 GPT の再レビュー）
  if (c.scoring === false && c.cancelPerMin === undefined) fail('確認用（scoring false）は cancelPerMin を書く（採点用と同時に流すなら、2本の合計を 18 以下に。例：採点用 12・確認用 6）');
  if (!Array.isArray(c.maintenance)) fail('設定の maintenance は [{"from":"12:00","to":"15:00"}] の形（無いなら []）');
  try {
    checkWindows(c.maintenance);
  } catch (e) {
    fail((e as Error).message);
  }
  return c;
}
const team = () => {
  const t = need('team');
  if (!/^team[1-6]$|^local$/.test(t)) fail('--team は team1〜team6（手元の試しは local）');
  return t;
};
function baseUrl(forLocalDelivery = false): string {
  const u = new URL(need('base'));
  if (u.protocol !== 'http:' && u.protocol !== 'https:') fail('--base は HTTP(S) の URL');
  if (!isLoopback(u.origin)) {
    if (forLocalDelivery) fail('手元から予約・取消を送れるのはローカル開発 API だけです。本番の配信・照合は AWS 中央ランナーを使用してください');
    if (!o['allow-remote']) fail(`手元以外（${u.host}）へは --allow-remote を付けたときだけ`);
  }
  return u.origin;
}
// 需要の一覧と、その中身のハッシュ（台帳の各行に書き、別の一覧で再開・照合するのを止める）
function readDemands(f: string): { demands: Demand[]; hash: string } {
  const text = readFileSync(f, 'utf8');
  const demands = text
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Demand);
  return { demands, hash: demandsHash(text) };
}

async function prepareLocalDelivery(): Promise<{ demands: Demand[]; rc: RunConfig }> {
  const c = loadConfig();
  if (c.purpose === 'production' || c.delivery?.source === 'aws-snapshot') {
    fail('この設定の配信・照合は AWS 中央ランナー専用です');
  }
  const base = baseUrl(true);
  const t = team();
  const runId = need('run-id');
  if (!/^[A-Za-z0-9._-]{1,60}$/.test(runId)) fail('--run-id は英数字と . _ -');
  const { demands, hash } = readDemands(need('demands'));
  // 入口が localhost でも、トンネル先が配備済み API なら予約・取消を送らない。
  const apiId = await apiIdentity(base);
  if (!apiId.startsWith('host:loopback:')) fail('開発用の API ではありません。本番の配信・照合は AWS 中央ランナーを使用してください');
  mkdirSync(c.ledgerDir, { recursive: true });
  mkdirSync(c.controlDir, { recursive: true });
  const rc: RunConfig = {
    contest: c.contest,
    team: t,
    base,
    runId,
    scoring: c.scoring,
    ratePerSec: Number(c.ratePerSec),
    maxInFlight: Number(c.maxInFlight),
    timeoutMs: Number(c.timeoutSec) * 1000,
    maintenance: c.maintenance,
    cancelPerMin: c.cancelPerMin === undefined ? undefined : Number(c.cancelPerMin),
    controlFile: join(c.controlDir, `${t}.json`),
    ledgerFile: join(c.ledgerDir, `${c.contest}-${t}.jsonl`),
    demandsHash: hash,
    apiId, // 台帳に宛先の印を残し、同じ台帳を別の API へ使い回さない。
    log: (s) => console.log(`${new Date().toISOString()} [${t}] ${s}`),
  };
  return { demands, rc };
}

// Ctrl+C・停止の合図でも exit を通す（台帳の「動いている」印を外すため）
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => process.exit(130));

const cmd = positionals[0];
try {
  if (cmd === 'gen') {
    const hotels = await fetchHotels(baseUrl(), 10_000);
    // タイムセールの需要：対象（部屋・宿泊日）と期間（日本時間の期間の文字 period）は /api/sale から読む。期間は --sale-from／--sale-to（時差付きの ISO）で上書きできる（予行で今すぐ流す 等）
    const perItem = Number(o['sale-per-item']);
    if (!(Number.isInteger(perItem) && perItem >= 0)) fail('--sale-per-item は 0 以上の整数');
    let sale;
    if (perItem > 0) {
      const s = await fetchSale(baseUrl());
      sale = { items: s.items, perItem, from: o['sale-from'] ?? s.from, to: o['sale-to'] ?? s.to };
      console.log(`タイムセール ${s.code}：対象 ${s.items.length} 件 × ${perItem} 件・${sale.from}〜${sale.to}`);
    }
    const ds = generateDemands(hotels, {
      seed: Number(need('seed')),
      count: Number(need('count')),
      stayFrom: need('stay-from'),
      stayTo: o['stay-to'] ?? JUDGE_STAY_FIRST,
      contestEnd: need('contest-end'),
      cancelRate: Number(o['cancel-rate']),
      prefix: o.check ? 'K' : 'D',
      sale,
    });
    writeFileSync(need('out'), ds.map((d) => JSON.stringify(d)).join('\n') + '\n');
    console.log(`判定の施設（${JUDGE_HOTELS.join('・')}）には送らない（X8。全チームにこの1つのファイルを配る）`);
    console.log(`需要 ${ds.length} 件（予約 ${ds.filter((d) => d.kind === 'book').length}・取り消し ${ds.filter((d) => d.kind === 'cancel').length}・うちセール ${ds.filter((d) => d.campaignCode).length}）→ ${o.out}`);
  } else if (cmd === 'run') {
    const { demands, rc } = await prepareLocalDelivery();
    reserveCancelPace(rc.base, rc.team, rc.cancelPerMin ?? CANCEL_BUDGET_PER_MIN, { id: rc.apiId }); // 抜けるときに消える。枠は宛先の API の印でも数える
    const r = await runDemands(demands, rc);
    console.log(`終わり：${r.exit}（この回に送った需要 ${r.sent} 件）`);
    process.exit(r.exit === 'aborted' ? 3 : 0);
  } else if (cmd === 'reconcile') {
    const { demands, rc } = await prepareLocalDelivery();
    reserveCancelPace(rc.base, rc.team, rc.cancelPerMin ?? CANCEL_BUDGET_PER_MIN, { id: rc.apiId });
    const r = await reconcile(demands, rc, { keepLate: o['keep-late'], retryExpiredTimedBooking: !o['respect-timed-windows'] });
    console.log(`照合した需要 ${r.checked} 件`);
  } else if (cmd === 'tally') {
    const dir = need('ledger-dir');
    const entries = readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .flatMap((f) => readLedger(join(dir, f), (w) => console.error(`注意：${w}`)));
    const rows = tally(entries, { includeCheck: o['include-check'] });
    console.table(
      rows.map((r) => ({
        大会: r.contest,
        チーム: r.team,
        需要: r.demands,
        すぐ確定の売上: r.salesOnTime,
        隠れ確定の売上: r.salesHidden,
        今できて残した: r.salesLateKept,
      今できて取り消し待ち: r.salesLatePending,
      見分けられない: r.salesAmbiguous,
        取り消し: r.refunds,
        うちセール: `${r.salesSale}（${r.saleCount} 件）`,
        営業回ごと: Object.entries(r.byRun).map(([k, v]) => `${k}:${v.onTime}+${v.hidden}`).join(' '),
        内訳: Object.entries(r.counts).map(([k, v]) => `${k}:${v}`).join(' '),
      })),
    );
    console.log(JSON.stringify(rows));
  } else if (cmd === 'ctl') {
    const c = loadConfig();
    const s = need('state');
    if (!['run', 'pause', 'stop', 'abort'].includes(s)) fail('--state は run | pause | stop | abort');
    mkdirSync(c.controlDir, { recursive: true });
    const f = join(c.controlDir, `${team()}.json`);
    writeFileSync(`${f}.tmp`, JSON.stringify({ state: s, at: new Date().toISOString() }));
    renameSync(`${f}.tmp`, f); // 書きかけを読ませない
    console.log(`${team()} を ${s} にした`);
  } else fail('gen | run | reconcile | tally | ctl のどれか');
} catch (e) {
  // 想定した止め方（台帳の取り違え・印・日付の誤り 等）は1行で。中身の行は出さない
  fail((e as Error).message);
}
