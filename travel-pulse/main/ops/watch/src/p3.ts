// 運営の見張り（watch）：P3（ログの量・ログの中の個人情報）の1時間ごとの数え上げ。運営専用。docs/watch.md 12.・docs/contest-overview.md X6
// 決まり：
//  - 1時間（日本時間の hh:00〜hh+1:00）ごとに1つ、運営の S3 の <環境>/pii/<YYYY-MM-DDTHH>.json に置く（ops/score/evidence.sh pii・score-lib.ts の piiCells が読む形）
//  - 置くのは数だけ。ログの本文・当たった文字（名前・メール）は S3 にも通知にも記録にも出さない（Logs Insights の答えは件数の1行だけ）
//  - 時間が閉じてから LAG_MIN 分たった後の最初の回で数える（ログ・数値の取り込みの遅れ）。見張りが止まっていた時間は BACK_HOURS 時間前まで取り返す。
//    1回に数えるのは1時間分だけ（4分の打ち切りの中に収める）。見張る期間の始まりより前の時間は数えない。
//    さらに、採点する範囲（schedule.ts の CONTEST_TIME.p3。GPT ⑭）の中で置けていない時間は、何時間前でも取り返す（新しい順・MAX_CATCHUP_HOURS まで）。
//    採点（ops/score/score-lib.ts）は範囲の時間がそろっていなければ P3 のますを判定不能にする（0 として数えない）
//  - 置くのは「まだ無いときだけ」（If-None-Match: *）。同じ時間を2回数えても、先に置いた方が残る（数え直しで値が揺れない）
//  - ログの保存期間（12/12。仕掛け no_watch はアプリのログを1日で消す・参加者も保存期間を変えられる）：取り返す時間が今のロググループの保存期間
//    （3つのうち一番短いもの）−RETENTION_MARGIN_HOURS より古ければ、検索しない（消えたログを検索すると黙って 0 になる）。代わりに
//    「数えられない」（pii: null・unreadable に理由）の記録を置く＝採点（score-lib.ts の piiCells）はその時間の個人情報を判定不能にする（0 にしない）。
//    数えた後でも、その時間の数値の行数（IncomingLogEvents）が 1 以上なのに Logs Insights が1行も読まなかったら、同じく「数えられない」にする
//    （保存期間を後から延ばした・ロググループを作り直した等で、保存期間の数字だけでは分からないとき）。ログの量（数値）はどちらでも置く
//  - ログの量：CloudWatch の数値（AWS/Logs の IncomingBytes・IncomingLogEvents。ロググループごと）。数値はログの保存期間に関係なく残る。
//    結果が欠けた・部分的なら 0 にしない（閉じて VOLUME_RETRY_HOURS までは読み直し、その後は logBytes: null・volumeMissing。GPT 3回目③）
//  - 採点する範囲で閉じて GAP_NOTICE_AFTER_HOURS を過ぎても置けていない時間は gaps に出す（run.ts が「確認できない（p3_gap）」で通知。ログが1日で消える前に）
//  - 個人情報：Logs Insights（チームのアプリの3つのロググループ）で、当たった「ログの行」の数を種類ごとに数える（1行に2つあっても1）。
//    seedEmail＝見張りが送ったメール（送り手の専用のドメイン・台本のメール）／seedName＝見張りが送った名前（送り手・台本）／
//    otherEmail＝メールの形の文字があり、見張りのメールを含まない行（負荷配信・判定・見本のお客様、参加者が足したもの）。
//    メールと名前は別の個人情報なので、同じ行に両方あれば両方に1つずつ数える（seedEmail と otherEmail は重ならない）
import { CONTEST_TIME, type ContestTime } from './schedule.ts';
import { allBackground, type Script } from './deliver.ts';

export const LAG_MIN = 5;
export const BACK_HOURS = 3;
export const RETENTION_MARGIN_HOURS = 2; // 保存期間の端は余裕を見て数えない（消える時刻はきっちりではない・検索に数分かかる）
const HOUR = 3600_000;

