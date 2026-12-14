// まとめての採点（運営専用）。入口は ops/score-all.sh。手順と考え方は docs/scoring-runbook.md（小鷹さん向けの1枚）・docs/contest-overview.md 4-2.
//   node ops/score/score-all.ts <team1〜6|all> [--resume <回>] [--only 項目,…] [--wait] [--start-now]
//   node ops/score/score-all.ts <team1〜6> --resume <回> --force-redo 項目,… --reason <理由>   決まったますを人が名指しで流し直す（理由と前の値を残す）
//   node ops/score/score-all.ts all --rehearsal <schedule.json> [--wait] [--resume <回>]  正本の全組予行。正式確定不可
//   node ops/score/score-all.ts confirm <回> --by <名前> --approval <承認.json> [--accept-skip]
//     競技順位、参考記録、全証跡の保全を区別する。全組の保全を確認したときだけ従来の期間制限を解除する。
// 流れ（12/10 決定・GPT ⑬）：始める条件＝決めた時刻（ops/contest/schedule.json の scoreAt）を過ぎた かつ 負荷配信の最後の夜の時間帯が閉じた かつ 前の段が終わった
//   1 締め：負荷配信を止め（stop。送りかけは終わらせる）、照合し、最後の台帳を写して保存。時間内に締められないチームは、そのチームの売上のますだけ判定不能
//   2 証拠：判定のデータを作る前に、読むだけで集める（売上の集計・セールの判定・ログの量と個人情報・むだの残り・警報の数・DLQ の数〔診断だけ〕）
//   3 判定：チームごとに1つずつ（チームどうしは並べて流す）。集計が落ち着いてから（落ち着かなければ集計を読む判定だけ判定不能＝GPT ⑮。0 でないまま変わらず処理のキューに残っていれば「集計が止まっている」で同じく判定不能＝GPT ⑯）。流し直すのは一時の判定不能だけ（後片付けが済んでいるとき）。
//     ログイン・時刻の枠・後片付けの失敗はくり返さない
//   4 ますを1つ決めるたびに、項目ごとの JSON と表（ops/.out/score/<回>/table.md・table.json）を書き直す。途中で止まっても --resume で
//     まだ決まっていない項目だけを流す。判定は終了コードではなく結果の JSON を読む（run-checks の 1＝不合格・3＝判定不能・4＝後片付けの失敗）
//   決まったます（合格・不合格・値）は --only で名指ししても流し直さない（GPT ⑭-2）。流すのは無いますと判定不能のますだけ。
//     どうしても流し直すときは --force-redo（1チームだけ・--reason 必須。前のますは items/<チーム>/_history/ に写し、新しいますの redo に理由と前の値を残す）
//   AWS のログイン（運営の SSO）は、流し始める前と、AWS を読む段（証拠）の前にチームごとに確かめる（GPT ⑭-1）。切れていればそのチームの証拠を読まず
//     （読めないを判定不能として書かない）、AWS の要らない判定は続け、最後に表へ「中断」と書いて終了コード 5。ログインし直して --resume で続きから
//   AWS の確かめ・証拠の読み取りの待ち時間は score-all.json の timeouts（12/11 予行：重い PC では aws 1回の起動に 24〜65 秒、login に 5分49秒かかった）。
//     時間切れは「ログインしていない」と分けて出す（ログインは切れていないかもしれない＝PC の負荷を下げるか timeouts を上げて --resume）。時間切れも証拠を判定不能として書かない
//   画面の判定（SCREEN_JUDGES）を流すなら、始める前に playwright-core が見つかるか確かめ、無ければ何もせずに止める（全部が判定不能になるのを防ぐ）
// 終了コード：0＝全部決まった 3＝判定不能のますがある 4＝後片付けが残っている 5＝AWS を読めていない（ログイン切れ・時間切れ） 2＝使い方・始める条件・playwright-core が無い 1＝道具の失敗
// 試験のための差し替え（ops/test/score-all.test.ts）：TP_SCORE_DIR（記録の置き場）・SCORE_CONTEST・SCORE_JUDGE（node で動かすスクリプト）・SCORE_EVIDENCE（bash で動かすスクリプト）・
//   SCORE_CONFIG・SCORE_SCHEDULE・SCORE_LOGIN_DIR・SCORE_POLL_MS・SCORE_RETRY_WAIT_MS・SCORE_NOW（今の時刻 ISO）・SCORE_PW_FROM（playwright-core を探し始める場所。既定 ops/judge/ui.ts）
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { jstText, loadSchedule, SCHEDULE_FILE, spans, where } from './schedule.ts';
import { verifyCommonAssessment, type CommonAssessment } from './reference-confirmation.ts';
import { deliveryScope, isFullRehearsal, fileSha256, prepareReconciliation, sha256, verifySnapshots } from './aws-snapshot.ts';
import { evaluateReadiness } from './readiness.ts';
import { addScores, assessSales, encodeScore, fixedFactors, loadOfficialRules, verifyOfficialRules,
  type Day, type OfficialPaths, type OfficialRules } from './official-sales.ts';
import { dailySalesResults, SALES_TEAMS, SALES_RESULT_FILENAME, writeSalesResult, type DailySalesResult } from './sales-report.ts';
import { CONTEST_TIME } from '../watch/src/schedule.ts';
import { roster, resolveTeamRoster } from '../contest/team-roster.mjs';
import { completeGrid, isReference } from './ranking.ts';
import { aggregationSkipCell, aggregationState, AGGREGATION_JUDGES, SCREEN_JUDGES, alarmsCell, type Cell, EVIDENCE_ITEMS, judgeCell, piiCells, render, saleVerdictCell, salesCell, type Scoring, type TallyRow, undecided, wasteCell, wasteIdArgs } from './score-lib.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const CONTEST = process.env.SCORE_CONTEST ?? path.join(ROOT, 'ops/contest/contest.ts');
const JUDGE = process.env.SCORE_JUDGE ?? path.join(ROOT, 'ops/judge/run-checks.ts');
const EVIDENCE = process.env.SCORE_EVIDENCE ?? path.join(ROOT, 'ops/score/evidence.sh');
const POLL_MS = Number(process.env.SCORE_POLL_MS ?? 5000);
const nowMs = () => (process.env.SCORE_NOW ? Date.parse(process.env.SCORE_NOW) : Date.now());
const iso = () => new Date().toISOString();
/**
 * AWS を読めない（証拠を読まずに止める。読めないを判定不能として書かない）。
 * kind：login＝ログインしていない（切れた）・timeout＝時間切れ（ログインは切れていないかもしれない。重い PC で aws の起動が遅い）
 */
type AwsKind = 'login' | 'timeout';
class AwsUnavailable extends Error {
  readonly kind: AwsKind;
  constructor(kind: AwsKind, msg: string) { super(msg); this.kind = kind; }
}

interface Config {
  teams?: string[]; // ローカル模擬試験の部分構成のみ
  delivery: { config: string; demands: string; closeTimeoutMin: number; source?: 'local' | 'aws-snapshot';
    officialDemands?: string; catalog?: string; factor?: string };
  judges: string[];
  retry: { max: number; waitMin: number };
  aggregation: { stableSec: number; maxWaitMin: number };
  sale: { start: string; end: string }; // タイムセールの決まった期間（見張りの watch.sale_start・sale_end と同じ。この期間の判定だけを使う）
  scoring: Scoring;
  timeouts?: { loginSec?: number; evidenceSec?: number };
}

function die(msg: string, code = 2): never { console.error(`✗ ${msg}`); process.exit(code); }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function run(cmd: string, args: string[], opts: { timeoutMs?: number } = {}): Promise<{ code: number | null; out: string; err: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd: ROOT, env: process.env, windowsHide: true });
    let out = '';
    let err = '';
    let done = false;
    const finish = (r: { code: number | null; out: string; err: string; timedOut: boolean }) => { if (done) return; done = true; if (t) clearTimeout(t); resolve(r); };
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    // 時間切れは止めてすぐ返す（bash の子の aws が出力をつかんだまま残ると close が来ない＝Windows で待ち続けない）
    const t = opts.timeoutMs ? setTimeout(() => { p.kill(); p.stdout.destroy(); p.stderr.destroy(); finish({ code: null, out, err, timedOut: true }); }, opts.timeoutMs) : null;
    p.on('error', (e) => finish({ code: null, out, err: err + String(e), timedOut: false }));
    p.on('close', (code) => finish({ code, out, err, timedOut: false }));
  });
}
const node = (script: string, args: string[], o?: { timeoutMs?: number }) => run(process.execPath, [script, ...args], o);

// ---------- 引数 ----------
const argv = process.argv.slice(2);
const flag = (k: string) => argv.includes(k);
const opt = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const cfgFile = process.env.SCORE_CONFIG ?? path.join(ROOT, 'ops/score/score-all.json');
const cfgBytes = readFileSync(cfgFile);
const cfg = JSON.parse(cfgBytes.toString('utf8')) as Config;
const deliveryConfig = path.resolve(ROOT, cfg.delivery.config);
const demandsFile = path.resolve(ROOT, cfg.delivery.demands);
const awsDelivery = cfg.delivery.source === 'aws-snapshot';
const fixedSales = cfg.scoring.salesMode === 'fixed-slots';
const rehearsalSched = opt('--rehearsal');
const schedulePath = rehearsalSched ?? process.env.SCORE_SCHEDULE ?? SCHEDULE_FILE;
const phase = rehearsalSched === undefined ? 'production' : 'rehearsal';
const selected = awsDelivery ? [...roster.executionTeams] : cfg.teams ?? [...roster.executionTeams];
if (!selected.length || new Set(selected).size !== selected.length ||
    selected.some((team) => !roster.executionTeams.some((id) => team === id)) ||
    (awsDelivery && cfg.teams !== undefined && (!Array.isArray(cfg.teams) ||
      [...cfg.teams].sort().join(',') !== selected.join(',')))) die('採点対象が正本の実行チームと一致しません');
