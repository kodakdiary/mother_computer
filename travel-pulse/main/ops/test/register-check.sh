#!/usr/bin/env bash
# 仕込み台帳（docs/contest-register.md）の書き忘れを止める（12/9 藤原さん「仕込んだはいいものの忘れる、は避けたい」）。
#   bash ops/test/register-check.sh           … リポジトリの本物を見る
#   REGISTER=… POLICY=… FAULTS_TF=… HANDOVER=… ROOT=…  … 試験用に差し替え（ops/test/register-check-test.sh）
# 見ること：
#   ①「参加者に許した操作」の ID ⇔ 権限の案（ops/policy/participant-permset.json）の Allow の Sid
#   ②「参加者に禁止した操作」の ID ⇔ 同じく Deny の Sid
#   ③「規定値で固定したもの」の各行の目印（正規表現）が、根拠のファイルに今もある（値を変えたら止まる）
#   ④「仕込んだ障害」の ID ⇔ faults.tf の variable "faults" の属性名（faults.tf が無ければ、表が空であること）
#   ⑦ 台帳の ID（仕込んだ障害・アプリ側の課題・規定値・許可・禁止・運営の仕組み）が、引き継ぎの1枚（docs/kodaka-handover.md）に `ID` の形で全部ある
#     （12/10：仕込みを足したのに小鷹さん向けの説明が無い、を止める）
#   ⑤「仕込んだ障害」の各行の「外させない権限」：参加者が仕掛けを外す操作（下の GUARD）が、その列に書いた Deny の Sid で
#     全部止まっている（条件なし・資源 *）。外す操作が無い仕掛け（片付け・監視を作ること自体が課題）は、直すための Allow の Sid を書く
# どれかが読めない・ずれている・表が見つからないときは NG（黙って合格にしない）
set -uo pipefail
ROOT=${ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}
REGISTER=${REGISTER:-$ROOT/docs/contest-register.md}
POLICY=${POLICY:-$ROOT/ops/policy/participant-permset.json}
FAULTS_TF=${FAULTS_TF:-$ROOT/infra/modules/app-env/faults.tf}
HANDOVER=${HANDOVER:-$ROOT/docs/kodaka-handover.md}
ROOT="$ROOT" REGISTER="$REGISTER" POLICY="$POLICY" FAULTS_TF="$FAULTS_TF" HANDOVER="$HANDOVER" node - <<'EOF'
const fs = require('fs'), path = require('path');
const { ROOT, REGISTER, POLICY, FAULTS_TF, HANDOVER } = process.env;
let ng = 0;
const bad = (m) => { console.log('NG ' + m); ng++; };
let md, pol;
try { md = fs.readFileSync(REGISTER, 'utf8'); } catch (e) { console.log('NG 台帳が読めない: ' + REGISTER); process.exit(1); }
try { pol = JSON.parse(fs.readFileSync(POLICY, 'utf8')); } catch (e) { console.log('NG 権限の案が読めない: ' + POLICY); process.exit(1); }

// 見出し「## 名前」の下の表の行（| で始まり、区切り行を除く）を返す。見出しが無ければ null。列名は rows.header に残す
function rows(title) {
  const lines = md.split(/\r?\n/);
  const i = lines.findIndex((l) => l.trim() === '## ' + title);
  if (i < 0) return null;
  const out = [];
  let seenHeader = false;
  for (let k = i + 1; k < lines.length && !lines[k].startsWith('## '); k++) {
    const l = lines[k].trim();
    if (!l.startsWith('|')) continue;
    if (!seenHeader) { seenHeader = true; rows.header = l.replace(/^\||\|$/g, '').split('|').map((c) => c.trim()); continue; }   // 1行目は列名
    if (/^\|[\s|:-]+\|$/.test(l)) continue;                    // 区切り行
    out.push(l.replace(/^\||\|$/g, '').split('|').map((c) => c.trim()));
  }
  return out;
}
const id = (cell) => { const m = /^`([^`]+)`$/.exec(cell || ''); return m ? m[1] : null; };
function compare(label, want, got) {
  for (const x of want) if (!got.has(x)) bad(`${label}: ${x} が台帳に無い（同じ PR で行を足す）`);
  for (const x of got) if (!want.has(x)) bad(`${label}: 台帳の ${x} が元に無い（外したなら台帳を直す）`);
}
function idsOf(title) {
  const r = rows(title);
  if (r === null) { bad(`台帳に「## ${title}」が無い`); return new Set(); }
  const s = new Set();
  for (const c of r) { const v = id(c[0]); if (!v) bad(`「${title}」の行の ID が \`…\` で書かれていない: ${c[0]}`); else if (s.has(v)) bad(`「${title}」で ${v} が重複`); else s.add(v); }
  return s;
}

