// ops/infra-snapshot.sh の組み立てと比べ（AWS には触らない。取ってきたファイルを読むだけ）
//   node infra-snapshot.cjs list <JSON の配列>                … 配列の中身を1行ずつ
//   node infra-snapshot.cjs taskdefs <作業の置き場>            … サービスが使うタスク定義（重複なし）を1行ずつ
//   node infra-snapshot.cjs build <作業の置き場> <チーム> <名札> <時刻> <アカウント>  … 写しの JSON を標準出力へ（並びをそろえる＝比べやすい）
//   node infra-snapshot.cjs summary <写し>                     … 件数の要約を出す
//   node infra-snapshot.cjs diff <前の写し> <後の写し>          … 違いを出し、<後の頭>-diff-<前の名札>.md に書く。違いがあれば 1
'use strict';
const fs = require('fs');
const path = require('path');

const [, , mode, a1, a2, a3, a4, a5] = process.argv;
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const files = (dir, re) => fs.readdirSync(dir).filter((f) => re.test(f)).sort((x, y) => x.localeCompare(y, 'en', { numeric: true }));
const byName = (k) => (x, y) => String(x[k]).localeCompare(String(y[k]));

if (mode === 'list') {
  for (const x of read(a1) || []) process.stdout.write(x + '\n');
  process.exit(0);
}

function services(dir) {
  const out = [];
  for (const f of files(dir, /^svc-\d+-\d+\.json$/)) for (const s of read(path.join(dir, f)) || []) out.push(s);
  return out.sort((x, y) => `${x.cluster}/${x.name}`.localeCompare(`${y.cluster}/${y.name}`));
}

if (mode === 'taskdefs') {
  for (const t of [...new Set(services(a1).map((s) => s.taskDefinition).filter(Boolean))].sort()) process.stdout.write(t + '\n');
  process.exit(0);
}

if (mode === 'build') {
  const dir = a1;
  const tds = files(dir, /^td-\d+\.json$/).map((f) => read(path.join(dir, f))).sort(byName('arn'));
  const svcs = services(dir).map((s) => ({ ...s, cluster: String(s.cluster || '').split('/').pop() }));
  const alarms = read(path.join(dir, 'alarms.json')) || {};
  const tagged = (list, name) => (list || []).filter((x) => x.name === name).map((x) => x.id).sort();
  const eips = (read(path.join(dir, 'eips.json')) || []).sort(byName('id'));
  const vols = (read(path.join(dir, 'volumes.json')) || []).sort(byName('id'));
  const snaps = (read(path.join(dir, 'snapshots.json')) || []).sort(byName('id'));
  const team = a2;
  const snap = {
    kind: 'travel-pulse-infra-snapshot', version: 1, team, label: a3, takenAt: a4, account: a5,
    ecs: { services: svcs, taskDefinitions: tds },
    autoscaling: {
      targets: (read(path.join(dir, 'scalable.json')) || []).sort(byName('resource')),
      policies: (read(path.join(dir, 'policies.json')) || []).sort(byName('name')),
    },
    alarms: { metric: (alarms.metric || []).sort(byName('name')), composite: (alarms.composite || []).sort(byName('name')) },
    logGroups: (read(path.join(dir, 'logs.json')) || []).sort(byName('name')),
    waste: {
      eip: tagged(eips, `tp-${team}-spare`), volume: tagged(vols, `tp-${team}-data`), snapshot: tagged(snaps, `tp-${team}-data-backup`),
      allEips: eips, allVolumes: vols, allSnapshots: snaps,
    },
  };
  process.stdout.write(JSON.stringify(snap, null, 2) + '\n');
  process.exit(0);
}

if (mode === 'summary') {
  const s = read(a1);
  console.log(`サービス ${s.ecs.services.length}・タスク定義 ${s.ecs.taskDefinitions.length}・自動で増やす対象 ${s.autoscaling.targets.length}・方針 ${s.autoscaling.policies.length}・` +
    `アラーム ${s.alarms.metric.length + s.alarms.composite.length}・ロググループ ${s.logGroups.length}・むだ（固定IP ディスク 写し）${s.waste.eip.length} ${s.waste.volume.length} ${s.waste.snapshot.length}`);
  process.exit(0);
}