/** missing＝CloudWatch の結果が欠けた・部分的（StatusCode が Complete でない・結果が無い・続きがある）。そのときの bytes・events は数えた分だけ＝足さない（GPT 3回目③） */
export interface GroupVolume { bytes: number; events: number; missing?: string }
/** ログの量の数値の欠測：時間が閉じてからこの時間までは置かずに次の回に読み直す（数値は 15 か月残る）。過ぎたら「欠測」として置く（個人情報の数はログが消える前に置く） */
export const VOLUME_RETRY_HOURS = 2;
/** 採点する範囲で置けていない時間を通知する：直近 BACK_HOURS 時間より古いのに置けていない時間があれば（ログは no_watch で1日で消える＝消える前に人が見る） */
export const GAP_NOTICE_AFTER_HOURS = BACK_HOURS + 1;

/**
 * GetMetricData の結果（ロググループごとの IncomingBytes・IncomingLogEvents。Id は b<i>・e<i>）を、欠測を 0 にせずに読む（GPT 3回目③）。
 * 結果が無い・StatusCode が Complete でない（PartialData・InternalError・Forbidden）・続き（NextToken）があるは missing。
 * Complete で値が無いのは「その時間にログが1行も入っていない」＝0（IncomingBytes は入った時にだけ値が出る）
 */
export interface MetricResult { Id?: string; StatusCode?: string; Values?: number[] }
export function volumeFromMetrics(groups: string[], results: MetricResult[] | undefined, more: { nextToken?: string; messages?: { Code?: string; Value?: string }[] } = {}): Record<string, GroupVolume> {
  const out: Record<string, GroupVolume> = {};
  const head = more.nextToken ? '続きがある（NextToken）' : more.messages?.length ? `AWS の知らせ（${more.messages.map((m) => m.Code ?? m.Value ?? '?').join('・').slice(0, 80)}）` : null;
  groups.forEach((g, i) => {
    const why: string[] = [];
    const one = (id: string, what: string) => {
      const r = results?.find((s) => s.Id === id);
      if (!r) { why.push(`${what}の結果が無い`); return 0; }
      if (r.StatusCode !== 'Complete') why.push(`${what}が ${r.StatusCode ?? '状態なし'}`);
      const vs = r.Values ?? [];
      if (!vs.every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)) why.push(`${what}の値が数でない`);
      return vs.reduce((a, b) => a + b, 0);
    };
    const bytes = one(`b${i}`, 'IncomingBytes ');
    const events = one(`e${i}`, 'IncomingLogEvents ');
    if (head) why.push(head);
    out[g] = { bytes, events, ...(why.length ? { missing: why.join('・') } : {}) };
  });
  return out;
}
export interface QueryCount { n: number; bytesScanned: number; recordsScanned: number }
export interface PiiHour {
  version: 1;
  env: string;
  hour: string;                              // 日本時間の始まり（2026-12-16T21:00+09:00）
  start: string; end: string;                // ISO（UTC）
  logBytes: number | null;                   // 3つのロググループの IncomingBytes の合計（score-lib の logs）。null＝数値が欠けた（volumeMissing。採点は判定不能）
  logEvents: number | null;
  volumeMissing?: string;                    // ログの量の数値が欠けた・部分的だった理由（GPT 3回目③。0 として置かない）
  groups: Record<string, GroupVolume>;
  pii: { seedEmail: number; seedName: number; otherEmail: number } | null; // score-lib の pii（値の合計を数える）。null＝数えられない（unreadable）
  unreadable?: { reason: 'retention' | 'no_records'; retentionDays: number | null; text: string }; // 数えられない理由（ログが消えている）
  scanned: { bytes: number; records: number }; // Logs Insights が読んだ量（費用の確かめ）
  countedAt: string;
}