// ①② 権限
if (!Array.isArray(pol.Statement)) { bad('権限の案に Statement が無い'); }
else {
  const allow = new Set(), deny = new Set();
  for (const s of pol.Statement) {
    if (!s.Sid) { bad('権限の案に Sid の無い文がある'); continue; }
    (s.Effect === 'Allow' ? allow : s.Effect === 'Deny' ? deny : (bad('Effect が読めない: ' + s.Sid), new Set())).add(s.Sid);
  }
  if (allow.size === 0 || deny.size === 0) bad('権限の案の Allow か Deny が0件');
  compare('参加者に許した操作', allow, idsOf('参加者に許した操作'));
  compare('参加者に禁止した操作', deny, idsOf('参加者に禁止した操作'));
}

// ③ 規定値
{
  const r = rows('規定値で固定したもの');
  if (r === null || r.length === 0) bad('「## 規定値で固定したもの」が無いか空');
  else for (const c of r) {
    const name = id(c[0]), file = c[3], pat = id(c[4]);
    if (!name || !file || !pat) { bad('規定値の行の書き方が違う（ID・根拠・目印）: ' + c.join(' | ')); continue; }
    let body;
    try { body = fs.readFileSync(path.join(ROOT, file), 'utf8'); } catch (e) { bad(`規定値 ${name}: 根拠のファイルが読めない: ${file}`); continue; }
    let re;
    try { re = new RegExp(pat, 'm'); } catch (e) { bad(`規定値 ${name}: 目印が正規表現として読めない: ${pat}`); continue; }
    if (!re.test(body)) bad(`規定値 ${name}: ${file} に目印 ${pat} が無い（値を変えたなら台帳も直す）`);
  }
}