if (cfg.delivery.source !== undefined && !['local', 'aws-snapshot'].includes(cfg.delivery.source)) {
  die('delivery.source は local または aws-snapshot を指定してください');
}
// AWS の待ち時間（秒）。重い PC では aws 1回の起動に 24〜65 秒かかる（12/11 予行）。login は 1チームで aws を3回（運営の sts・チームの sts・アカウント名）
const sec = (v: unknown, def: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : def);
const LOGIN_SEC = sec(cfg.timeouts?.loginSec, 900);
const EVIDENCE_SEC = sec(cfg.timeouts?.evidenceSec, 1800);
const evidence = (what: string, team: string, ...more: string[]) => run('bash', [EVIDENCE, what, team, ...more], { timeoutMs: (what === 'login' ? LOGIN_SEC : EVIDENCE_SEC) * 1000 });
const TIMEOUT_HELP = 'ほかのアプリを閉じて PC の負荷を下げる（aws 1回の速さ：time aws sts get-caller-identity --profile techcon）か、ops/score/score-all.json の timeouts を上げる（docs/scoring-runbook.md「前の晩にすること」）';
// 予行（--rehearsal <schedule.json>）は記録の置き場を分ける（本番の表・確定の印・contest-status の「最後の採点」に混ぜない）
const OFFICIAL_SCORE_DIR = path.join(ROOT, 'ops/.out/score');
const REHEARSAL_ROOT = path.join(ROOT, 'ops/.out/rehearsal');
function within(dir: string, file: string) {
  const relative = path.relative(dir, path.resolve(file));
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}
let SCORE_DIR = process.env.TP_SCORE_DIR ? path.resolve(process.env.TP_SCORE_DIR) : rehearsalSched !== undefined
  ? path.join(ROOT, 'ops/.out/score-rehearsal') : OFFICIAL_SCORE_DIR;
const fleetRehearsal = awsDelivery && phase === 'rehearsal' && isFullRehearsal(contestCfg()?.contest ?? '');
const rehearsalTeams = fleetRehearsal ? roster.executionTeams : roster.referenceTeams;
if (flag('--rehearsal')) {
  const fleetCommand = fleetRehearsal && (argv[0] === 'all' || argv[0] === 'sales-report' || selected.includes(argv[0]!));
  const checkInputs = awsDelivery && (argv[0] === 'freeze-sales-factor' || argv[0] === 'verify-snapshots');
  if (!rehearsalSched || rehearsalSched.startsWith('--') || !argv[0] || (!fleetCommand && !checkInputs && !isReference(argv[0]))) {
    die('参考記録チームに --rehearsal <予行用日程.json> を指定してください');
  }
  if (within(OFFICIAL_SCORE_DIR, SCORE_DIR)) die('予行を正式採点の保存先に書き込めません');
  const cc = contestCfg();
  if (!awsDelivery && [deliveryConfig, cc?.ledgerDir, cc?.controlDir].some(p => p && within(path.join(ROOT, 'ops/.out/contest'), p))) {
    die('予行から正式配信を制御できません');
  }
  if (awsDelivery) {
    if (!fixedSales || !cc || !/^rehearsal-\d{8}-\d{4}$/.test(cc.contest) || process.env.TP_SCORE_DIR) {
      die('AWS 予行には専用の大会IDと固定台帳、独立した採点出力先が必要です');
    }
    const base = path.join(REHEARSAL_ROOT, cc.contest);
    SCORE_DIR = path.join(base, 'reports', 'score');
    for (const input of [cfgFile, schedulePath, deliveryConfig, cc.ledgerDir, cc.controlDir, SCORE_DIR, ...Object.values(officialFiles())]) {
      const relative = path.relative(base, path.resolve(input));
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) die('予行の入力・台帳・制御領域が予行専用ディレクトリ外です');
      for (let cursor = path.resolve(input); cursor !== ROOT; cursor = path.dirname(cursor)) {
        if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) die('予行領域へのリンクは使えません');
        if (cursor === path.dirname(cursor)) die('予行専用の保管場所が不正です');
      }
    }
  }
} else {
  const cc = contestCfg();
  const locations = [cfgFile, schedulePath, deliveryConfig, cc?.ledgerDir, cc?.controlDir, SCORE_DIR, demandsFile,
    cfg.delivery.officialDemands, cfg.delivery.catalog, cfg.delivery.factor];
  if (/^rehearsal-/i.test(cc?.contest ?? '') || locations.some(p => p && within(REHEARSAL_ROOT, p))) {
    die('予行の入出力は --rehearsal を指定した独立採点だけで使用できます');
  }
}

// 判定の戻す記録（ops/.out/judge/<チーム>/restore-pending.json。X9）に残っているもの。読めなければ「残っている」とみなす
const JUDGE_DIR = process.env.SCORE_LOGIN_DIR ?? path.join(ROOT, 'ops/.out/judge');
function pendingRestore(team: string): string[] {
  const f = path.join(JUDGE_DIR, team, 'restore-pending.json');
  if (!existsSync(f)) return [];
  try {
    const v = JSON.parse(readFileSync(f, 'utf8')) as { key?: string }[];
    return Array.isArray(v) ? v.map((e) => `戻せていない：${e.key ?? '?'}（${f}）`) : [`記録の形が違う（${f}）`];
  } catch { return [`記録を読めない（${f}）`]; }
}

interface ScoreApproval extends CommonAssessment {
  approved: boolean;
  approvalId: string;
  configSha256: string;
  snapshotIndexSha256: string;
  scheduleSourceSha256: string;
  scoreAt?: string;
  contestEnd?: string;
  manifestSha256?: string;
  catalogSha256?: string;
  factorSha256?: string;
  acceptedSkips?: { team: string; item: string }[];
}

function officialFiles(): OfficialPaths {
  const { officialDemands, catalog, factor } = cfg.delivery;
  if (!officialDemands || !catalog || !factor) throw new Error('正式需要マニフェスト・カタログ・固定係数のパスが必要です');
  return { demands: demandsFile, officialDemands: path.resolve(ROOT, officialDemands),
    catalog: path.resolve(ROOT, catalog), factor: path.resolve(ROOT, factor) };
}

function officialSchedule(schedule: ReturnType<typeof loadSchedule>) {
  resolveTeamRoster(schedule.teamRoster);
  const rounds = spans(schedule);
  if (phase === 'rehearsal') deliveryScope(contestCfg()?.contest ?? '', phase, rehearsalTeams, rounds[0], 1);
  const end = rounds.at(-1)!.end;
  if (rounds.length !== 4 || new Set(schedule.nights).size !== 4 ||
      (phase === 'production' && (schedule.window.from !== '00:00' || schedule.window.to !== '03:00')) ||
      schedule.contestEnd === undefined || Date.parse(schedule.contestEnd) !== end || schedule.scoreAt !== undefined) {
    throw new Error('正式日程は4夜の00:00〜03:00と最終配信枠終了の大会締切を指定してください');
  }
  return { start: rounds[0]!.start, end, rounds };
}

async function verifiedSnapshots(
  schedule: ReturnType<typeof loadSchedule>, teams: readonly string[], rules?: OfficialRules, completedDay: Day = 4,
) {
  const cc = contestCfg();
  if (!cc) throw new Error('負荷配信の設定が無い（' + cfg.delivery.config + '）');
  return verifySnapshots(cc.contest, cc.ledgerDir, demandsFile, schedule, teams, rules && {
    manifestSha256: rules.manifestSha256, catalogSha256: rules.catalogSha256, factorSha256: rules.factorSha256,
    scheduleSourceSha256: await fileSha256(phase === 'rehearsal' ? SCHEDULE_FILE : schedulePath),
    ...(phase === 'rehearsal' && { evaluationScheduleSha256: await fileSha256(schedulePath) }),
  }, completedDay, phase);
}

async function officialTeam(schedule: ReturnType<typeof loadSchedule>, rules: OfficialRules, team: string, completedDay: Day = 4) {
  const cc = contestCfg()!;
  const snapshot = await verifiedSnapshots(schedule, [team], rules, completedDay);
  const source = snapshot.ledgers.get(team)!;
  return assessSales({
    file: path.join(cc.ledgerDir, rules.contest + '-' + team + '.jsonl'), team, rules, completedDay,
    ledgerSha256: source.sha256, apiId: source.apiId, snapshotIndexSha256: snapshot.indexSha256,
    ...snapshot.deployment, phase, retainDetails: false,
  });
}

const salesResultFile = path.join(SCORE_DIR, 'sales-report', SALES_RESULT_FILENAME);

