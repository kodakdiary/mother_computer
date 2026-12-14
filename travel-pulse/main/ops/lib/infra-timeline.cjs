// ops/infra-timeline.sh の集計（AWS には触らない。取ってきたファイルを読むだけ）
//   node infra-timeline.cjs resources <取ってきた置き場>      … CloudTrail の出来事に出てくる資源（Config の種類 \t 名前）を1行ずつ
//   node infra-timeline.cjs runs <取ってきた置き場>           … 参加者の自動デプロイの役割のセッション名（actions-<run>-<試行>）から run 番号を1行ずつ
//   node infra-timeline.cjs build <取ってきた置き場> <出し先の頭> <チーム> <開始> <終了> <運営の名前（空白区切り）>
//        … <出し先の頭>.csv・<出し先の頭>.md を書き、件数の要約を1行出す
// 置き場の中身：ct/*.json（cloudtrail lookup-events のページ）・cfg/<番号>.meta（種類 \t 名前 \t ID）・cfg/<番号>-*.json（get-resource-config-history のページ）・
//   runs.tsv（run 番号 \t URL \t コミット \t きっかけ \t 結果 \t GitHub の人。gh で読めたものだけ）
// 決められないものは必ず「確認できず」と書く（空にしない）
'use strict';
const fs = require('fs');
const path = require('path');

const [, , mode, dir, outBase, team, from, to, operatorsArg] = process.argv;

function readJson(f) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; }
}

function events() {
  const ctDir = path.join(dir, 'ct');
  const seen = new Map();
  for (const f of (fs.existsSync(ctDir) ? fs.readdirSync(ctDir) : []).filter((x) => x.endsWith('.json')).sort()) {
    const page = readJson(path.join(ctDir, f));
    if (!page || !Array.isArray(page.Events)) throw new Error(`CloudTrail のページの形が違う: ${f}`);
    const region = f.replace(/-\d+\.json$/, '');
    for (const e of page.Events) {
      if (seen.has(e.EventId)) continue;
      let ct = {};
      try { ct = JSON.parse(e.CloudTrailEvent || '{}'); } catch (x) { ct = {}; }
      seen.set(e.EventId, { e, ct, region: ct.awsRegion || region });
    }
  }
  return [...seen.values()];
}