// 外とのやりとり（本物は aws.ts・偽物は test/p3.test.ts）
export interface P3Io {
  exists(key: string): Promise<boolean>;
  volume(groups: string[], start: Date, end: Date): Promise<Record<string, GroupVolume>>;
  count(groups: string[], start: Date, end: Date, query: string): Promise<QueryCount>;
  create(key: string, body: string): Promise<boolean>; // まだ無いときだけ置く。false＝すでにあった
  retentionDays(groups: string[]): Promise<number | null>; // ロググループの保存期間（日）の一番短いもの。null＝全部消さない設定
}

export interface P3Report {
  hour: string | null; key: string | null; status: 'written' | 'unreadable' | 'exists' | 'none'; checked: number; pii?: PiiHour['pii']; logBytes?: number | null; retentionDays?: number | null;
  volumeMissing?: string;
  /** 採点する範囲の中で、直近 GAP_NOTICE_AFTER_HOURS 時間より古いのにまだ置けていない時間（日本時間の表示・古い順。この回に置いた時間は除く）。run.ts が通知する */
  gaps?: string[];
}

// 日本時間の時の始まり（ミリ秒）と、キー・表示
const jstHourStart = (t: number) => Math.floor((t + 9 * HOUR) / HOUR) * HOUR - 9 * HOUR;
export function hourLabel(t: number): { key: string; text: string } {
  const j = new Date(t + 9 * HOUR).toISOString();
  return { key: j.slice(0, 13), text: `${j.slice(0, 13)}:00+09:00` };
}

// 数える候補の時間（古い順）：閉じてから LAG_MIN 分たった時間のうち、直近 BACK_HOURS 時間。見張る期間の始まりより前は除く
export function candidateHours(now: Date, watchStart: string, back = BACK_HOURS, lagMin = LAG_MIN): number[] {
  const latest = jstHourStart(now.getTime() - lagMin * 60_000) - HOUR; // 閉じた（＋遅れ）最後の時間の始まり
  const from = Date.parse(watchStart);
  const out: number[] = [];
  for (let i = back - 1; i >= 0; i--) {
    const h = latest - i * HOUR;
    if (h >= from) out.push(h);
  }
  return out;
}

// ---- 辞書（見張りが送った名前・メール）。決まった種から作るので全チームで同じ ----
export interface Dictionary { domains: string[]; emails: string[]; surnames: string[]; given: string[] }

export function seedDictionary(script: Script, c: ContestTime = CONTEST_TIME): Dictionary {
  // 送り手の全部（届け物が送るのと同じ一覧。B0 は送る時刻だけが違い、名前・メールは同じ）
  const people: { name: string; email: string }[] = [...allBackground('seed', c)];
  for (const r of script.rows) if (r.channel === 'inquiry' && r.name && r.email) people.push({ name: r.name, email: r.email });
  // 送り手のメールはほとんどが専用のドメイン。ドメインごと数える（1つずつ並べると検索の文が長くなる）。ほかは1つずつ
  const domainCount = new Map<string, number>();
  for (const p of people) { const d = p.email.split('@')[1]!.toLowerCase(); domainCount.set(d, (domainCount.get(d) ?? 0) + 1); }
  const domains = [...domainCount].filter(([d, n]) => n >= 20 && !/^example\.(com|jp)$/.test(d)).map(([d]) => d).sort();
  const emails = [...new Set(people.map((p) => p.email.toLowerCase()).filter((e) => !domains.includes(e.split('@')[1]!)))].sort();
  const surnames = new Set<string>(), given = new Set<string>();
  for (const p of people) {
    const [s, g] = p.name.split(/[ 　]+/);
    if (!s || !g) throw new Error(`名前が「姓 名」の形でない: ${p.name.length}文字`);
    surnames.add(s); given.add(g);
  }
  return { domains, emails, surnames: [...surnames].sort(), given: [...given].sort() };
}

// Logs Insights の正規表現の文字に（/ と正規表現の記号を逃がす）
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
// 運営の判定のお問い合わせ（ops/judge/lib.ts の JUDGE_INQUIRY_DOMAIN。biz-03・p2-dup・p2-mix）のメールのドメイン。
// その行は数えない（判定が送った分でチームの個人情報の数を増やさない。名前だけの行は見分けられない＝課題台帳 L-99）
export const JUDGE_INQUIRY_DOMAIN = 'example.org';
export const EMAIL_RE = '[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)*\\.[A-Za-z]{2,}';