async function publishOfficialSales(schedule: ReturnType<typeof loadSchedule>, completedDay: Day,
  saveCell?: (cell: Cell) => void) {
  officialSchedule(schedule);
  const cc = contestCfg();
  let rules: OfficialRules | undefined;
  try {
    if (cc) rules = await verifyOfficialRules(officialFiles(), schedule, cc.contest);
  } catch (error) {
    console.error('売上の固定設定を検証できません: ' + (error as Error).message);
  }
  const rows: DailySalesResult[] = [];
  const status: Record<string, 'VERIFIED' | 'UNKNOWN'> = {};
  for (const team of phase === 'rehearsal' ? rehearsalTeams : SALES_TEAMS) {
    const evidence = [path.relative(ROOT, phase === 'rehearsal' && cc
      ? path.join(cc.ledgerDir, 'production-import.json') : salesResultFile)];
    const base = { team, item: 'sales', attempts: 1, at: iso(), evidence };
    let result: Awaited<ReturnType<typeof officialTeam>> | undefined;
    if (!rules) {
      saveCell?.({ ...base, status: 'SKIP', reason: '正式需要・カタログ・固定係数が未検証' });
    } else {
      try {
        result = await officialTeam(schedule, rules, team, completedDay);
        evidence.push('snapshot-index-sha256:' + result.snapshotIndexSha256, 'source-ledger-sha256:' + result.ledgerSha256,
          'factor-sha256:' + rules.factorSha256, 'catalog-sha256:' + rules.catalogSha256);
        if (result.status === 'VERIFIED') {
          saveCell?.({ ...base, status: 'VALUE', fixedSales: encodeScore(addScores(result.normalScore, result.saleScore)) });
        } else saveCell?.({ ...base, status: 'SKIP', reason: '未確定の正式取引が ' + result.unknownCount + ' 件あります' });
      } catch (error) {
        console.error(team + ': ' + (error as Error).message);
        saveCell?.({ ...base, status: 'SKIP', reason: 'AWS 固定台帳の証跡を検証できません' });
      }
    }
    rows.push(...dailySalesResults(team, completedDay, result));
    status[team] = result?.status ?? 'UNKNOWN';
  }
  if ((phase === 'production' || fleetRehearsal) && (rules || !existsSync(salesResultFile))) await writeSalesResult(salesResultFile, completedDay, rows, rules);
  return { status, contest: cc?.contest ?? 'UNKNOWN' };
}

const inputArgsOnly = argv.length === 1 || (argv.length === 3 && argv[1] === '--rehearsal');
if (argv[0] === 'freeze-sales-factor') {
  if (!inputArgsOnly || !fixedSales) die('freeze-sales-factor は正式売上の採点設定で使ってください');
  try {
    const cc = contestCfg();
    if (!cc) die('負荷配信の設定を指定してください');
    const schedule = loadSchedule(schedulePath);
    officialSchedule(schedule);
    const rules = await loadOfficialRules(officialFiles(), schedule, cc.contest);
    console.log(JSON.stringify(fixedFactors(rules), null, 2));
  } catch (error) {
    die('正式係数を作成できない: ' + (error as Error).message);
  }
  process.exit(0);
}

async function waitForSnapshotFiles(completedDay: Day, cutoff: number) {
  const cc = contestCfg();
  if (!cc || !/^[A-Za-z0-9-]{1,40}$/.test(cc.contest)) return;
  const expected = ['production-import.json', 'production-snapshot-index.json',
    ...SALES_TEAMS.map((team) => cc.contest + '-' + team + '.jsonl')];
  const ready = () => {
    try {
      if (expected.some((name) => !lstatSync(path.join(cc.ledgerDir, name)).isFile())) return false;
      const receipt = JSON.parse(readFileSync(path.join(cc.ledgerDir, expected[0]!), 'utf8'));
      return Date.parse(receipt.finalCutoffAt) === cutoff && receipt.ledgers?.every((row: { nights?: unknown[] }) =>
        row.nights?.length === completedDay);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error instanceof SyntaxError) return false;
      throw error;
    }
  };
  const deadline = Date.now() + sec(cfg.delivery.closeTimeoutMin, 30) * 60_000;
  while (!ready() && Date.now() < deadline) {
    await sleep(Math.min(Math.max(250, POLL_MS), Math.max(0, deadline - Date.now())));
  }
}

if (argv[0] === 'sales-report') {
  const dayArg = opt('--completed-day');
  const remainder = argv.slice(1).filter((arg, index, all) => arg !== '--wait' && arg !== '--rehearsal' && all[index - 1] !== '--rehearsal' && arg !== '--completed-day' && all[index - 1] !== '--completed-day');
  if (!awsDelivery || !fixedSales || remainder.length ||
      argv.length !== 1 + Number(flag('--wait')) + (dayArg ? 2 : 0) + (fleetRehearsal ? 2 : 0) ||
      (dayArg !== undefined && !/^[1-4]$/.test(dayArg))) {
    die('使い方: ops/score-all.sh sales-report [--completed-day 1〜4] [--wait]');
  }
  try {
    const schedule = loadSchedule(schedulePath);
    const { rounds } = officialSchedule(schedule);
    const completed = rounds.filter((round) => round.end <= nowMs()).length;
    if (fleetRehearsal && dayArg && dayArg !== '1') die('予行は第1夜だけを集計できます');
    const evaluationDay = fleetRehearsal ? 1 : dayArg ? Number(dayArg) as Day : (completed || 1) as Day;
    const cutoff = rounds[evaluationDay - 1]!.end;
    if (!flag('--wait') && nowMs() < cutoff) die('売上集計は対象の夜間配信枠が終了してから実行します');
    while (nowMs() < cutoff) await sleep(Math.min(60_000, cutoff - nowMs()));
    if (flag('--wait')) await waitForSnapshotFiles(evaluationDay, cutoff);
    const result = await publishOfficialSales(schedule, evaluationDay);
    console.log(JSON.stringify({ status: result.status, contest: result.contest, completedDay: evaluationDay }));
    process.exit(Object.values(result.status).every((status) => status === 'VERIFIED') ? 0 : 3);
  } catch (error) {
    die('正式売上レポートを生成できない: ' + (error as Error).message);
  }
}

if (argv[0] === 'verify-snapshots') {
  const rankingOnly = phase === 'production' && fixedSales && argv.length === 2 && argv[1] === '--ranking-only';
  if ((!inputArgsOnly && !rankingOnly) || !awsDelivery) die('verify-snapshots は AWS 固定台帳の採点設定で使ってください');
  try {
    const schedule = loadSchedule(schedulePath);
    if (fixedSales) officialSchedule(schedule);
    const cc = contestCfg();
    const rules = fixedSales && cc ? await verifyOfficialRules(officialFiles(), schedule, cc.contest) : undefined;
    const snapshot = phase === 'rehearsal'
      ? await verifiedSnapshots(schedule, rehearsalTeams, rules, 1)
      : await verifiedSnapshots(schedule, rankingOnly ? roster.rankingTeams : selected, rules);
    console.log(JSON.stringify({ status: 'verified', snapshotIndexSha256: snapshot.indexSha256,
      teams: [...snapshot.ledgers.keys()],
      ...(fixedSales && phase === 'production' && { proofSha256: await fileSha256(snapshot.proofFile),
        evidenceRefs: [...snapshot.ledgers.values()].flatMap(source => source.nights.map(night => night.runId + '.manifest.json')) }),
    }));
  } catch (error) {
    die('AWS の固定台帳を検証できない（' + (error as Error).message + '）');
  }
  process.exit(0);
}

