// 障害を入れる計画（final-check-1213 手順4b・ops/teams.sh plan --tag … --fault-change）の許可リスト照合。
// 4b は版を変えずに課題の仕掛けを入れる計画なので、計画の変更（resource_changes のうち no-op・read 以外）を1件ずつ
// 「仕掛けで起きると分かっている変更」と突き合わせ、1件でも外れれば NG にする（12/12 GPT 3回目：「要確認」の一言では
// 許可した削除と想定外の変更を区別できない）。計画の文字ではなく中身（terraform show -json）を見る。
//
// 許可する変更（仕掛けの設定 TF_VAR_faults で on のものだけ）：
//   no_watch    … 運営の警報7つ（monitoring.tf の count 付き aws_cloudwatch_metric_alarm）の delete
//                 ロググループ（ecs.tf の aws_cloudwatch_log_group.this）の update で、変わるのが retention_in_days（→1）だけ
//   waste       … faults.tf の aws_eip.spare・aws_ebs_volume.spare・aws_ebs_snapshot.spare の create
//   cpu_steal・worker_slow・db_delay・cache_delay
//               … api・worker のタスク定義の置き換え（コンテナの版は ops/lib/check-fault-images.cjs で照合：アプリは固定した版、同居コンテナは仕掛けの版）
//                 同じタスク定義を置き換える ECS サービスの update で、変わるのが task_definition だけ。
//                 ただし今のサービスが Terraform のタスク定義に向いていること（参加者の自動反映の版を戻す計画は NG。4b は運営版に戻した後に流す前提）
//   db_maxconn  … aws_db_parameter_group.this の update で、変わるのが max_connections の parameter だけ
//   それ以外（DB・キャッシュ・キュー・ユーザープール・CloudFront・ネットワーク・見張りのタスク定義・ここに無い仕掛け queue_retry・alb_strict など）は全部 NG
//
//   node ops/lib/check-fault-plan.cjs <計画の JSON> <固定した版> <仕掛けの版> <運営のアカウント（12桁）> <仕掛けの設定（JSON）>
//   出力: 1行目「OK|NG」、2行目以降に理由（NG）か許可した変更の要約（OK）。終了コード 0=OK 2=NG・読めない
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const [file, pin, helper = '', account, faultsArg] = process.argv.slice(2);
const out = (verdict, lines) => {
  process.stdout.write([verdict, ...lines].join('\n') + '\n');
  process.exit(verdict === 'OK' ? 0 : 2);
};
if (!file || !/^(p-team[1-6]-)?[0-9a-f]{7,40}$/.test(pin || '') || !(helper === '' || /^[0-9a-f]{7,40}$/.test(helper))
  || !/^[0-9]{12}$/.test(account || '') || !faultsArg) {
  out('NG', ['使い方: check-fault-plan.cjs <計画の JSON> <固定した版> <仕掛けの版> <運営のアカウント（12桁）> <仕掛けの設定（JSON）>']);
}
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
let faults;
try { faults = JSON.parse(faultsArg); } catch { faults = null; }
if (!isObj(faults)) out('NG', ['仕掛けの設定（TF_VAR_faults）を読めない']);
let plan;
try { plan = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { out('NG', ['計画の中身（JSON）を読めない']); }
if (!isObj(plan) || !Array.isArray(plan.resource_changes)) out('NG', ['計画の中身（JSON）に resource_changes が無い']);
if (plan.complete === false || plan.errored === true || !plan.resource_changes.every(isObj)) {
  out('NG', ['計画が未完了、またはリソース変更に読めない行がある']);
}

const num = (k) => (typeof faults[k] === 'number' ? faults[k] : 0);
const on = {
  no_watch: faults.no_watch === true,
  waste: faults.waste === true,
  sidecar: num('cpu_steal') > 0 || num('worker_slow') > 0 || num('db_delay') > 0 || num('cache_delay') > 0,
  db_maxconn: num('db_maxconn') > 0,
};
const ALARMS = new Set(['alb_5xx', 'api_unhealthy', 'api_latency', 'dlq', 'queue_age', 'db_cpu', 'db_storage']);
const WASTE = new Set(['aws_eip', 'aws_ebs_volume', 'aws_ebs_snapshot']);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const is = (actions, ...want) => Array.isArray(actions) && actions.length === want.length && want.every((w, i) => actions[i] === w);
const isReplace = (a) => is(a, 'delete', 'create') || is(a, 'create', 'delete');
// update で値が変わる（または反映まで決まらない）属性の名前
const changedKeys = (ch) => {
  const b = isObj(ch.before) ? ch.before : {};
  const a = isObj(ch.after) ? ch.after : {};
  const u = isObj(ch.after_unknown) ? ch.after_unknown : {};
  return [...new Set([...Object.keys(b), ...Object.keys(a), ...Object.keys(u)])]
    .filter((k) => !same(b[k], a[k]) || unknown(u[k])).sort();
};
// after_unknown は入れ子の block を [{}] のように「決まらない所なし」でも持つ。true がどこかにあるときだけ「決まらない」
const unknown = (v) => v === true || (Array.isArray(v) ? v.some(unknown) : isObj(v) && Object.values(v).some(unknown));

const all = plan.resource_changes;
const tdArn = new Map(); // Terraform が持つタスク定義（state）の ARN：名前 → ARN
const replacing = new Map();
for (const rc of all) {
  if (rc.mode === 'managed' && rc.module_address === 'module.env' && rc.type === 'aws_ecs_task_definition' && rc.index === undefined && isObj(rc.change?.before)) {
    tdArn.set(rc.name, rc.change.before.arn);
    if (isReplace(rc.change.actions)) replacing.set(rc.name, rc.change);
  }
}

const bad = [];
const okCount = new Map();
const allow = (label) => okCount.set(label, (okCount.get(label) || 0) + 1);
let replacedTd = false;
for (const rc of all) {
  const ch = rc.change;
  const addr = typeof rc.address === 'string' ? rc.address : '（名前なし）';
  if (!isObj(ch) || !Array.isArray(ch.actions)) { bad.push(`${addr}：変更の中身が無い`); continue; }
  const act = ch.actions;
  if (is(act, 'no-op')) continue;
  if (rc.mode === 'data' && is(act, 'read')) continue; // 読むだけ（何も変えない）
  const what = `${addr}（${act.join('+')}）`;
  if (rc.mode !== 'managed' || rc.module_address !== 'module.env') { bad.push(`${what}：許可リストに無い`); continue; }
  const t = rc.type, n = rc.name, i = rc.index;

  if (t === 'aws_cloudwatch_metric_alarm' && ALARMS.has(n) && i === 0 && is(act, 'delete')) {
    if (on.no_watch) { allow('警報を消す（no_watch）'); continue; }
    bad.push(`${what}：no_watch を入れないのに運営の警報を消す`); continue;
  }
  if (t === 'aws_cloudwatch_log_group' && n === 'this' && is(act, 'update')) {
    const k = changedKeys(ch);
    if (on.no_watch && ['api', 'web', 'worker'].includes(i) &&
        same(k, ['retention_in_days']) && ch.after?.retention_in_days === 1) { allow('ログの保存を1日に（no_watch）'); continue; }
    bad.push(`${what}：ログの保存を1日にする以外の変更（${k.join(',') || '中身なし'}）`); continue;
  }
  if (WASTE.has(t) && n === 'spare' && i === 0 && is(act, 'create')) {
    if (on.waste) { allow('使っていない資源を作る（waste）'); continue; }
    bad.push(`${what}：waste を入れないのに使っていない資源を作る`); continue;
  }
  if (t === 'aws_ecs_task_definition' && (n === 'api' || n === 'worker') && i === undefined && isReplace(act)) {
    if (on.sidecar) { replacedTd = true; allow('タスク定義の置き換え（同居コンテナ）'); continue; }
    bad.push(`${what}：同居コンテナを使う仕掛けが無いのにタスク定義を置き換える`); continue;
  }
  if (t === 'aws_ecs_service' && ['api', 'web', 'worker'].includes(n) && i === undefined && is(act, 'update')) {
    const k = changedKeys(ch);
    if (!same(k, ['task_definition'])) { bad.push(`${what}：版の付け替え以外の変更（${k.join(',')}）`); continue; }
    const cur = ch.before?.task_definition;
    if (typeof cur !== 'string' || cur !== tdArn.get(n)) {
      bad.push(`${what}：今のサービスが Terraform のタスク定義（${tdArn.get(n) ?? '不明'}）でなく ${cur ?? '不明'} に向いている＝参加者の自動反映などの版を戻す（運営版に戻してから計画し直す）`); continue;
    }
    // 同じ構成のタスク定義を置き換えるとき、新しい ARN は通常 apply まで未確定。
    const replacement = replacing.get(n);
    const target = ch.after?.task_definition;
    const matches = replacement && (ch.after_unknown?.task_definition === true
      ? replacement.after_unknown?.arn === true && target == null
      : typeof target === 'string' && target === replacement.after?.arn);
    if (!matches) { bad.push(`${what}：同じサービスのタスク定義の置き換えと一致しない`); continue; }
    allow('ECS サービスの版の付け替え'); continue;
  }
  if (t === 'aws_db_parameter_group' && n === 'this' && is(act, 'update') && on.db_maxconn) {
    const k = changedKeys(ch);
    const rest = (v) => (Array.isArray(v) ? v.filter((p) => !(isObj(p) && p.name === 'max_connections')) : null);
    const sort = (v) => v && [...v].map((p) => JSON.stringify(p)).sort();
    const limits = Array.isArray(ch.after?.parameter) ? ch.after.parameter.filter(p => p?.name === 'max_connections') : [];
    if (same(k, ['parameter']) && !unknown(ch.after_unknown?.parameter) && limits.length === 1 &&
        limits[0].value === String(faults.db_maxconn) && limits[0].apply_method === 'pending-reboot' &&
        rest(ch.before?.parameter) && same(sort(rest(ch.before.parameter)), sort(rest(ch.after?.parameter)))) {
      allow('DB の接続数の上限（db_maxconn）'); continue;
    }
    bad.push(`${what}：接続数の上限以外の変更（${k.join(',')}）`); continue;
  }
  bad.push(`${what}：許可リストに無い`);
}

// タスク定義のコンテナの版（アプリは固定した版・同居コンテナは仕掛けの版）。check-fault-images.cjs をそのまま使う
if (replacedTd || all.some((rc) => rc.type === 'aws_ecs_task_definition' && isObj(rc.change) && !is(rc.change.actions, 'no-op'))) {
  const r = spawnSync(process.execPath, [path.join(__dirname, 'check-fault-images.cjs'), file, pin, helper, account], { encoding: 'utf8' });
  const lines = String(r.stdout || '').split('\n').filter(Boolean);
  if (r.status !== 0) bad.push(...(lines.length > 1 ? lines.slice(1) : ['コンテナの版の検査（check-fault-images）が動かない']));
}

if (bad.length) out('NG', bad);
out('OK', [[...okCount].map(([k, v]) => `${k} ${v}`).join('・') || '変更なし']);