// ④ 仕込んだ障害
{
  const got = idsOf('仕込んだ障害');
  let want = new Set();
  if (fs.existsSync(FAULTS_TF)) {
    const tf = fs.readFileSync(FAULTS_TF, 'utf8');
    const m = /variable\s+"faults"\s*\{[\s\S]*?object\(\{([\s\S]*?)\}\)/.exec(tf);
    if (!m) bad('faults.tf に variable "faults" の object が見つからない');
    else for (const a of m[1].matchAll(/^\s*([a-z][a-z0-9_]*)\s*=/gm)) want.add(a[1]);
    if (m && want.size === 0) bad('faults.tf の faults に属性が0件');
  }
  compare('仕込んだ障害', want, got);
}

// ⑤ 仕込んだ障害を参加者が外せない（12/10：faults を参加者の権限で戻させない）
// 仕掛けごとに「参加者が外す・戻すのに使える操作」。仕掛けを足したらここにも足す（無ければ NG）。空＝外すこと自体が課題
const GUARD = {
  // 同居コンテナ（agent・proxy）と接続先の差し替えはタスク定義の中：新しい定義・古い定義への向け直し・コンテナに入って止める
  cpu_steal: ['ecs:RegisterTaskDefinition', 'ecs:UpdateService', 'ecs:CreateService', 'ecs:UpdateTaskSet', 'ecs:ExecuteCommand', 'iam:PassRole'],
  worker_slow: ['ecs:RegisterTaskDefinition', 'ecs:UpdateService', 'ecs:CreateService', 'ecs:UpdateTaskSet', 'ecs:ExecuteCommand', 'iam:PassRole'],
  db_delay: ['ecs:RegisterTaskDefinition', 'ecs:UpdateService', 'ecs:CreateService', 'ecs:UpdateTaskSet', 'ecs:ExecuteCommand', 'iam:PassRole'],
  cache_delay: ['ecs:RegisterTaskDefinition', 'ecs:UpdateService', 'ecs:CreateService', 'ecs:UpdateTaskSet', 'ecs:ExecuteCommand', 'iam:PassRole'],
  // DB のパラメータグループ（max_connections）：値を戻す・既定に戻す・別のグループに付け替える
  db_maxconn: ['rds:ModifyDBParameterGroup', 'rds:ResetDBParameterGroup', 'rds:CreateDBParameterGroup', 'rds:ModifyDBInstance'],
  // キューの見えない時間・DLQ までの回数
  queue_retry: ['sqs:SetQueueAttributes'],
  // ALB の待ち時間・ターゲットグループの健康診断
  alb_strict: ['elasticloadbalancing:ModifyTargetGroup', 'elasticloadbalancing:ModifyTargetGroupAttributes', 'elasticloadbalancing:ModifyLoadBalancerAttributes'],
  // 自動増減の上限
  pin_count: ['application-autoscaling:RegisterScalableTarget', 'application-autoscaling:PutScalingPolicy', 'ecs:UpdateService'],
  no_watch: [],   // 監視を自分で作る・ログを延ばすこと自体が課題（AllowMonitoring）
  waste: [],      // 片付けること自体が課題（AllowCleanupWaste）
};
{
  const r = rows('仕込んだ障害');
  const col = r && rows.header ? rows.header.indexOf('外させない権限') : -1;
  if (r && r.length > 0 && col < 0) bad('「仕込んだ障害」に「外させない権限」の列が無い');
  const bySid = new Map((Array.isArray(pol.Statement) ? pol.Statement : []).map((s) => [s.Sid, s]));
  const list = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
  const glob = (p) => new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
  if (r && col >= 0) for (const c of r) {
    const f = id(c[0]); if (!f) continue;
    const sids = [...(c[col] || '').matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    if (!(f in GUARD)) { bad(`仕掛け ${f}: 参加者が外す操作の一覧が register-check.sh の GUARD に無い（足す）`); continue; }
    for (const x of sids) if (!bySid.has(x)) bad(`仕掛け ${f}: 「外させない権限」の ${x} が権限の案に無い`);
    const deny = sids.map((x) => bySid.get(x)).filter((s) => s && s.Effect === 'Deny');
    const allow = sids.map((x) => bySid.get(x)).filter((s) => s && s.Effect === 'Allow');
    if (GUARD[f].length === 0 && allow.length === 0) bad(`仕掛け ${f}: 外すこと自体が課題なら、直すための Allow の Sid を「外させない権限」に書く`);
    for (const a of GUARD[f]) {
      const hit = deny.some((s) => !s.Condition && list(s.Resource).includes('*') && list(s.Action).some((p) => glob(p).test(a)));
      if (!hit) bad(`仕掛け ${f}: 参加者が ${a} で外せる（「外させない権限」に書いた Deny で止まっていない）`);
    }
  }
}

// ⑥ 運営の仕組み（見張り watch 等。docs/watch.md）を参加者が止める・消す・覗く操作が、台帳に書いた Deny の Sid で止まっている（12/10 藤原さん「絶対に忘れない」）。
// 仕組みごとに [操作, 資源の例]。資源の例は watch.tf・infra/shared/watch.tf の名前の約束（tp-<環境>-ops-watch 等）どおり。
// 台帳の行 ⇔ この一覧（足し忘れ・消し忘れ）・目印（名前を変えたら止まる）・拒否（条件なし・資源が例に当たる）を見る
const A = '111111111111', OPS = '481116707014', R = 'ap-northeast-1';
const OPS_GUARD = {
  watch_schedule: [
    ['scheduler:UpdateSchedule', `arn:aws:scheduler:${R}:${A}:schedule/default/tp-team1-ops-watch`],
    ['scheduler:DeleteSchedule', `arn:aws:scheduler:${R}:${A}:schedule/default/tp-team1-ops-watch`],
    ['scheduler:GetSchedule', `arn:aws:scheduler:${R}:${A}:schedule/default/tp-team1-ops-watch`],
  ],
  watch_task: [
    ['ecs:RegisterTaskDefinition', '*'],
    ['ecs:DeregisterTaskDefinition', `arn:aws:ecs:${R}:${A}:task-definition/tp-team1-ops-watch:3`],
    ['ecs:DeleteTaskDefinitions', `arn:aws:ecs:${R}:${A}:task-definition/tp-team1-ops-watch:3`],
    ['ecs:RunTask', `arn:aws:ecs:${R}:${A}:task-definition/tp-team1-ops-watch:3`],
    ['ecs:StopTask', `arn:aws:ecs:${R}:${A}:task/tp-team1-ops-watch/0123abcd`],
    ['ecs:DescribeTasks', `arn:aws:ecs:${R}:${A}:task/tp-team1-ops-watch/0123abcd`],
    ['ecs:ListTasks', `arn:aws:ecs:${R}:${A}:cluster/tp-team1-ops-watch`],
    ['ecs:DeleteCluster', `arn:aws:ecs:${R}:${A}:cluster/tp-team1-ops-watch`],
    ['ecs:ExecuteCommand', `arn:aws:ecs:${R}:${A}:task/tp-team1-ops-watch/0123abcd`],
  ],
  watch_roles: [
    ['iam:PassRole', `arn:aws:iam::${A}:role/tp-team1-ops-watch`],
    ['iam:PutRolePolicy', `arn:aws:iam::${A}:role/tp-team1-ops-watch`],
    ['iam:DeleteRolePolicy', `arn:aws:iam::${A}:role/tp-team1-ops-watch-scheduler`],
    ['iam:UpdateAssumeRolePolicy', `arn:aws:iam::${A}:role/tp-team1-ops-watch-scheduler`],
    ['iam:DeleteRole', `arn:aws:iam::${A}:role/tp-team1-ops-watch`],
  ],
  watch_logs: [
    ['logs:DeleteLogGroup', `arn:aws:logs:${R}:${A}:log-group:/tp-team1/ops-watch`],
    ['logs:PutRetentionPolicy', `arn:aws:logs:${R}:${A}:log-group:/tp-team1/ops-watch`],
    ['logs:FilterLogEvents', `arn:aws:logs:${R}:${A}:log-group:/tp-team1/ops-watch`],
    ['logs:GetLogEvents', `arn:aws:logs:${R}:${A}:log-group:/tp-team1/ops-watch:log-stream:watch/watch/0123abcd`],
    ['logs:StartQuery', `arn:aws:logs:${R}:${A}:log-group:/tp-team1/ops-watch`],
    ['logs:StartLiveTail', `arn:aws:logs:${R}:${A}:log-group:/tp-team1/ops-watch`],
  ],
  watch_network: [
    ['ec2:RevokeSecurityGroupIngress', '*'],
    ['ec2:RevokeSecurityGroupEgress', '*'],
    ['ec2:ModifySecurityGroupRules', '*'],
    ['ec2:DeleteSecurityGroup', '*'],
  ],
  watch_evidence: [
    ['s3:GetObject', `arn:aws:s3:::travel-pulse-watch-${OPS}/team2/runs/2026-12-15/120000.json`],
    ['s3:PutObject', `arn:aws:s3:::travel-pulse-watch-${OPS}/team1/state.json`],
    ['s3:DeleteObject', `arn:aws:s3:::travel-pulse-watch-${OPS}/team1/state.json`],
    ['s3:ListBucket', `arn:aws:s3:::travel-pulse-watch-${OPS}`],
  ],
  watch_notify: [
    ['sns:Publish', `arn:aws:sns:${R}:${OPS}:tp-ops-watch`],
    ['sns:Subscribe', `arn:aws:sns:${R}:${OPS}:tp-ops-watch`],
    ['sns:SetTopicAttributes', `arn:aws:sns:${R}:${OPS}:tp-ops-watch`],
  ],
  watch_image: [
    ['ecr:BatchGetImage', `arn:aws:ecr:${R}:${OPS}:repository/travel-pulse/watch`],
    ['ecr:PutImage', `arn:aws:ecr:${R}:${OPS}:repository/travel-pulse/watch`],
  ],
  audit_config: [
    ['config:StopConfigurationRecorder', '*'],
    ['config:DeleteConfigurationRecorder', '*'],
    ['config:PutConfigurationRecorder', '*'],
    ['config:DeleteDeliveryChannel', '*'],
    ['config:PutDeliveryChannel', '*'],
    ['config:PutRetentionConfiguration', '*'],
    ['cloudtrail:StopLogging', '*'],
    ['cloudtrail:DeleteTrail', '*'],
    ['cloudtrail:UpdateTrail', '*'],
    ['cloudtrail:PutEventSelectors', '*'],
    ['iam:DeleteServiceLinkedRole', `arn:aws:iam::${A}:role/aws-service-role/config.amazonaws.com/AWSServiceRoleForConfig`],
  ],
  audit_store: [
    ['s3:GetObject', `arn:aws:s3:::tp-team1-audit-${A}/AWSLogs/${A}/Config/ap-northeast-1/2026/12/15/x.json.gz`],
    ['s3:DeleteObject', `arn:aws:s3:::tp-team1-audit-${A}/AWSLogs/${A}/Config/ap-northeast-1/2026/12/15/x.json.gz`],
    ['s3:PutObject', `arn:aws:s3:::tp-team1-audit-${A}/x`],
    ['s3:ListBucket', `arn:aws:s3:::tp-team1-audit-${A}`],
    ['s3:DeleteBucket', `arn:aws:s3:::tp-team1-audit-${A}`],
    ['s3:PutBucketPolicy', `arn:aws:s3:::tp-team1-audit-${A}`],
    ['s3:PutLifecycleConfiguration', `arn:aws:s3:::tp-team1-audit-${A}`],
  ],
};
{
  const title = '運営の仕組み（参加者に触らせない）';
  const got = idsOf(title);
  compare(title, new Set(Object.keys(OPS_GUARD)), got);
  const r = rows(title) ?? [];
  const h = rows.header ?? [];
  const cFile = h.indexOf('根拠（ファイル）'), cMark = h.indexOf('目印（正規表現）'), cSid = h.indexOf('止めている権限');
  if (r.length > 0 && (cFile < 0 || cMark < 0 || cSid < 0)) bad(`「${title}」に「根拠（ファイル）」「目印（正規表現）」「止めている権限」の列が無い`);
  const bySid = new Map((Array.isArray(pol.Statement) ? pol.Statement : []).map((s) => [s.Sid, s]));
  const list = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
  const glob = (p) => new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
  if (cFile >= 0 && cMark >= 0 && cSid >= 0) for (const c of r) {
    const k = id(c[0]); if (!k || !(k in OPS_GUARD)) continue;
    const file = c[cFile], pat = id(c[cMark]);
    let body = null;
    try { body = fs.readFileSync(path.join(ROOT, file || '-'), 'utf8'); } catch (e) { bad(`仕組み ${k}: 根拠のファイルが読めない: ${file}`); }
    if (body !== null) {
      if (!pat) bad(`仕組み ${k}: 目印が \`…\` で書かれていない`);
      else { try { if (!new RegExp(pat, 'm').test(body)) bad(`仕組み ${k}: ${file} に目印 ${pat} が無い（名前を変えたなら拒否の資源の形と台帳を直す）`); } catch (e) { bad(`仕組み ${k}: 目印が正規表現として読めない: ${pat}`); } }
    }
    const sids = [...(c[cSid] || '').matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    for (const x of sids) if (!bySid.has(x)) bad(`仕組み ${k}: 「止めている権限」の ${x} が権限の案に無い`);
    const deny = sids.map((x) => bySid.get(x)).filter((s) => s && s.Effect === 'Deny' && !s.Condition);
    for (const [a, res] of OPS_GUARD[k]) {
      const hit = deny.some((s) => list(s.Action).some((p) => glob(p).test(a)) && list(s.Resource).some((p) => glob(p).test(res)));
      if (!hit) bad(`仕組み ${k}: 参加者が ${a}（${res}）でできてしまう（「止めている権限」に書いた Deny で止まっていない）`);
    }
  }
}

// ⑦ 引き継ぎの1枚に台帳の ID が全部ある（説明の書き忘れを止める。外した行も「外した」と書いておく）
{
  let ho = null;
  try { ho = fs.readFileSync(HANDOVER, 'utf8'); } catch (e) { bad('引き継ぎの1枚が読めない: ' + HANDOVER); }
  if (ho !== null) {
    const titles = ['仕込んだ障害', 'アプリ側の課題（コードの中・運営が意図して出すもの）', '規定値で固定したもの', '参加者に許した操作', '参加者に禁止した操作', '運営の仕組み（参加者に触らせない）'];
    let n = 0;
    for (const t of titles) {
      const r = rows(t);
      if (r === null) { bad(`台帳に「## ${t}」が無い（引き継ぎの突き合わせ）`); continue; }
      for (const c of r) {
        const v = id(c[0]); if (!v) continue;
        n++;
        if (!ho.includes('`' + v + '`')) bad(`引き継ぎ: 台帳の ${v}（${t}）が docs/kodaka-handover.md に無い（何か・見え方・正解・判定・資料を1行足す）`);
      }
    }
    if (n === 0) bad('引き継ぎ: 台帳から ID を1つも読めない');
  }
}

if (ng) { console.log(`結果: NG ${ng} 件（docs/contest-register.md を直す）`); process.exit(1); }
console.log('OK 仕込み台帳と、権限の案・規定値・仕掛け・引き継ぎの1枚が一致');
EOF