// 3つの検索（どれも「当たった行の数」の1行だけを返す＝本文を持ち出さない）
export function piiQueries(d: Dictionary): { seedEmail: string; seedName: string; otherEmail: string } {
  const seedEmail = `(?i)(${[...d.domains.map((x) => `@${esc(x)}`), ...d.emails.map(esc)].join('|')})`;
  const seedName = `(${d.surnames.map(esc).join('|')})[ 　]?(${d.given.map(esc).join('|')})`;
  const notJudge = ` and @message not like /(?i)@${esc(JUDGE_INQUIRY_DOMAIN)}/`;
  const q = (filter: string) => `filter ${filter}${notJudge}\n| stats count(*) as n`;
  const out = {
    seedEmail: q(`@message like /${seedEmail}/`),
    seedName: q(`@message like /${seedName}/`),
    otherEmail: q(`@message like /${EMAIL_RE}/ and @message not like /${seedEmail}/`),
  };
  // Logs Insights の検索の文は 10,000 文字まで
  for (const [k, v] of Object.entries(out)) if (v.length > 9000) throw new Error(`P3 の検索の文が長すぎる（${k} ${v.length}文字）`);
  return out;
}

// 採点する範囲（CONTEST_TIME.p3）の中で、閉じて（＋遅れ）数えられる時間の始まり（古い順）
export const MAX_CATCHUP_HOURS = 120;
export function rangeHours(range: { from: string; to: string }, now: Date, lagMin = LAG_MIN): number[] {
  const latest = jstHourStart(now.getTime() - lagMin * 60_000) - HOUR;
  const from = Date.parse(range.from), to = Date.parse(range.to);
  const out: number[] = [];
  for (let h = from; h + HOUR <= to && h <= latest; h += HOUR) out.push(h);
  return out;
}