if (argv[0] === 'confirm') {
  const id = argv[1];
  const by = opt('--by');
  if (!id || !/^[0-9]{8}-[0-9]{4}$/.test(id) || !by || !/^[^\s]{1,20}$/.test(by)) die('使い方: ops/score-all.sh confirm <回（YYYYMMDD-HHMM）> --by <名前（空白なし）> [--approval <採点承認.json>] [--accept-skip]');
  for (let i = 2; i < argv.length; i++) {
    const key = argv[i];
    if (key === '--accept-skip') continue;
    if ((key === '--by' || key === '--approval') && argv[i + 1] && !argv[i + 1]!.startsWith('--')) { i++; continue; }
    die('使い方を確認してください。採点確定に使えない引数: ' + key);
  }
  if (SCORE_DIR === OFFICIAL_SCORE_DIR && (!awsDelivery || !fixedSales)) die('正式採点の確定には固定6枠の AWS 台帳が必要です');
  const tj = path.join(SCORE_DIR, id, 'table.json');
  if (!existsSync(tj)) die(`その回の表が無い（${tj}）`);
  const lock = path.join(SCORE_DIR, id, 'score.lock');
  try { writeFileSync(lock, process.pid + ' confirm ' + iso(), { flag: 'wx' }); }
  catch { die('この回の採点または確定が流れている（' + lock + '）'); }
  process.once('exit', () => { try { unlinkSync(lock); } catch { /* 無ければよい */ } });
  const tableBytes = readFileSync(tj);
  const t = JSON.parse(tableBytes.toString('utf8')) as {
    runId?: string; cells: Cell[]; teams: string[]; rehearsal?: boolean; interrupted?: { teams?: string[] };
    phase?: string; fixture?: boolean; validationMode?: string; officialResultEligible?: boolean
  };
  // 予行（--start-now で決めた時刻の前に始めた回）では確定しない（大会中の初期化の止めが外れてしまう。12/10 レビュー）
  if (t.rehearsal !== false || t.fixture === true || t.validationMode === 'fixture' ||
      (t.phase !== undefined && t.phase !== 'production') || t.officialResultEligible === false) die('この回は予行（--start-now で始める時刻の前に流した）か、印の無い古い回。確定できるのは決めた時刻の後に始めた本番の回だけ');
  const items = [...EVIDENCE_ITEMS, ...cfg.judges];
  const approvalPath = opt('--approval');
  let submitted: ScoreApproval | undefined;
  if (awsDelivery && approvalPath) {
    try { submitted = JSON.parse(readFileSync(approvalPath, 'utf8')) as ScoreApproval; }
    catch { die('運営の採点承認を読めません'); }
  }
  const referencePending = submitted?.referenceFailureIsolation !== undefined;
  if (referencePending && (!fixedSales || t.runId !== id || existsSync(path.join(SCORE_DIR, 'FINAL-CONFIRMED')))) {
    die('正式固定売上の未確定回だけが参考組の障害分離の対象です');
  }
  const required: string[] = referencePending ? [...roster.rankingTeams] : selected;
  const requiredCells = t.cells.filter(c => required.includes(c.team));
  const referenceInterrupted = referencePending && Array.isArray(t.interrupted?.teams) &&
    t.interrupted.teams.length > 0 && t.interrupted.teams.every(isReference);
  const missing = required.flatMap((tm) => items.filter((i) => !t.cells.some((c) => c.team === tm && c.item === i)).map((i) => `${tm} ${i}`));
  if (missing.length) die(`まだ決まっていないますがある（${missing.length}。例 ${missing.slice(0, 3).join('・')}）。--resume で流してから`);
  const pend = required.flatMap(pendingRestore);
  if (pend.length) die(`判定の後片付けが残っている（${pend[0]}）。node ops/judge/run-checks.ts <チーム> --restore で戻してから`);
  const skips = requiredCells.filter((c) => c.status === 'SKIP').length;
  const left = requiredCells.filter((c) => c.cleanup?.length).length;
  if (left) die(`後片付けが残っている（${left} ます）。node ops/judge/run-checks.ts <チーム> --restore で戻してから`);
  if (skips && !flag('--accept-skip')) die(`判定不能のますが ${skips} ある。流し直すか、そのまま確定するなら --accept-skip（判定不能のますは採点から外す＝人が決めたこととして）`);
  // 配点が1つでも決まっていなければ確定しない（合計が無いまま確定の印を置くと、大会中の初期化の止めが外れてしまう。GPT ⑯）
  const und = undecided(cfg.scoring, items);
  if (und.length) die(`配点が決まっていない（${und.join('・')}）。ops/score/score-all.json の scoring に人が決めた値を書いてから confirm（null のままでは合計が出ない。docs/scoring-runbook.md）`);
  let approvalRecord: Omit<ScoreApproval, 'approved'> | undefined;
  if (awsDelivery) {
    if (!completeGrid(t.teams, items, t.cells, referencePending)) die('正式採点には全実行チーム・全項目の重複のない表が必要です');
    if (!approvalPath || !submitted) die('正式採点条件が未承認です。運営の採点承認を --approval で指定してください');
    const approval = submitted;
    if (fixedSales && requiredCells.some(c => !Array.isArray(c.evidence) || !c.evidence.length ||
        (c.status !== 'SKIP' && (c.item === 'sales' ? c.status !== 'VALUE' || !c.fixedSales :
          ['logs', 'pii', 'alarms', 'waste'].includes(c.item) ? c.status !== 'VALUE' || !Number.isFinite(c.value) :
          !['PASS', 'FAIL'].includes(c.status))))) die('必要な採点証拠・判定・数値がない項目があります');
    if (approval?.approved !== true || typeof approval.approvalId !== 'string' || !approval.approvalId.trim() ||
        typeof cfg.scoring.salesMode !== 'string' || !cfg.scoring.salesMode.trim()) die('正式採点条件が未承認です');
    const configSha256 = sha256(cfgBytes);
    if (configSha256 !== approval.configSha256) die('承認された採点設定 SHA-256 と一致しません');
    const scheduleSourceSha256 = await fileSha256(schedulePath);
    if (scheduleSourceSha256 !== approval.scheduleSourceSha256) die('承認された日程・チーム定義の SHA-256 と一致しません');
    let snapshot: Awaited<ReturnType<typeof verifiedSnapshots>>;
    let scoringRules: OfficialRules | undefined;
    const schedule = loadSchedule(schedulePath);
    try {
      const window = where(schedule, nowMs());
      if (fixedSales) {
        const { end } = officialSchedule(schedule);
        const cc = contestCfg();
        if (!cc || Date.parse(approval.contestEnd ?? '') !== end ||
            cfg.scoring.weights['sale-verdict'] !== 20) throw new Error('承認された正式締切・売上設定が一致しません');
        const source = JSON.parse(readFileSync(officialFiles().officialDemands, 'utf8'));
        if (source.fixture === true || source.validationMode === 'fixture' ||
            (source.schemaVersion === 2 && source.validationMode !== 'production')) throw new Error('試験用の需要では正式確定できません');
        scoringRules = await verifyOfficialRules(officialFiles(), schedule, cc.contest);
        if (approval.factorSha256 !== scoringRules.factorSha256 || approval.catalogSha256 !== scoringRules.catalogSha256 ||
            approval.manifestSha256 !== scoringRules.manifestSha256) throw new Error('承認された固定需要・カタログ・係数の SHA-256 が一致しません');
      } else if (typeof approval.scoreAt !== 'string' || Date.parse(approval.scoreAt) !== window.scoreAt) {
        throw new Error('承認された最終採点開始時刻と日程設定が一致しません');
      }
      if (!window.finished || nowMs() < window.scoreAt) throw new Error('最終配信または採点開始の時刻に達していません');
      snapshot = await verifiedSnapshots(schedule, required, scoringRules);
      if (scoringRules) verifyCommonAssessment(approval, tableBytes, snapshot, scoringRules);
    } catch (error) {
      die('最終配信と AWS の固定台帳を検証できない（' + (error as Error).message + '）');
    }
    if (snapshot.indexSha256 !== approval.snapshotIndexSha256) die('承認された AWS 台帳の固定索引 SHA-256 と一致しません');
    const linked = required.every((team) => {
      const source = snapshot.ledgers.get(team)!;
      const rows = t.cells.filter((c) => c.team === team && c.item === 'sales');
      return rows.length === 1 && rows[0]!.status === 'VALUE' &&
        rows[0]!.evidence.includes('snapshot-index-sha256:' + snapshot.indexSha256) &&
        rows[0]!.evidence.includes('source-ledger-sha256:' + source.sha256);
    });
    if (!linked) die('採点表の売上証拠が承認された AWS 固定台帳と一致しません。固定台帳から締めを実行してください');
    if (scoringRules) {
      for (const team of required) {
        const result = await officialTeam(schedule, scoringRules, team);
        const stored = t.cells.find((cell) => cell.team === team && cell.item === 'sales')?.fixedSales;
        const points = encodeScore(addScores(result.normalScore, result.saleScore));
        if (result.status !== 'VERIFIED' || stored?.numerator !== points.numerator || stored.denominator !== points.denominator) {
          die('正式売上の固定台帳と確定候補の得点が一致しません: ' + team);
        }
      }
      if (referencePending) {
        const reference = roster.referenceTeams[0]!;
        const cells = t.cells.filter(c => c.team === reference);
        let incomplete = referenceInterrupted || pendingRestore(reference).length > 0 || cells.length !== items.length ||
          cells.some(c => c.status === 'SKIP' || c.cleanup?.length || !c.evidence?.length);
        if (!incomplete) {
          try {
            const result = await officialTeam(schedule, scoringRules, reference);
            const current = encodeScore(addScores(result.normalScore, result.saleScore));
            const stored = cells.find(c => c.item === 'sales')!;
            incomplete = result.status !== 'VERIFIED' || current.numerator !== stored.fixedSales?.numerator ||
              current.denominator !== stored.fixedSales?.denominator ||
              !stored.evidence.includes('source-ledger-sha256:' + result.ledgerSha256) ||
              !stored.evidence.includes('snapshot-index-sha256:' + snapshot.indexSha256);
          } catch { incomplete = true; }
        }
        if (!incomplete) die('参考組の未確定項目がありません。全組で確定してください');
      }
    } else t.cells = t.cells.map((cell) => {
      if (cell.item !== 'sales') return cell;
      const rebuilt = salesCell(cell.team, { contest: '', team: cell.team, ...cell.detail },
        cfg.scoring.salesColumns, cell.evidence, cell.at);
      if (rebuilt.status !== 'VALUE' || typeof rebuilt.value !== 'number' || !Number.isFinite(rebuilt.value)) {
        die('承認された売上の列を採点表の集計内訳から復元できません: ' + cell.team);
      }
      return { ...cell, value: rebuilt.value };
    });
    const accepted = approval.acceptedSkips;
    const unresolved = requiredCells.filter((c) => c.status === 'SKIP' && (
      !flag('--accept-skip') || !Array.isArray(accepted) ||
      !accepted.some((item) => item?.team === c.team && item.item === c.item)
    ));
    const gate = evaluateReadiness({
      scoreRulesApproved: true, scoreConfigVerified: true, finalDeliveryCompleted: true,
      fixedLedgersVerified: linked, scoreBlockingIssuesResolved: (!t.interrupted || referenceInterrupted) && unresolved.length === 0,
    }).scoreConfirmation;
    if (!gate.ready) die('採点確定前の中断・要判断項目が残っています（' + gate.missing.join('、') + '）');
    approvalRecord = {
      approvalId: approval.approvalId, configSha256, scheduleSourceSha256, snapshotIndexSha256: snapshot.indexSha256,
      scoreAt: approval.scoreAt, contestEnd: approval.contestEnd, manifestSha256: approval.manifestSha256,
      catalogSha256: approval.catalogSha256, factorSha256: approval.factorSha256, ...(fixedSales && { phase: approval.phase, commonEvidenceVerified: approval.commonEvidenceVerified,
        commonCleanupPending: approval.commonCleanupPending, deliveryFairnessStatus: approval.deliveryFairnessStatus,
        referenceFailureIsolation: approval.referenceFailureIsolation, evidencePreservation: approval.evidencePreservation }),
      acceptedSkips: requiredCells.filter((cell) => cell.status === 'SKIP')
        .map(({ team, item }) => ({ team, item })),
    };
  }
  // 表を今の配点で書き直してから、全チームに合計があるかを見る（表を作った後に配点を書いても、確定する表は今の配点にそろう）
  const tm = t as unknown as { runId?: string; startedAt?: string; items?: string[]; notes?: Record<string, string[]>; interrupted?: unknown };
  const r = render(referencePending ? requiredCells : t.cells, { runId: id, startedAt: tm.startedAt ?? '', updatedAt: iso(),
    teams: referencePending ? selected : t.teams, items, notes: tm.notes ?? {}, scoring: cfg.scoring, approved: !!approvalRecord, referencePending });
  const totals = (r.json as { totals: Record<string, { value: number | null; why?: string }> }).totals;
  const noTotal = required.filter((tm2) => !Number.isFinite(totals[tm2]?.value));
  if (noTotal.length) die(`合計が出ていないチームがある（${noTotal.map((x) => `${x}${totals[x]?.why ? `：${totals[x]!.why}` : '：表に無い'}`).join(' / ')}）。確定できない`);
  const allEvidencePreserved = fixedSales && approvalRecord?.evidencePreservation?.status === 'PASS';
  const confirmation = {
    runId: id, by, at: iso(), officialRanking: 'OFFICIAL_RANKING_CONFIRMED',
    referenceResult: referencePending ? 'REFERENCE_RESULT_PENDING' : 'REFERENCE_RESULT_CONFIRMED',
    allEvidencePreserved, cleanupAllowed: false,
  };
  const preserveTable = (name: string, bytes: Buffer) => {
    const digest = sha256(bytes);
    const file = path.join(SCORE_DIR, id, name + '-' + digest + '.json');
    if (!existsSync(file)) writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
    if (sha256(readFileSync(file)) !== digest) die('採点表を保存できません');
    return digest;
  };
  if (referencePending || allEvidencePreserved) preserveTable('before-confirm', tableBytes);
  const confirmed = { ...(r.json as object), rehearsal: t.rehearsal, interrupted: tm.interrupted ?? null,
    ...(approvalRecord && { approval: approvalRecord, confirmation }), ...(referencePending && { cells: t.cells }) };
  for (const [f, body] of [['table.md', r.md], ['table.json', JSON.stringify(confirmed, null, 2)]] as const) {
    writeFileSync(path.join(SCORE_DIR, id, `${f}.tmp`), body);
    renameSync(path.join(SCORE_DIR, id, `${f}.tmp`), path.join(SCORE_DIR, id, f));
  }
  mkdirSync(SCORE_DIR, { recursive: true });
  if (approvalRecord) {
    const rankingMark = path.join(SCORE_DIR, 'OFFICIAL_RANKING_CONFIRMED');
    writeFileSync(rankingMark + '.tmp', JSON.stringify({ ...confirmation, approval: approvalRecord,
      tableSha256: preserveTable('confirmed', readFileSync(tj)) }, null, 2));
    renameSync(rankingMark + '.tmp', rankingMark);
    if (referencePending) {
      console.log('参加5組の正式順位を確定。参考記録・競技対象外／判定不能。参考組の証跡を保持し、初期化は解除しません');
      process.exit(0);
    }
    if (fixedSales && !allEvidencePreserved) {
      console.log('正式順位と参考記録を確定。証跡保全の確認までは初期化を解除しません');
      process.exit(0);
    }
  }
  const mark = path.join(SCORE_DIR, 'FINAL-CONFIRMED');
  writeFileSync(`${mark}.tmp`, `確定 ${id} ${by} ${Math.floor(nowMs() / 1000)}\n`);
  renameSync(`${mark}.tmp`, mark);
  console.log(`採点 ${id} を確定した（${by}）。大会期間中の初期化制限が解除されます。DB初期化は別途承認が必要です`);
  process.exit(0);
}