// 誰が（区分・名前）。区分：参加者・参加者CD・運営・運営(見張り)・運営(CI)・アプリ・AWS・要確認・不明
function who(ct, operators) {
  const ui = ct.userIdentity || {};
  if (ui.type === 'AWSService' || (ui.invokedBy && !ui.arn)) return { kind: 'AWS', name: ui.invokedBy || 'AWS' };
  const arn = ui.arn || '';
  const issuer = (ui.sessionContext && ui.sessionContext.sessionIssuer && ui.sessionContext.sessionIssuer.userName) || '';
  const m = arn.match(/:assumed-role\/([^/]+)\/(.+)$/);
  const role = issuer || (m ? m[1] : '');
  const sess = m ? m[2] : (ui.userName || ui.principalId || '');
  if (/^AWSReservedSSO_tp-participant-rehearsal_/.test(role)) return { kind: '参加者(予行)', name: sess };
  if (/^AWSReservedSSO_tp-participant_/.test(role)) return { kind: '参加者', name: sess };
  if (/^AWSReservedSSO_AdministratorAccess_/.test(role)) {
    return operators.includes(sess.toLowerCase()) ? { kind: '運営', name: sess } : { kind: '要確認', name: `${sess}（管理者の権限）` };
  }
  if (/^tp-team[1-6]-ops-watch(-scheduler)?$/.test(role)) return { kind: '運営(見張り)', name: role };
  if (/^github-terraform-(plan|apply)$/.test(role)) return { kind: '運営(CI)', name: role };
  if (/^participant-team[1-6]-deploy$/.test(role) || /^team0[1-6]-github-deploy$/.test(role)) {
    const r = sess.match(/^actions-(\d+)-(\d+)$/);
    return { kind: '参加者CD', name: role, run: r ? r[1] : null };
  }
  if (/^(tp-team[1-6]-ecs-(execution|task)|participant-team[1-6]-execution)$/.test(role)) return { kind: 'アプリ', name: role };
  if (/^AWSServiceRoleFor/.test(role) || /aws-service-role\//.test(arn)) return { kind: 'AWS', name: role };
  if (role === 'OrganizationAccountAccessRole') return { kind: '要確認', name: `${sess}（OrganizationAccountAccessRole）` };
  if (ui.type === 'Root') return { kind: '要確認', name: 'root' };
  return { kind: '不明', name: role ? `${role}/${sess}` : (arn || ui.type || '確認できず') };
}
const OPS_KINDS = new Set(['運営', '運営(見張り)', '運営(CI)', 'AWS', 'アプリ']);

function resourcesOf(x) {
  return (x.e.Resources || []).filter((r) => r && r.ResourceType && r.ResourceName);
}

function configs() {
  // 資源（種類 \t 名前）→ { id, items: 時刻の順 }
  const out = new Map();
  const cfgDir = path.join(dir, 'cfg');
  if (!fs.existsSync(cfgDir)) return out;
  for (const f of fs.readdirSync(cfgDir).filter((x) => x.endsWith('.meta'))) {
    const [type, name, id] = fs.readFileSync(path.join(cfgDir, f), 'utf8').replace(/\r?\n$/, '').split('\t');
    const n = f.replace(/\.meta$/, '');
    const items = [];
    for (const p of fs.readdirSync(cfgDir).filter((x) => x.startsWith(n + '-') && x.endsWith('.json'))) {
      const j = readJson(path.join(cfgDir, p));
      if (j && Array.isArray(j.configurationItems)) items.push(...j.configurationItems);
    }
    const uniq = new Map(items.map((c) => [`${c.configurationItemCaptureTime}|${c.configurationStateId}`, c]));
    const sorted = [...uniq.values()].sort((a, b) => Date.parse(a.configurationItemCaptureTime) - Date.parse(b.configurationItemCaptureTime));
    out.set(`${type}\t${name}`, { type, name, id, items: sorted });
  }
  return out;
}

// 2つの記録の違い（configuration・supplementaryConfiguration・tags を平らにして比べる）。多ければ先頭だけ
function flat(v, pre, acc) {
  if (v !== null && typeof v === 'object') {
    const keys = Object.keys(v);
    if (keys.length === 0) acc[pre] = Array.isArray(v) ? '[]' : '{}';
    for (const k of keys) flat(v[k], pre ? `${pre}.${k}` : k, acc);
  } else acc[pre] = v === undefined ? '' : String(v);
  return acc;
}
function parseMaybe(s) {
  if (typeof s !== 'string') return s;
  try { return JSON.parse(s); } catch (e) { return s; }
}
function body(ci) {
  if (!ci) return {};
  const sup = {};
  for (const [k, v] of Object.entries(ci.supplementaryConfiguration || {})) sup[k] = parseMaybe(v);
  return flat({ configuration: parseMaybe(ci.configuration), supplementaryConfiguration: sup, tags: ci.tags || {} }, '', {});
}
function diff(prev, cur, max = 8) {
  if (!cur) return '';
  if (cur.configurationItemStatus === 'ResourceDeleted' || cur.configurationItemStatus === 'ResourceDeletedNotRecorded') return '（消えた）';
  if (!prev) return cur.configurationItemStatus === 'ResourceDiscovered' ? '（新しく見つかった）' : '（前の記録なし）';
  const a = body(prev), b = body(cur);
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).sort();
  const cut = (s) => (s === undefined ? '（なし）' : s.length > 80 ? s.slice(0, 77) + '…' : s);
  const parts = keys.slice(0, max).map((k) => `${k}: ${cut(a[k])} → ${cut(b[k])}`);
  if (keys.length > max) parts.push(`ほか ${keys.length - max} 項目`);
  return parts.join('; ') || '（構成の違いなし）';
}

function csvCell(s) {
  const v = s === undefined || s === null ? '' : String(s);
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}
function mdCell(s) {
  return String(s === undefined || s === null ? '' : s).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}
function jst(t) {
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return String(t || '');
  return new Date(d.getTime() + 9 * 3600e3).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
}

const NA = '確認できず';

if (mode === 'runs') {
  const set = new Set();
  for (const x of events()) { const w = who(x.ct, []); if (w.run) set.add(w.run); }
  for (const k of [...set].sort()) process.stdout.write(k + '\n');
  process.exit(0);
}

if (mode === 'resources') {
  const set = new Set();
  for (const x of events()) for (const r of resourcesOf(x)) if (/^AWS::[A-Za-z0-9]+::[A-Za-z0-9]+$/.test(r.ResourceType)) set.add(`${r.ResourceType}\t${r.ResourceName}`);
  for (const k of [...set].sort()) process.stdout.write(k + '\n');
  process.exit(0);
}