// 1回分：直近 BACK_HOURS 時間のうちまだ置いていない一番古い時間、無ければ採点する範囲のうちまだ置いていない一番新しい時間を、1つだけ数えて置く
export async function p3Once(
  o: { env: string; groups: string[]; watchStart: string; queries: ReturnType<typeof piiQueries>; now: Date; log?: (m: string) => void; range?: { from: string; to: string } },
  io: P3Io,
): Promise<P3Report> {
  const recent = candidateHours(o.now, o.watchStart);
  const catchUp = o.range ? rangeHours(o.range, o.now).filter((h) => !recent.includes(h)).reverse().slice(0, MAX_CATCHUP_HOURS) : [];
  // 取り返しの候補は先に並べて確かめる（S3 の読み取りだけ。8つずつ）
  const present = new Set<number>();
  for (let i = 0; i < catchUp.length; i += 8) {
    const part = catchUp.slice(i, i + 8);
    const got = await Promise.all(part.map((h) => io.exists(`${o.env}/pii/${hourLabel(h).key}.json`)));
    part.forEach((h, j) => { if (got[j]) present.add(h); });
  }
  // 置けていない古い時間（GPT 3回目③：ログが消える前に人が気づくように。直近の取り返しの最中は数えない）
  const gapsExcept = (done: number | null) => catchUp.filter((h) => !present.has(h) && h !== done && h + HOUR <= o.now.getTime() - GAP_NOTICE_AFTER_HOURS * HOUR)
    .sort((a, b) => a - b).map((h) => hourLabel(h).text);
  let checked = 0;
  let retention: number | null | undefined; // 読むのは数える時間が見つかったときだけ（1回に1度）
  for (const h of [...recent, ...catchUp]) {
    const { key: k, text } = hourLabel(h);
    const key = `${o.env}/pii/${k}.json`;
    checked++;
    if (present.has(h) || (recent.includes(h) && await io.exists(key))) continue;
    const start = new Date(h), end = new Date(h + HOUR);
    if (retention === undefined) retention = await io.retentionDays(o.groups); // 読めなければ投げる＝置かない（次の回に）
    const expired = retention !== null && h < o.now.getTime() - retention * 24 * HOUR + RETENTION_MARGIN_HOURS * HOUR;
    const vol = await io.volume(o.groups, start, end); // ログの量は数値（保存期間に関係なく残る）なので、どちらでも読む
    // 欠測（結果が欠けた・部分的・ロググループの結果が無い）は 0 として足さない（GPT 3回目③）。閉じてから VOLUME_RETRY_HOURS 時間までは置かずに次の回に読み直し、
    // 過ぎたら logBytes: null と理由（volumeMissing）を置く（採点はその時間のログの量を判定不能にする。個人情報の数は消える前に置く）
    const lacking = o.groups.filter((g) => !vol[g] || vol[g]!.missing);
    const volumeMissing = lacking.length ? lacking.map((g) => `${g}：${vol[g]?.missing ?? '結果が無い'}`).join(' / ').slice(0, 300) : undefined;
    if (volumeMissing && o.now.getTime() < end.getTime() + VOLUME_RETRY_HOURS * HOUR) throw new Error(`ログの量の数値が欠けている（${text}。${volumeMissing}）。次の回に読み直す`);
    const logBytes = volumeMissing ? null : Object.values(vol).reduce((a, g) => a + g.bytes, 0);
    const knownEvents = Object.values(vol).filter((g) => !g.missing).reduce((a, g) => a + g.events, 0);
    const logEvents = volumeMissing ? null : knownEvents;
    const base = { version: 1 as const, env: o.env, hour: text, start: start.toISOString(), end: end.toISOString(), logBytes, logEvents, groups: vol, ...(volumeMissing ? { volumeMissing } : {}), countedAt: o.now.toISOString() };
    let rec: PiiHour;
    if (expired) {
      rec = { ...base, pii: null, scanned: { bytes: 0, records: 0 },
        unreadable: { reason: 'retention', retentionDays: retention, text: `ログの保存期間 ${retention} 日（余裕 ${RETENTION_MARGIN_HOURS} 時間）より古いので検索しない（消えたログは 0 に見える）` } };
    } else {
      const [se, sn, oe] = await Promise.all([
        io.count(o.groups, start, end, o.queries.seedEmail),
        io.count(o.groups, start, end, o.queries.seedName),
        io.count(o.groups, start, end, o.queries.otherEmail),
      ]);
      const records = Math.max(se.recordsScanned, sn.recordsScanned, oe.recordsScanned);
      const scanned = { bytes: se.bytesScanned + sn.bytesScanned + oe.bytesScanned, records };
      rec = knownEvents >= 1 && records === 0
        ? { ...base, pii: null, scanned, unreadable: { reason: 'no_records', retentionDays: retention, text: `数値ではログが ${logEvents} 行あるのに、検索が1行も読まなかった（ログが消えている）` } }
        : { ...base, pii: { seedEmail: se.n, seedName: sn.n, otherEmail: oe.n }, scanned };
    }
    const created = await io.create(key, JSON.stringify(rec));
    const what = rec.pii ? `個人情報の行 ${rec.pii.seedEmail}/${rec.pii.seedName}/${rec.pii.otherEmail}` : `数えられない：${rec.unreadable!.text}`;
    o.log?.(`P3 ${text}: ${created ? '置いた' : 'すでにあった'}（ログ ${rec.logBytes ?? `欠測（${volumeMissing}）`} バイト・${what}）`);
    const gaps = gapsExcept(h);
    return { hour: text, key, status: !created ? 'exists' : rec.pii ? 'written' : 'unreadable', checked, pii: rec.pii, logBytes: rec.logBytes, retentionDays: retention, ...(volumeMissing ? { volumeMissing } : {}), ...(gaps.length ? { gaps } : {}) };
  }
  const gaps = gapsExcept(null);
  return { hour: null, key: null, status: 'none', checked, ...(gaps.length ? { gaps } : {}) };
}