const target = argv[0];
if (!target || !(target === 'all' || roster.executionTeams.some(t => t === target))) die('使い方: ops/score-all.sh <team1〜6|all> [--resume <回>] [--only 項目,…] [--wait] [--start-now] | <チーム> --resume <回> --force-redo 項目,… --reason <理由> | team6 --rehearsal <schedule.json> | confirm <回> --by <名前>');
for (let i = 1; i < argv.length; i++) {
  const a = argv[i]!;
  if (['--resume', '--only', '--force-redo', '--reason', '--rehearsal'].includes(a)) { i++; continue; }
  if (!['--wait', '--start-now'].includes(a)) die(`知らない引数: ${a}`);
}
const teams = target === 'all' ? selected : [target];
const awsSnapshot = awsDelivery;
if (awsSnapshot && flag('--start-now')) die('正式採点は --start-now で前倒しできません');
const allItems = [...EVIDENCE_ITEMS, ...cfg.judges];
const list = (k: string) => (opt(k) ? opt(k)!.split(',').filter(Boolean) : null);
let only = list('--only');
const forceRedo = list('--force-redo');
for (const i of [...(only ?? []), ...(forceRedo ?? [])]) if (!allItems.includes(i)) die(`知らない項目: ${i}（${allItems.join('・')}）`);
const resume = opt('--resume');
if (resume !== undefined && !/^[0-9]{8}-[0-9]{4}$/.test(resume)) die('--resume は回の名前（YYYYMMDD-HHMM）');
const redoReason = opt('--reason')?.trim();
if (forceRedo) {
  // 決まったますを流し直すのは人が名指しで・理由つきで・1チームずつ・続きの回だけ（GPT ⑭-2）
  if (target === 'all') die('--force-redo は1チームだけ（例 ops/score-all.sh team3 --resume <回> --force-redo biz-05 --reason "…"）');
  if (!resume) die('--force-redo は --resume <回> と一緒に（決まったますのある回を名指しする）');
  if (!redoReason || redoReason.startsWith('--') || redoReason.length > 200) die('--force-redo には --reason "<理由（200字まで）>" が要る（表とますに残す）');
  only = [...new Set([...(only ?? []), ...forceRedo])];
} else if (opt('--reason') !== undefined) die('--reason は --force-redo と一緒に使う');

// ---------- 始める条件 ----------
// 決めた時刻（schedule.json の scoreAt）を過ぎた かつ 負荷配信の最後の夜の時間帯が閉じた。値は ops/contest/schedule.json の1か所だけ（仮・要決定）
let sched!: ReturnType<typeof loadSchedule>;
try { sched = loadSchedule(rehearsalSched ?? schedulePath); if (fixedSales && awsSnapshot) officialSchedule(sched); } catch (e) { die(`夜の時間帯の設定（ops/contest/schedule.json）を読めない：${(e as Error).message}`); }
const start = awsSnapshot && phase === 'rehearsal' ? spans(sched)[0]!.end : Math.max(where(sched, 0).scoreAt, where(sched, 0).lastEnd);
if (awsSnapshot && resume && nowMs() < start) die('配信枠の終了前は採点を再開できません');

// ---------- AWS のログイン（運営の SSO）を確かめる ----------
// evidence.sh login <チーム>：運営アカウントとそのチームのアカウントに今入れるか（sts。何も変えない）。null＝入れる。
// 時間切れ（timeout）は「ログインしていない」と分ける（12/11 予行：重い PC で login が 120 秒を超え、ログインしているのに「ログインしていない」と出た）
async function loginProblem(team: string): Promise<{ kind: AwsKind; why: string } | null> {
  const r = await evidence('login', team);
  if (r.code === 0) return null;
  if (r.timedOut) return { kind: 'timeout', why: `AWS の確かめが ${LOGIN_SEC} 秒で終わらない（時間切れ。ログインしていないとは限らない）` };
  return { kind: 'login', why: ((r.err || r.out).trim().split('\n').pop() ?? '').slice(0, 160) || `終了コード ${r.code}` };
}
const LOGIN_HELP = 'aws sso login --profile techcon（docs/scoring-runbook.md「前の晩にすること」）';
// 流し始める前（--wait なら待ち始める前＝人がいる時）に確かめる。切れていれば何もせずに止める（朝まで気づかないのを防ぐ）
async function preflight() {
  const res = await Promise.all(teams.map(async (t) => [t, await loginProblem(t)] as const));
  // 参考組だけのログイン障害は各組の証拠収集で再判定し、未取得分を中断として残す。
  if (fixedSales && awsDelivery && phase === 'production' && target === 'all' &&
      res.every(([team, error]) => !error || isReference(team))) return;
  const of = (k: AwsKind) => res.filter(([, w]) => w?.kind === k).map(([t, w]) => `${t}: ${w!.why}`).join(' / ');
  const msgs: string[] = [];
  if (of('login')) msgs.push(`AWS にログインしていない（${of('login')}）。${LOGIN_HELP} の後にもう一度`);
  if (of('timeout')) msgs.push(`AWS の確かめが時間切れ（${of('timeout')}）。${TIMEOUT_HELP} の後にもう一度`);
  if (msgs.length) die(msgs.join('\n✗ '), 5);
}
// 画面の判定を流すなら playwright-core が要る（ops/judge/ui.ts が NODE_PATH から読む）。無ければ8問が全部判定不能になるので、始める前に止める（12/11 予行）
const screenIds = cfg.judges.filter((id) => SCREEN_JUDGES.includes(id) && (!only || only.includes(id)));
if (screenIds.length) {
  try { createRequire(process.env.SCORE_PW_FROM ?? path.join(ROOT, 'ops/judge/ui.ts')).resolve('playwright-core'); } catch {
    die(`画面の判定（${screenIds.join('・')}）に要る playwright-core が見つからない（NODE_PATH=${process.env.NODE_PATH || '（なし）'}）。このまま流すと全部が判定不能になるので、何もせずに止めた。\n` +
      '  Git Bash で入れてから同じコマンドをもう一度（docs/scoring-runbook.md「前の晩にすること」）：\n' +
      '    npm install --prefix "$HOME/tp-judge" playwright-core\n' +
      '    export NODE_PATH="$(cygpath -w "$HOME/tp-judge/node_modules")"', 2);
  }
}
let waited = false;
if (!resume && !flag('--start-now') && nowMs() < start) {
  const w = where(sched, nowMs());
  const why = `始める時刻（${jstText(start)}）の前${w.finished ? '' : `（負荷配信の夜の時間帯がまだ残っている。最後は ${jstText(w.lastEnd)} に閉じる）`}`;
  if (!flag('--wait')) die(`まだ${why}。時刻まで待つなら --wait、予行で今すぐなら --start-now`);
  await preflight();
  console.log(`${why}。時刻まで待つ（AWS のログインは今は有効。始める時と証拠を読む前にもう一度確かめる）`);
  while (nowMs() < start) await sleep(Math.min(60_000, start - nowMs()));
  waited = true;
}
// 待った後（人がいない 4:00）は止めない：締め・判定は AWS を使わないので進め、証拠の段の前の確かめで切れていれば証拠だけ残して終了コード 5
if (!waited) await preflight();

