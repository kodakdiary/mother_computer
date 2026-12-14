// 負荷配信の夜の時間帯と採点の開始時刻（ops/contest/schedule.json）を読む。値は1か所（schedule.json）だけ。
//   ライブラリ：ops/score/score-all.ts（始める条件）が使う
//   node ops/score/schedule.ts [--contest-config <contest.json>] [--now <ISO>]   いま・前・次の時間帯を出す（ops/contest-status.sh が使う）。
//     手元試験で配信設定を渡した場合は、maintenance と時間帯の食い違いを確認する。
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inMaintenance, type Window } from '../contest/contest-lib.ts';
import { resolveTeamRoster, type TeamDefinition } from '../contest/team-roster.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const SCHEDULE_FILE = path.join(ROOT, 'ops/contest/schedule.json');

export interface Schedule {
  teamRoster?: readonly TeamDefinition[];
  window: Window;
  nights: string[];
  scoreAt?: string;
  contestEnd?: string;
  deliveryWindowStatus?: 'confirmed' | 'tentative';
  delivery?: { source: 'aws-snapshot' | 'local' };
  rehearsal?: { enabled: boolean; date: string; window: Window; loadProfileSource: string;
    scoringEnabled: boolean; officialResultEligible: boolean };
}
export interface Span { start: number; end: number; night: string }

const hm = (s: string) => {
  const x = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s);
  if (!x) throw new Error(`時間帯の時刻の形が違う（HH:MM）: ${s}`);
  return Number(x[1]) * 60 + Number(x[2]);
};

export function loadSchedule(file = SCHEDULE_FILE): Schedule {
  const s = JSON.parse(readFileSync(file, 'utf8')) as Schedule;
  if (file === SCHEDULE_FILE || s.teamRoster !== undefined) resolveTeamRoster(s.teamRoster);
  if (!s.window || hm(s.window.from) >= hm(s.window.to)) throw new Error(`時間帯は日をまたがない形（from < to）: ${JSON.stringify(s.window)}`);
  if (!Array.isArray(s.nights) || !s.nights.length || s.nights.some((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d) || !Number.isFinite(Date.parse(`${d}T00:00:00+09:00`)))) throw new Error('nights は日付（YYYY-MM-DD）の並び（1つ以上）');
  const last = spans(s).at(-1)!;
  if (s.contestEnd !== undefined && (typeof s.contestEnd !== 'string' || Date.parse(s.contestEnd) !== last.end)) throw new Error('contestEnd が最終配信枠の終了と一致しません');
  const sa = s.scoreAt === undefined ? last.end : Date.parse(s.scoreAt);
  if (!Number.isFinite(sa)) throw new Error(`scoreAt が読めない: ${s.scoreAt}`);
  if (sa < last.end) throw new Error(`scoreAt（${s.scoreAt}）が最後の時間帯の終わり（${jstText(last.end)}）より前`);
  return s;
}

export function spans(s: Schedule): Span[] {
  return [...s.nights].sort().map((d) => ({
    night: d,
    start: Date.parse(`${d}T${s.window.from}:00+09:00`),
    end: Date.parse(`${d}T${s.window.to}:00+09:00`),
  }));
}

export function jstText(ms: number): string {
  const j = new Date(ms + 9 * 3_600_000).toISOString();
  return `${j.slice(5, 7)}/${j.slice(8, 10)} ${j.slice(11, 16)}`;
}

export interface Where { current: Span | null; last: Span | null; next: Span | null; finished: boolean; lastEnd: number; scoreAt: number }
export function where(s: Schedule, now: number): Where {
  const all = spans(s);
  return {
    current: all.find((w) => w.start <= now && now < w.end) ?? null,
    last: all.filter((w) => w.end <= now).at(-1) ?? null,
    next: all.find((w) => w.start > now) ?? null,
    finished: now >= all.at(-1)!.end,
    lastEnd: all.at(-1)!.end,
    scoreAt: s.scoreAt === undefined ? all.at(-1)!.end : Date.parse(s.scoreAt),
  };
}

/** 負荷配信の設定の maintenance（送らない時間帯）が「夜の時間帯の外側すべて」と同じか。違えば最初の食い違いを返す */
export function maintenanceMismatch(s: Schedule, maintenance: Window[]): string | null {
  const a = hm(s.window.from);
  const b = hm(s.window.to);
  for (let m = 0; m < 24 * 60; m++) {
    const at = new Date(Date.UTC(2026, 11, 14, 0, m) - 9 * 3_600_000); // 日本時間のその分
    const blocked = inMaintenance(at, maintenance);
    const want = !(m >= a && m < b);
    if (blocked !== want) {
      const t = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
      return want ? `${t} に送ってしまう（夜の時間帯 ${s.window.from}〜${s.window.to} の外）` : `${t} に送らない（夜の時間帯の中なのに maintenance で止まる）`;
    }
  }
  return null;
}

// ---------- いまの様子（contest-status 用） ----------
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opt = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const now = opt('--now') ? Date.parse(opt('--now')!) : Date.now();
  let ng = false;
  try {
    const s = loadSchedule(process.env.SCORE_SCHEDULE ?? SCHEDULE_FILE);
    const w = where(s, now);
    const fmt = (x: Span | null) => (x ? `${jstText(x.start)}〜${jstText(x.end).slice(6)}` : 'なし');
    if (s.delivery !== undefined && s.delivery?.source !== 'aws-snapshot' && s.delivery?.source !== 'local') throw new Error('配信経路の設定が読めない');
    const central = s.delivery?.source === 'aws-snapshot';
    const confirmed = s.deliveryWindowStatus === 'confirmed' ? '確定' : '仮';
    console.log(`夜の時間帯（${confirmed}）: ${s.window.from}〜${s.window.to}　いま: ${w.current ? '時間帯の中（' + fmt(w.current) + '）' : '時間帯の外'}　前: ${fmt(w.last)}　次: ${fmt(w.next)}${w.finished ? '　全枠終了時刻経過' : ''}　採点開始の目安: ${jstText(w.scoreAt)}`);
    console.log(`配信経路: ${central ? 'AWS中央' : 'ローカル試験'}`);
    const cc = opt('--contest-config');
    if (cc && !central) {
      if (!existsSync(cc)) console.log(`負荷配信の設定が無い（${cc}）＝この機械では負荷配信を流していない`);
      else {
        const c = JSON.parse(readFileSync(cc, 'utf8')) as { scoring?: boolean; maintenance?: Window[] };
        const bad = c.scoring === false ? null : maintenanceMismatch(s, c.maintenance ?? []);
        if (bad) { ng = true; console.log(`NG 負荷配信の設定の maintenance が夜の時間帯と合わない：${bad}（maintenance に [{"from":"${s.window.to}","to":"${s.window.from}"}] を書く）`); }
        else console.log('負荷配信の設定の maintenance は夜の時間帯と合っている');
      }
    }
  } catch (e) {
    ng = true;
    console.log(`NG 夜の時間帯の設定を読めない：${(e as Error).message}`);
  }
  process.exit(ng ? 1 : 0);
}