if (mode === 'diff') {
  const A = read(a1), B = read(a2);
  if (A.kind !== 'travel-pulse-infra-snapshot' || B.kind !== A.kind) { console.log('写しの形が違う'); process.exit(2); }
  if (A.team !== B.team) { console.log(`チームが違う（${A.team}・${B.team}）`); process.exit(2); }
  const lines = [];
  const show = (v) => (v === undefined ? '（なし）' : JSON.stringify(v));
  // 鍵で並べた一覧どうしを比べる
  const cmp = (title, a, b, key) => {
    const ma = new Map((a || []).map((x) => [key(x), x])), mb = new Map((b || []).map((x) => [key(x), x]));
    for (const k of [...new Set([...ma.keys(), ...mb.keys()])].sort()) {
      const x = ma.get(k), y = mb.get(k);
      if (!x) lines.push([title, k, '増えた', '（なし）', show(y)]);
      else if (!y) lines.push([title, k, '消えた', show(x), '（なし）']);
      else {
        for (const f of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort()) {
          if (JSON.stringify(x[f]) !== JSON.stringify(y[f])) lines.push([title, k, f, show(x[f]), show(y[f])]);
        }
      }
    }
  };
  cmp('ECS サービス', A.ecs.services, B.ecs.services, (x) => `${x.cluster}/${x.name}`);
  cmp('タスク定義', A.ecs.taskDefinitions, B.ecs.taskDefinitions, (x) => `${x.family}`);
  cmp('自動で増やす対象', A.autoscaling.targets, B.autoscaling.targets, (x) => `${x.resource} ${x.dimension}`);
  cmp('自動で増やす方針', A.autoscaling.policies, B.autoscaling.policies, (x) => `${x.resource} ${x.name}`);
  cmp('アラーム', A.alarms.metric, B.alarms.metric, (x) => x.name);
  cmp('合成アラーム', A.alarms.composite, B.alarms.composite, (x) => x.name);
  cmp('ロググループ', A.logGroups, B.logGroups, (x) => x.name);
  cmp('固定 IP', A.waste.allEips, B.waste.allEips, (x) => x.id);
  cmp('ディスク', A.waste.allVolumes, B.waste.allVolumes, (x) => x.id);
  cmp('写し', A.waste.allSnapshots, B.waste.allSnapshots, (x) => x.id);
  // むだの3つは、前の写しの ID が後に残っているかで見る（札を外して残したのも「残っている」）
  const ids = (s) => new Set([...s.waste.allEips, ...s.waste.allVolumes, ...s.waste.allSnapshots].map((x) => x.id));
  const after = ids(B);
  const waste = [];
  for (const [k, t] of [['eip', '固定 IP'], ['volume', 'ディスク'], ['snapshot', '写し']]) {
    for (const id of A.waste[k]) waste.push(`${t} ${id}：${after.has(id) ? '残っている' : '消えた'}`);
    if (A.waste[k].length === 0) waste.push(`${t}：前の写しに無い（仕掛けが off か、先に消えていた）`);
  }
  const md = [`# ${A.team} のインフラの写しの比べ`, '', `- 前：${A.label}（${A.takenAt}）`, `- 後：${B.label}（${B.takenAt}）`, `- 違い ${lines.length} 件`, '',
    '## むだ（waste）の3つ', '', ...waste.map((x) => `- ${x}`), '', '## 違い', ''];
  if (lines.length === 0) md.push('（なし）');
  else {
    md.push('| 種類 | 対象 | 項目 | 前 | 後 |', '|---|---|---|---|---|');
    for (const l of lines) md.push(`| ${l.map((v) => String(v).replace(/\|/g, '\\|')).join(' | ')} |`);
  }
  const out = a2.replace(/\.json$/, '') + `-diff-${A.label}.md`;
  fs.writeFileSync(out, md.join('\n') + '\n');
  console.log(md.join('\n'));
  console.log(`書いた: ${out}`);
  process.exit(lines.length ? 1 : 0);
}

console.error('使い方: list | taskdefs | build | summary | diff');
process.exit(2);
