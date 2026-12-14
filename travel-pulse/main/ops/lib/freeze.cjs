#!/usr/bin/env node
// 参加者の許可セットの開始前・夜間・最終締め切りの拒否を確かめる部品。
// docs/sso-runbook.md「締め切り後の凍結」。
//   node ops/lib/freeze.cjs verify <ポリシーのファイル|->      … すべての時刻条件を ops/contest/schedule.json と照合する。
//   node ops/lib/freeze.cjs at <ポリシーのファイル|->          … 止まる時刻（UTC の ISO）を出す。形が違えば理由を出して 1
//   node ops/lib/freeze.cjs start <ポリシーのファイル|->       … 始められる時刻（開始前の止め具の UTC の ISO）を出す。止め具が無ければ none。形が違えば理由を出して 1
//   node ops/lib/freeze.cjs jst <ISO>                          … 日本時間の表示（例 2026-12-18 00:00:00 JST）
//   node ops/lib/freeze.cjs render <ポリシーのファイル> [ISO]  … ISO を渡した予行では最終締め切りを差し替え、開始前・夜間の拒否を外す。
//   node ops/lib/freeze.cjs future <ISO> [最大の時間]           … 今より後なら 0（最大の時間を渡すと、それより先なら 1）。理由は標準出力
// 今の時刻は TP_SSO_NOW（ISO）で差し替えられる（試験用）
'use strict';
const fs = require('fs');
const path = require('node:path');

// 文の形・時刻の決まりは infra/shared/files/permset-times.cjs の1か所（合図の Lambda も同じものを使う。12/12 GPT ⑯）
const { SID, KEY, OP, START_SID, NIGHT_PREFIX, PolicyTimeError, validIso, policyTimes, verifySchedule } = require('../../infra/shared/files/permset-times.cjs');

function fail(m) { console.log('NG ' + m); process.exit(1); }
function now() {
  if (process.env.TP_SSO_NOW) { const t = Date.parse(process.env.TP_SSO_NOW); if (Number.isNaN(t)) fail('TP_SSO_NOW が時刻として読めない'); return t; }
  return Date.now();
}

function read(src) {
  let txt;
  try { txt = src === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(src, 'utf8'); } catch (e) { fail('ポリシーを読めない: ' + src); }
  try { return JSON.parse(txt); } catch (e) { fail('ポリシーが JSON として読めない: ' + src); }
}

// 形が違えば理由を出して 1（決まりの例外を CLI の NG にする）
function times(pol) {
  try { return policyTimes(pol); } catch (e) { if (e instanceof PolicyTimeError) fail(e.message); throw e; }
}
function freezeAt(pol) { return times(pol).end; }

function jst(v) {
  const d = new Date(Date.parse(v) + 9 * 3600 * 1000).toISOString();
  return `${d.slice(0, 10)} ${d.slice(11, 19)} JST`;
}

const [cmd, a, b] = process.argv.slice(2);
switch (cmd) {
  case 'at': console.log(freezeAt(read(a || '-'))); break;
  case 'verify': {
    try { verifySchedule(read(a || '-'), read(path.join(__dirname, '../contest/schedule.json'))); }
    catch (e) { if (e instanceof PolicyTimeError) fail(e.message); throw e; }
    break;
  }
  case 'start': console.log(times(read(a || '-')).start || 'none'); break;
  case 'jst': if (!validIso(a)) fail('時刻の形が違う: ' + a); console.log(jst(a)); break;
  case 'render': {
    const pol = read(a);
    freezeAt(pol);
    if (b !== undefined) {
      if (!validIso(b)) fail('予行の時刻は「YYYY-MM-DDTHH:MM:SSZ」の UTC: ' + b);
      pol.Statement.find((s) => s?.Sid === SID).Condition[OP][KEY] = b;
      pol.Statement = pol.Statement.filter((s) => s?.Sid !== START_SID && !String(s?.Sid).startsWith(NIGHT_PREFIX));
      const rehearsal = times(pol);
      if (rehearsal.start !== null || rehearsal.nightLocks.length) fail('予行の中身に本番の止め具が残っている');
    }
    process.stdout.write(JSON.stringify(pol, null, 2) + '\n');
    break;
  }
  case 'future': {
    if (!validIso(a)) fail('時刻の形が違う: ' + a);
    const d = Date.parse(a) - now();
    if (d <= 0) fail(`${a}（${jst(a)}）はもう過ぎている`);
    if (b !== undefined && d > Number(b) * 3600 * 1000) fail(`${a}（${jst(a)}）は ${b} 時間より先（予行は近い時刻だけ）`);
    console.log(`OK ${a}（${jst(a)}）まで あと ${Math.round(d / 60000)} 分`);
    break;
  }
  default:
    console.log('使い方: node ops/lib/freeze.cjs at|verify|start|jst|render|future …'); process.exit(2);
}