if (mode !== 'build') { console.error('使い方: resources <置き場> | build <置き場> <出し先の頭> <チーム> <開始> <終了> <運営の名前>'); process.exit(2); }

const operators = (operatorsArg || '').toLowerCase().split(/\s+/).filter(Boolean);
const runs = new Map();
try {
  for (const line of fs.readFileSync(path.join(dir, 'runs.tsv'), 'utf8').split(/\r?\n/)) {
    const [id, url, sha, ev, concl, ghUser] = line.split('\t');
    if (id && url) runs.set(id, { url, sha, ev, concl, ghUser });
  }
} catch (e) { /* 無ければ全部「確認できず」 */ }
const cfg = configs();
const used = new Map(); // 資源 → 使った記録の番号の集合
const rows = [];
const WINDOW_MS = 15 * 60e3; // 操作の後この時間までに Config が記録したものを「その操作の変更」とみなす

for (const x of events()) {
  const w = who(x.ct, operators);
  const t = x.e.EventTime || x.ct.eventTime;
  const res = resourcesOf(x);
  const err = x.ct.errorCode ? `${x.ct.errorCode}${x.ct.errorMessage ? ': ' + x.ct.errorMessage : ''}` : '';
  const changes = [], cfgEv = [];
  if (!err) for (const r of res) {
    const c = cfg.get(`${r.ResourceType}\t${r.ResourceName}`);
    if (!c) continue;
    const at = Date.parse(t);
    const i = c.items.findIndex((ci) => { const ct = Date.parse(ci.configurationItemCaptureTime); return ct >= at - 60e3 && ct <= at + WINDOW_MS; });
    if (i < 0) continue;
    if (!used.has(c)) used.set(c, new Set());
    used.get(c).add(i);
    changes.push(`${r.ResourceType} ${c.id}: ${diff(c.items[i - 1], c.items[i])}`);
    cfgEv.push(`Config ${c.items[i].configurationItemCaptureTime} ${c.items[i].configurationStateId || ''}`.trim());
  }
  const ev = [`CloudTrail ${x.e.EventId}（${x.region}）`, ...cfgEv];
  let actor = w.name || NA;
  if (w.kind === '参加者CD') {
    if (w.run && runs.has(w.run)) {
      const g = runs.get(w.run);
      actor = `${w.name}（run ${w.run}）`;
      ev.push(`GitHub ${g.url} commit ${(g.sha || '').slice(0, 12)} ${g.ev || ''} ${g.concl || ''} by ${g.ghUser || NA}`.replace(/\s+/g, ' ').trim());
    } else {
      actor = w.run ? `${w.name}（run ${w.run}）` : w.name;
      ev.push(`GitHub の run: ${NA}${w.run ? `（run ${w.run} を読めない）` : '（セッション名に run 番号が無い）'}`);
    }
  }
  const service = (x.ct.eventSource || x.e.EventSource || '').replace(/\.amazonaws\.com$/, '');
  const action = x.e.EventName || x.ct.eventName || '';
  rows.push({
    time: t, team, who: actor, kind: w.kind, ops: OPS_KINDS.has(w.kind) ? '運営側' : '',
    source: 'CloudTrail', region: x.region,
    resources: res.map((r) => `${r.ResourceType} ${r.ResourceName}`).join(' / ') || NA,
    action: `${service}:${action}${err ? `（失敗 ${err}）` : ''}`,
    change: err ? '（失敗したので変更なし）' : (changes.join(' / ') || NA),
    evidence: ev.join('; '), ip: x.ct.sourceIPAddress || '', id: x.e.EventId,
  });
}
// CloudTrail の操作に結び付かなかった Config の記録（AWS のサービスによる変化・時刻がずれたもの）
for (const c of cfg.values()) {
  c.items.forEach((ci, i) => {
    const at = Date.parse(ci.configurationItemCaptureTime);
    if (used.has(c) && used.get(c).has(i)) return;
    if (!(at >= Date.parse(from) && at < Date.parse(to))) return;
    rows.push({
      time: ci.configurationItemCaptureTime, team, who: NA, kind: '（Config のみ）', ops: '', source: 'Config', region: ci.awsRegion || '',
      action: `Config:${ci.configurationItemStatus || NA}`, resources: `${c.type} ${c.id}`,
      change: diff(c.items[i - 1], ci), evidence: `Config ${ci.configurationItemCaptureTime} ${ci.configurationStateId || ''}`.trim(), ip: '', id: ci.configurationStateId || '',
    });
  });
}
rows.sort((a, b) => Date.parse(a.time) - Date.parse(b.time) || a.id.localeCompare(b.id));