const jst = new Date(nowMs() + 9 * 3600_000).toISOString();
const runId = resume ?? `${jst.slice(0, 4)}${jst.slice(5, 7)}${jst.slice(8, 10)}-${jst.slice(11, 13)}${jst.slice(14, 16)}`;
const RUN = path.join(SCORE_DIR, runId);
if (resume && !existsSync(RUN)) die(`その回が無い（${RUN}）`);
if (!resume && existsSync(RUN)) die(`同じ名前の回がもうある（${RUN}）。続きなら --resume ${runId}`);
mkdirSync(RUN, { recursive: true });

// 同じ回を2つ同時に流さない
const LOCK = path.join(RUN, 'score.lock');
try { writeFileSync(LOCK, `${process.pid} ${iso()}`, { flag: 'wx' }); } catch { die(`この回の採点が流れている（${LOCK}）。止まっているなら消してから --resume`); }
const release = () => { try { unlinkSync(LOCK); } catch { /* 無ければよい */ } };
process.once('exit', release);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => process.exit(130));

// ---------- ますの読み書き・表 ----------
const itemFile = (team: string, item: string) => path.join(RUN, 'items', team, `${item}.json`);
// 段ごとの記録は表（table.json）に残し、--resume のときに読み戻す
const notes: Record<string, string[]> = existsSync(path.join(RUN, 'table.json')) ? ((JSON.parse(readFileSync(path.join(RUN, 'table.json'), 'utf8')) as { notes?: Record<string, string[]> }).notes ?? {}) : {};
const note = (team: string, msg: string) => { (notes[team] ??= []).push(msg); console.log(`[${team}] ${msg}`); };
let toolFailed = false; // この流れの中の道具の失敗（前の回の記録は数えない）
function cellsNow(): Cell[] {
  const out: Cell[] = [];
  const dir = path.join(RUN, 'items');
  if (!existsSync(dir)) return out;
  for (const t of readdirSync(dir)) for (const f of readdirSync(path.join(dir, t)).filter((x) => x.endsWith('.json') && !x.startsWith('_'))) out.push(JSON.parse(readFileSync(path.join(dir, t, f), 'utf8')) as Cell);
  return out;
}
const prevMeta = existsSync(path.join(RUN, 'table.json')) ? (JSON.parse(readFileSync(path.join(RUN, 'table.json'), 'utf8')) as { startedAt: string; rehearsal?: boolean }) : null;
if (prevMeta && rehearsalSched !== undefined && prevMeta.rehearsal !== true) die('正式採点の回を予行から再開できません');
const startedAt = prevMeta?.startedAt ?? iso();
// 予行の印：決めた時刻の前に --start-now で始めた回（続きから流しても変わらない）。予行の回は確定できない
const rehearsal = prevMeta ? prevMeta.rehearsal !== false : rehearsalSched !== undefined || nowMs() < start;
// この流れで AWS のログインが切れたチーム（証拠を読んでいない）。表に「中断」と書き、終了コード 5
const loginLost: { team: string; kind: AwsKind; msg: string }[] = [];
const lostText = (k: AwsKind) => loginLost.filter((l) => l.kind === k).map((l) => `${l.team}: ${l.msg}`).join(' / ');
/** 中断の理由（ログイン切れと時間切れを分けて書く） */
function lostReason(): string {
  return [lostText('login') && `AWS のログインが切れた（${lostText('login')}）`, lostText('timeout') && `AWS の読み取りが時間切れ（${lostText('timeout')}。ログインは切れていないかもしれない）`].filter(Boolean).join('・');
}
const lostHelp = () => [lostText('login') && LOGIN_HELP, lostText('timeout') && TIMEOUT_HELP].filter(Boolean).join('・');
function writeTable() {
  const allTeams = [...new Set([...cellsNow().map((c) => c.team), ...teams])].sort();
  const r = render(cellsNow(), { runId, startedAt, updatedAt: iso(), teams: allTeams, items: allItems, notes, scoring: cfg.scoring });
  let md = rehearsal ? r.md.replace(/^# (.*)$/m, '# $1【予行：確定できない】') : r.md;
  const interrupted = loginLost.length ? { at: iso(), teams: [...new Set(loginLost.map(l => l.team))], reason: lostReason(), resume: `${lostHelp()} → ops/score-all.sh ${target} --resume ${runId}` } : null;
  if (interrupted) md = md.replace(/^(# .*)$/m, `$1\n\n> **中断：${interrupted.reason}。この表は途中（決まっていないますは空のまま＝合計は暫定）。${interrupted.resume} で続きから**`);
  for (const [f, body] of [['table.md', md], ['table.json', JSON.stringify({ ...(r.json as object), rehearsal, interrupted }, null, 2)]] as const) {
    writeFileSync(path.join(RUN, `${f}.tmp`), body);
    renameSync(path.join(RUN, `${f}.tmp`), path.join(RUN, f));
  }
  return r;
}
function put(c: Cell) {
  mkdirSync(path.dirname(itemFile(c.team, c.item)), { recursive: true });
  const prev = readCell(c.team, c.item);
  if (prev && decidedCell(prev)) {
    // 決まったますを置き換えるのは --force-redo で名指ししたときだけ（todo で止めているので、ここに来たら道具の誤り）
    if (!forceRedo?.includes(c.item)) throw new Error(`決まったます ${c.team} ${c.item} を置き換えようとした（--force-redo なし）`);
    const hist = path.join(RUN, 'items', c.team, '_history');
    mkdirSync(hist, { recursive: true });
    writeFileSync(path.join(hist, `${c.item}-${iso().replace(/[:.]/g, '')}.json`), JSON.stringify(prev, null, 2));
    c.redo = { reason: redoReason!, at: iso(), previous: { status: prev.status, value: prev.value, at: prev.at } };
    note(c.team, `${c.item} を人の名指しで流し直した（前 ${prev.status}${prev.value !== undefined && prev.value !== null ? ' ' + prev.value : ''}・理由：${redoReason}）`);
  }
  writeFileSync(itemFile(c.team, c.item) + '.tmp', JSON.stringify(c, null, 2));
  renameSync(itemFile(c.team, c.item) + '.tmp', itemFile(c.team, c.item));
  writeTable();
  console.log(`[${c.team}] ${c.item}: ${c.status}${c.value !== undefined && c.value !== null ? ' ' + c.value : ''}${c.reason ? '（' + c.reason + '）' : ''}`);
}
function readCell(team: string, item: string): Cell | null {
  try { return JSON.parse(readFileSync(itemFile(team, item), 'utf8')) as Cell; } catch { return null; }
}
/** 決まったます＝合格・不合格・値。判定不能（SKIP）は決まっていない */
const decidedCell = (c: Cell | null) => !!c && c.status !== 'SKIP';
/**
 * この項目を流すか。--force-redo で名指し → 流す。--only で名指し → 無いか判定不能なら流す（決まったますは流さない）。
 * 名指しなし → まだ無いますだけ（判定不能のますは --only で名指ししたときだけ流し直す）
 */
const todo = (team: string, item: string) => {
  if (forceRedo?.includes(item)) return true;
  if (only) return only.includes(item) && !decidedCell(readCell(team, item));
  return !existsSync(itemFile(team, item));
};
// 決まったますを --only で名指ししたら、流さないことを知らせる（黙って飛ばさない）
if (only) for (const t of teams) for (const i of only) {
  const c = readCell(t, i);
  if (!forceRedo?.includes(i) && decidedCell(c)) console.log(`[${t}] ${i} は決まっている（${c!.status}${c!.value !== undefined && c!.value !== null ? ' ' + c!.value : ''}）ので流し直さない。どうしても流し直すなら --force-redo ${i} --reason "<理由>"`);
}

// ---------- 1 締め（負荷配信） ----------
interface ContestCfg { contest: string; ledgerDir: string; controlDir: string }
function contestCfg(): ContestCfg | null {
  if (!existsSync(deliveryConfig)) return null;
  const c = JSON.parse(readFileSync(deliveryConfig, 'utf8')) as ContestCfg;
  return { contest: c.contest, ledgerDir: path.resolve(path.dirname(deliveryConfig), c.ledgerDir), controlDir: path.resolve(path.dirname(deliveryConfig), c.controlDir) };
}
function loginBase(team: string): string | null {
  try { return (JSON.parse(readFileSync(path.join(process.env.SCORE_LOGIN_DIR ?? path.join(ROOT, 'ops/.out/judge'), team, 'login.json'), 'utf8')) as { base?: string }).base ?? null; } catch { return null; }
}

async function stopAll(ts: string[]) {
  if (awsSnapshot) return; // 中央配信の開始・停止は AWS 側で扱う。
  const cc = contestCfg();
  if (!cc) return;
  for (const t of ts) {
    if (!todo(t, 'sales')) continue;
    const r = await node(CONTEST, ['ctl', '--config', path.resolve(ROOT, cfg.delivery.config), '--team', t, '--state', 'stop']);
    note(t, r.code === 0 ? '負荷配信に止める印（stop）を置いた' : `負荷配信に止める印を置けない（${(r.err || r.out).trim().slice(0, 120)}）`);
  }
}

async function close(team: string, deadline: number) {
  if (!todo(team, 'sales')) return;
  const at = iso();
  const skip = (reason: string, evidence: string[] = []) => put({ team, item: 'sales', status: 'SKIP', reason, evidence, attempts: 1, at });
  const cc = contestCfg();
  if (!cc) return skip(`負荷配信の設定が無い（${cfg.delivery.config}）。採点は負荷配信を動かしている機械で流す`);
  let ledger = path.join(cc.ledgerDir, cc.contest + '-' + team + '.jsonl');
  if (!existsSync(ledger)) return skip('台帳が無い（' + ledger + '）');
  let configPath = deliveryConfig;
  let ledgerDirectory = cc.ledgerDir;
  const fixedEvidence: string[] = [];
  if (awsSnapshot) {
    try {
      if (!where(sched, nowMs()).finished) throw new Error('最終配信枠が閉じていません');
      const snapshot = await verifiedSnapshots(sched, [team]);
      const work = await prepareReconciliation(deliveryConfig, cc.contest, cc.ledgerDir, team, snapshot);
      ledger = work.ledger;
      configPath = work.config;
      ledgerDirectory = work.directory;
      fixedEvidence.push(path.relative(ROOT, snapshot.proofFile), work.objectRef,
        'snapshot-index-sha256:' + snapshot.indexSha256, 'source-ledger-sha256:' + work.sourceSha256);
    } catch (error) {
      return skip('AWS の固定台帳を照合できない（' + (error as Error).message + '）', [ledger]);
    }
  } else {
    // 予行は送りかけが終わって配信が抜けるまで待つ。
    while (existsSync(ledger + '.lock')) {
      if (Date.now() > deadline) return skip('時間内に締められない（' + cfg.delivery.closeTimeoutMin + '分たっても負荷配信が止まらない：' + ledger + '.lock）', [ledger]);
      await sleep(POLL_MS);
    }
  }
  const base = loginBase(team);
  if (!base) return skip('照合の宛先（ops/.out/judge/' + team + '/login.json の base）が無い', [ledger]);
  const reconcile = ['reconcile', '--config', configPath, '--team', team, '--base', base, '--demands', demandsFile,
    '--run-id', 'close-' + runId + '-' + process.pid, '--allow-remote'];
  if (awsSnapshot) reconcile.push('--respect-timed-windows');
  const rec = await node(CONTEST, reconcile, { timeoutMs: Math.max(60_000, deadline - Date.now()) });
  if (rec.code !== 0) return skip('照合が失敗・時間切れ（終了コード ' + rec.code + '：' + (rec.err || rec.out).trim().split('\n').pop()?.slice(0, 120) + '）', [ledger]);
  const ta = await node(CONTEST, ['tally', '--ledger-dir', ledgerDirectory]);
  let rows: TallyRow[] = [];
  try { rows = JSON.parse(ta.out.trim().split('\n').pop() ?? '[]') as TallyRow[]; } catch { return skip('集計（tally）の出力を読めない', [ledger]); }
  // 最後の台帳を写して残す（指紋つき）
  const saved = path.join(RUN, 'ledger', path.basename(ledger));
  mkdirSync(path.dirname(saved), { recursive: true });
  copyFileSync(ledger, saved);
  const sha = (await fileSha256(saved)).slice(0, 16);
  put(salesCell(team, rows.find((r) => r.contest === cc.contest && r.team === team), cfg.scoring.salesColumns, [path.relative(ROOT, saved), `sha256:${sha}`, ...fixedEvidence], at));
}

// ---------- 2 証拠（読むだけ） ----------
async function collect(team: string): Promise<string | null> {
  const at = iso();
  const before = await loginProblem(team);
  if (before) throw new AwsUnavailable(before.kind, before.why);
  const read = async (what: string, ...more: string[]) => {
    const r = await evidence(what, team, ...more);
    // 時間切れは判定不能として書かずに止める（重い PC で読み終わらないだけ＝PC の負荷を下げるか timeouts を上げて --resume）
    if (r.timedOut) throw new AwsUnavailable('timeout', `証拠 ${what} の読み取りが ${EVIDENCE_SEC} 秒で終わらない（時間切れ）`);
    if (r.code !== 0 && r.code !== 3) {
      // 読めないのがログイン切れなら、判定不能として書かずに止める（ログインし直して --resume で読み直す）
      const lost = await loginProblem(team);
      if (lost) throw new AwsUnavailable(lost.kind, lost.why);
    }
    return r.code === 0 ? { out: r.out, err: null } : r.code === 3 ? { out: null, err: null } : { out: null, err: (r.err || `終了コード ${r.code}`).trim().slice(0, 120) };
  };
  if (todo(team, 'sale-verdict')) { const r = await read('sale-verdict'); put(saleVerdictCell(team, `s3://travel-pulse-watch-…/${team}/sale-verdicts.json`, r.out, r.err, at, cfg.sale)); }
  if (todo(team, 'logs') || todo(team, 'pii')) { const r = await read('pii'); for (const c of piiCells(team, `s3://travel-pulse-watch-…/${team}/pii/`, r.out, r.err, at, CONTEST_TIME.p3)) if (todo(team, c.item)) put(c); }
  // むだ：今の残りの数（チームのアカウント）と、見張りが残した消えた時刻（運営の S3 の waste.json）を合わせる（12/12。消した早さの順位）。
  // 記録を先に読み、見張りが覚えた番号でも今もあるかを数える（GPT 3回目①：札を外しただけ・同じ名前の別の資源を見分ける。食い違えば判定不能）
  if (todo(team, 'waste')) { const t = await read('waste-times'); const ids = t.err ? null : wasteIdArgs(t.out); const r = await read('waste', ...(ids ?? [])); put(wasteCell(team, r.out, r.err, at, { raw: t.out, err: t.err })); }
  if (todo(team, 'alarms')) { const r = await read('alarms'); put(alarmsCell(team, r.out, r.err, at)); }
  // DLQ の数は診断だけ（biz-10 の判定には使わない＝X10）
  const d = await read('dlq');
  const dlq = d.out !== null ? `キューの退避先（DLQ）に ${d.out.trim()} 件（診断だけ）` : `DLQ の数を読めない（${d.err ?? '記録なし'}）`;
  mkdirSync(path.join(RUN, 'items', team), { recursive: true });
  writeFileSync(path.join(RUN, 'items', team, '_dlq.json'), JSON.stringify({ at, text: dlq }));
  return dlq;
}

/**
 * 処理のキュー（tp-<環境>-events）にまだあるメッセージの数（evidence.sh queue。読むだけ）。数・読めない理由（文字）・AWS を読めない（ログイン切れ・時間切れ）のどれか。
 * ログイン切れ・時間切れは判定不能として書かずに中断する（collect と同じ扱い）
 */
async function readQueue(team: string): Promise<{ queue: number; dlq: number } | string | AwsUnavailable> {
  const r = await evidence('queue', team);
  if (r.timedOut) return new AwsUnavailable('timeout', `処理のキューの読み取りが ${EVIDENCE_SEC} 秒で終わらない（時間切れ）`);
  // 「処理のキュー DLQ」の2つの数（GPT 3回目②。DLQ の数が無い・読めないは「読めない」＝落ち着いたとしない）
  const m = /^(\d+)\s+(\d+)$/.exec(r.out.trim());
  if (r.code === 0 && m) return { queue: Number(m[1]), dlq: Number(m[2]) };
  const lost = await loginProblem(team);
  if (lost) return new AwsUnavailable(lost.kind, lost.why);
  return `処理のキュー・DLQ の数を読めない：${(r.err || r.out || `終了コード ${r.code}`).trim().split('\n').pop()?.slice(0, 120) ?? ''}`;
}
/** 処理のキュー・DLQ を読む回数と間（GPT 3回目②：SQS の数は近似値なので、一度空に見えただけで落ち着いたとしない） */
const QUEUE_READS = 3;
const QUEUE_GAP_MS = Number(process.env.SCORE_QUEUE_GAP_MS ?? 30_000);

// ---------- 3 判定 ----------
async function judges(team: string, dlq: string | null) {
  const ids = cfg.judges.filter((id) => todo(team, id));
  if (!ids.length) return;
  // 集計が落ち着くまで待つ（負荷配信を止めた後の処理待ち。X8「落ち着いてから流す」）。時間切れ・読めないときは、集計を読む判定
  // （AGGREGATION_JUDGES）を流さずに判定不能（理由つき）にし、ほかの判定は流す（GPT ⑮。前は落ち着かないまま全部を流していた）。
  // 「落ち着いた」は未処理の数が stableSec 変わらないこと（0 は求めない：DLQ に落ちたイベントは未処理のまま残る。X10 で「DLQ が1件でもあれば判定不能」を採らなかったのと同じ理由）。
  // ただし 0 でないまま変わらない（終了コード 5）ときは、worker が止まっていても同じに見える（GPT ⑯：未処理 7 件・worker 停止を「落ち着いた」としていた）。
  // アプリの未処理の数（pendingEvents）は DLQ・処理しない種類・処理待ちを分けない（app/api/src/admin.ts）ので、処理のキュー（tp-<環境>-events）の数を
  // 運営の SSO で読んで分ける（aggregationState）：キューに残っている＝集計が止まっている（判定不能）。GPT 3回目②：キューと DLQ を QUEUE_READS 回読んで
  // 続けて空・未処理を読み直しても同じ・未処理 ≦ DLQ のときだけ落ち着いた（説明できない差は判定不能）
  const aggIds = ids.filter((x) => AGGREGATION_JUDGES.includes(x));
  const st = await node(JUDGE, [team, '--wait-stable', String(cfg.aggregation.stableSec), String(cfg.aggregation.maxWaitMin)], { timeoutMs: (cfg.aggregation.maxWaitMin + 5) * 60_000 });
  const last = st.out.trim().split('\n').pop() ?? '';
  let stWhy: string | null = null;
  let kind: 'unstable' | 'stalled' | 'unexplained' = 'unstable';
  let defer = false; // AWS を読めない（ログイン切れ・時間切れ）：集計を読む判定のますは空のまま（--resume で流す。読めないを判定不能として書かない）
  if (st.code === 0) note(team, `集計が落ち着いた（${last}）`);
  else if (st.code === 5) {
    const pending = Number(/未処理 (\d+) 件/.exec(last)?.[1] ?? NaN);
    // GPT 3回目②：処理のキューと DLQ を間を空けて QUEUE_READS 回読み（読めない・キューに残っているが分かったらそこで止める）、
    // キューが続けて空なら未処理の数をもう一度読んで変わっていないかを確かめ、未処理が DLQ の数で説明できるときだけ落ち着いたとする
    const reads: { queue: number | null; dlq: number | null }[] = [];
    let unread: string | null = null;
    let lostQ: AwsUnavailable | null = null;
    for (let i = 0; i < QUEUE_READS && Number.isInteger(pending); i++) {
      if (i > 0) await sleep(QUEUE_GAP_MS);
      const q = await readQueue(team);
      if (q instanceof AwsUnavailable) { lostQ = q; break; }
      if (typeof q === 'string') { unread = q; reads.push({ queue: null, dlq: null }); break; }
      reads.push(q);
      if (q.queue > 0) break;
    }
    let pendingAfter: number | null = pending;
    if (!lostQ && Number.isInteger(pending) && reads.length === QUEUE_READS && reads.every((r) => r.queue === 0)) {
      const again = await node(JUDGE, [team, '--wait-stable', String(cfg.aggregation.stableSec), String(cfg.aggregation.maxWaitMin)], { timeoutMs: (cfg.aggregation.maxWaitMin + 5) * 60_000 });
      const l2 = again.out.trim().split('\n').pop() ?? '';
      const n2 = Number(/未処理 (\d+) 件/.exec(l2)?.[1] ?? NaN);
      pendingAfter = again.code === 0 ? 0 : again.code === 5 && Number.isInteger(n2) ? n2 : null;
    }
    if (lostQ) {
      defer = true;
      loginLost.push({ team, kind: lostQ.kind, msg: lostQ.message });
      note(team, `${last}。worker が止まっているかを処理のキューの数で確かめられない（${lostQ.message}）。集計を読む判定（${aggIds.join('・') || 'なし'}）は流さずに空のまま（${lostQ.kind === 'login' ? LOGIN_HELP : TIMEOUT_HELP} → --resume ${runId} で続きから）、ほかは流す`);
    } else {
      const s = aggregationState(Number.isInteger(pending) ? pending : -1, reads, pendingAfter);
      if (!Number.isInteger(pending)) { stWhy = `集計の未処理の数を読めない（${last.slice(0, 80)}）`; }
      else if (!s.settled) { stWhy = s.why + (unread ? `（${unread}）` : ''); kind = s.kind === 'stalled' ? 'stalled' : s.kind === 'unexplained' ? 'unexplained' : 'unstable'; }
      note(team, stWhy === null ? `集計が落ち着いた（${s.why}${dlq ? `・${dlq}` : ''}）` : `${stWhy}${dlq ? `・${dlq}` : ''}。集計を読む判定（${aggIds.join('・') || 'なし'}）は流さずに判定不能、ほかは流す`);
    }
  } else {
    stWhy = `終了コード ${st.code ?? '時間切れ'}：${(st.err || st.out).trim().split('\n').pop()?.slice(0, 120) ?? ''}`;
    note(team, `集計が落ち着かない（${stWhy}）。集計を読む判定（${aggIds.join('・') || 'なし'}）は流さずに判定不能、ほかは流す`);
  }
  for (const id of ids) {
    if (defer && AGGREGATION_JUDGES.includes(id)) continue;
    if (stWhy !== null && AGGREGATION_JUDGES.includes(id)) { put(aggregationSkipCell(team, id, stWhy, runId, iso(), kind)); continue; }
    // 結果の JSON は回の中で通し番号（--resume で流し直しても前の結果を消さない）。流し直しの上限はこの流れの中で数える
    const rawDir = path.join(RUN, 'raw', team);
    // 通し番号は数えた印（<項目>.seq）に残す（結果を残さずに落ちた回も番号を使う＝次の回が同じ名前を使い回さない）
    const seqFile = path.join(rawDir, `${id}.seq`);
    let seq = existsSync(seqFile) ? Number(readFileSync(seqFile, 'utf8')) || 0 : 0;
    let attempt = 0;
    for (;;) {
      attempt++;
      seq++;
      const out = path.join(rawDir, `${id}-${seq}.json`);
      mkdirSync(path.dirname(out), { recursive: true });
      writeFileSync(seqFile, String(seq));
      const pendBefore = new Set(pendingRestore(team));
      const r = await node(JUDGE, [team, '--only', id, '--out', out], { timeoutMs: 30 * 60_000 });
      const raw = existsSync(out) ? readFileSync(out, 'utf8') : null;
      const { cell, retry } = judgeCell(team, id, path.relative(ROOT, out), raw, r.code, attempt, iso());
      if (id === 'biz-10' && dlq) cell.diagnostics = [dlq];
      // 判定が結果を残さずに止まった・例外で抜けたときも、戻す記録が残っていれば「手で戻すもの」にして流し直さない
      const pend = pendingRestore(team).filter((x) => !pendBefore.has(x));
      let again = retry;
      if (pend.length) { cell.cleanup = [...new Set([...(cell.cleanup ?? []), ...pend])]; again = false; }
      if (cell.status === 'SKIP' && again && attempt <= cfg.retry.max) {
        note(team, `${id} 判定不能（${cell.reason ?? ''}）。${cfg.retry.waitMin}分あけて流し直す（${attempt}/${cfg.retry.max}）`);
        await sleep(Number(process.env.SCORE_RETRY_WAIT_MS ?? cfg.retry.waitMin * 60_000));
        continue;
      }
      put(cell);
      break;
    }
  }
}

// ---------- 流す ----------
writeTable();
console.log(`採点 ${runId}（${teams.join('・')}）→ ${path.relative(ROOT, path.join(RUN, 'table.md'))}`);
const closeDeadline = Date.now() + cfg.delivery.closeTimeoutMin * 60_000; // 待ち時間は実の時計で数える（SCORE_NOW は始める条件だけ）
await stopAll(teams); // 全チームを同じ時に止める（止める時刻の差で売上が変わらないように）
await Promise.all(teams.map(async (t) => {
  try {
    if (!(fixedSales && awsSnapshot)) await close(t, closeDeadline);
    let dlq: string | null = null;
    try {
      dlq = await collect(t);
    } catch (e) {
      if (!(e instanceof AwsUnavailable)) throw e;
      // 証拠だけ止める（判定は AWS を使わない＝続ける）。読んでいない証拠のますは空のまま（--resume で読む）
      loginLost.push({ team: t, kind: e.kind, msg: e.message });
      note(t, e.kind === 'login'
        ? `AWS のログインが切れて証拠を読めない（${e.message}）。証拠のますは空のまま。${LOGIN_HELP} → --resume ${runId} で続きから`
        : `AWS の読み取りが時間切れで証拠を読めない（${e.message}。ログインは切れていないかもしれない）。証拠のますは空のまま。${TIMEOUT_HELP} → --resume ${runId} で続きから`);
    }
    await judges(t, dlq);
  } catch (e) {
    toolFailed = true;
    note(t, `道具の失敗：${(e as Error).message}（--resume ${runId} で続きから）`);
  }
}));
if (fixedSales && awsSnapshot && (only === null || only.includes('sales') || only.includes('sale-verdict'))) {
  await publishOfficialSales(sched, phase === 'rehearsal' ? 1 : 4, (cell) => {
    if (teams.includes(cell.team) && todo(cell.team, 'sales')) put(cell);
  });
}
const fin = writeTable();
console.log(`表: ${path.relative(ROOT, path.join(RUN, 'table.md'))}（判定不能 ${fin.skips}・後片付けの残り ${fin.cleanups}）`);
if (lostText('login')) console.error(`✗ 中断：AWS のログインが切れて証拠を読めていない（${lostText('login')}）。${LOGIN_HELP} → ops/score-all.sh ${target} --resume ${runId}`);
if (lostText('timeout')) console.error(`✗ 中断：AWS の読み取りが時間切れで証拠を読めていない（${lostText('timeout')}。ログインは切れていないかもしれない）。${TIMEOUT_HELP} → ops/score-all.sh ${target} --resume ${runId}`);
process.exit(fin.cleanups ? 4 : loginLost.length ? 5 : fin.skips ? 3 : toolFailed ? 1 : 0);