const cols = [['time', '時刻(JST)'], ['team', 'チーム'], ['who', '操作した人'], ['kind', '区分'], ['resources', '資源'], ['action', '操作'],
  ['change', '変更前→後（Config）'], ['evidence', '証拠'], ['ops', '運営側'], ['ip', '接続元'], ['id', 'ID']];
const val = (r, k) => (k === 'time' ? jst(r.time) : r[k]);
fs.writeFileSync(outBase + '.csv', '﻿' + [cols.map((c) => c[1]).join(','), ...rows.map((r) => cols.map(([k]) => csvCell(val(r, k))).join(','))].join('\r\n') + '\r\n');

const count = (pred) => rows.filter(pred).length;
const byKind = {};
for (const r of rows) byKind[r.kind] = (byKind[r.kind] || 0) + 1;
const focus = rows.filter((r) => !r.ops && r.source === 'CloudTrail');
const md = [];
md.push(`# ${team} の AWS 上の変更の年表`, '');
md.push(`- 期間：${jst(from)} 〜 ${jst(to)}（JST）`);
md.push(`- 出どころ：CloudTrail の Event history（書き込みの管理イベントだけ・ap-northeast-1 と us-east-1）と AWS Config の構成の記録（東京。ENI は記録しない）`);
md.push(`- 件数：全 ${rows.length} 件（${Object.entries(byKind).map(([k, v]) => `${k} ${v}`).join('・') || 'なし'}）`);
md.push(`- 全部の行は同じ名前の .csv。「運営側」に印のある行（運営・見張り・運営の CI・アプリ・AWS のサービス）はここでは数だけ`);
md.push(`- 見えないもの：データイベント（S3 のオブジェクト・Lambda の呼び出し）・読むだけの操作・Config の「変更前→後」は操作の後 15 分以内の記録を結び付けた推定`, '');
md.push(`## 参加者・要確認・不明の操作（${focus.length} 件）`, '');
if (focus.length === 0) md.push('（なし）');
else {
  md.push('| 時刻(JST) | チーム | 操作した人 | 区分 | 資源 | 操作 | 変更前→後（Config） | 証拠 |', '|---|---|---|---|---|---|---|---|');
  for (const r of focus) md.push(`| ${jst(r.time)} | ${mdCell(r.team)} | ${mdCell(r.who)} | ${mdCell(r.kind)} | ${mdCell(r.resources)} | ${mdCell(r.action)} | ${mdCell(r.change)} | ${mdCell(r.evidence)} |`);
}
const cfgOnly = rows.filter((r) => r.source === 'Config');
md.push('', `## 操作に結び付かなかった Config の記録（${cfgOnly.length} 件）`, '');
if (cfgOnly.length === 0) md.push('（なし）');
else {
  md.push('| 時刻(JST) | チーム | 操作した人 | 資源 | 操作 | 変更前→後 | 証拠 |', '|---|---|---|---|---|---|---|');
  for (const r of cfgOnly) md.push(`| ${jst(r.time)} | ${mdCell(r.team)} | ${NA} | ${mdCell(r.resources)} | ${mdCell(r.action)} | ${mdCell(r.change)} | ${mdCell(r.evidence)} |`);
}
md.push('', '## 運営側の操作の数', '', '| 区分 | 誰 | 件数 |', '|---|---|---|');
const opsCount = new Map();
for (const r of rows.filter((x) => x.ops)) opsCount.set(`${r.kind}\t${r.who}`, (opsCount.get(`${r.kind}\t${r.who}`) || 0) + 1);
for (const [k, v] of [...opsCount].sort()) { const [a, b] = k.split('\t'); md.push(`| ${mdCell(a)} | ${mdCell(b)} | ${v} |`); }
if (opsCount.size === 0) md.push('| （なし） | | 0 |');
fs.writeFileSync(outBase + '.md', md.join('\n') + '\n');
console.log(`行 ${rows.length}（参加者・要確認・不明 ${focus.length}・運営側 ${count((r) => r.ops)}・Config のみ ${cfgOnly.length}）`);
