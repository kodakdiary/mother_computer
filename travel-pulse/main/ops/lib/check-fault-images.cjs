// 仕掛けだけの計画（ops/teams.sh plan --fault-only。X12）で、タスク定義のイメージをコンテナの名前ごとに確かめる。
// 計画の文字（plan.txt）では見分けられない（12/11 夜 team6）：Terraform はコンテナの配列を並び順で突き合わせて表示するので、
// 仕掛けの同居コンテナ（proxy・agent）が足される・版が変わると「~ image = "…api:<前>" -> "…api:<後>"」の行が出る。
// その行がアプリのコンテナのものか同居コンテナのものかは文字からは分からず、同居コンテナの版の変化を「アプリの版が変わる」と止めていた。
// ここでは terraform show -json の前（state）と後（設定）を、コンテナの名前で見る：
//   アプリのコンテナ（api・worker＝travel-pulse/api、web＝travel-pulse/web）は前も後も固定した版（運営の置き場）だけ
//   仕掛けの同居コンテナ（proxy・agent。infra/modules/app-env/faults.tf）は、後が travel-pulse/api:<fault_helper_tag>。前（外す・入れ替える古い同居コンテナ）は運営の置き場の版なら何でもよい
//   それ以外の名前のコンテナが travel-pulse/api・web のイメージを使う、値が読めない・決まらない（known after apply）ものは NG（黙って通さない）
//
//   node ops/lib/check-fault-images.cjs <計画の JSON> <固定した版> <仕掛けの版（空でよい）> <運営のアカウント（12桁）>
//   出力: 1行目「OK|NG」、2行目以降に理由（1行1件）。終了コード 0=OK 2=NG・読めない
'use strict';
const fs = require('node:fs');

const [file, pin, helper = '', account] = process.argv.slice(2);
const out = (verdict, reasons) => {
  process.stdout.write([verdict, ...reasons].join('\n') + '\n');
  process.exit(verdict === 'OK' ? 0 : 2);
};
const TAG = /^(p-team[1-6]-)?[0-9a-f]{7,40}$/;
if (!file || !TAG.test(pin || '') || !(helper === '' || /^[0-9a-f]{7,40}$/.test(helper)) || !/^[0-9]{12}$/.test(account || '')) {
  out('NG', ['使い方: check-fault-images.cjs <計画の JSON> <固定した版> <仕掛けの版（空でよい）> <運営のアカウント（12桁）>']);
}
let plan;
try {
  plan = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch {
  out('NG', ['計画の中身（JSON）を読めない']);
}
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
if (!isObj(plan) || !Array.isArray(plan.resource_changes)) out('NG', ['計画の中身（JSON）に resource_changes が無い']);

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const reg = `${account}\\.dkr\\.ecr\\.[a-z0-9-]+\\.amazonaws\\.com`;
const image = (repo, tag) => new RegExp(`^${reg}/travel-pulse/${repo}:${esc(tag)}$`);
const APP = new Map([['api', 'api'], ['worker', 'api'], ['web', 'web']]);
const HELPERS = new Set(['proxy', 'agent']);
const OURS = /\/travel-pulse\/(api|web)(?:[:@]|$)/;
const tagOf = (img) => {
  const tag = typeof img === 'string' ? img.split(':').at(-1) : '';
  return TAG.test(tag) ? tag : '（対象外のイメージ）';
};

const app = [];
const other = [];
for (const rc of plan.resource_changes) {
  if (!isObj(rc) || rc.type !== 'aws_ecs_task_definition') continue;
  const ch = rc.change;
  if (!isObj(ch)) { other.push(`${rc.address}：変更の中身が無い`); continue; }
  const task = rc.name ?? rc.address?.split('.').at(-1);
  if (APP.has(task) && ch.before && !ch.after) {
    other.push(`${rc.address}：アプリのタスク定義が削除される`);
  }
  for (const side of ['before', 'after']) {
    const v = ch[side];
    if (v === null || v === undefined) continue; // 作る（前が無い）・消す（後が無い）
    if (side === 'after' && isObj(ch.after_unknown) && ch.after_unknown.container_definitions) {
      other.push(`${rc.address}：コンテナの定義が反映まで決まらない（版を確かめられない）`); continue;
    }
    let defs;
    try {
      defs = typeof v.container_definitions === 'string' ? JSON.parse(v.container_definitions) : v.container_definitions;
    } catch { defs = null; }
    if (!Array.isArray(defs)) { other.push(`${rc.address}：${side === 'before' ? '今' : '計画後'}のコンテナの定義を読めない`); continue; }
    if (APP.has(task) && defs.filter(c => c?.name === task).length !== 1) {
      other.push(`${rc.address}：${side === 'before' ? '今' : '計画後'}のアプリのコンテナを特定できない`);
    }
    for (const c of defs) {
      const name = isObj(c) ? c.name : undefined;
      const img = isObj(c) ? c.image : undefined;
      const where = `${rc.address} の ${name ?? '名前なし'}（${side === 'before' ? '今' : '計画後'}）`;
      if (APP.has(name)) {
        if (typeof img !== 'string' || !image(APP.get(name), pin).test(img)) app.push(`${where} ${tagOf(img)}`);
      } else if (typeof name === 'string' && HELPERS.has(name)) {
        if (side === 'after') {
          if (!helper) other.push(`${where}：仕掛けの版（TF_VAR_fault_helper_tag）が空なのに同居コンテナがある`);
          else if (typeof img !== 'string' || !image('api', helper).test(img)) other.push(`${where}：同居コンテナの版 ${tagOf(img)} が仕掛けの版 ${helper} でない`);
        } else if (typeof img !== 'string' || !new RegExp(`^${reg}/travel-pulse/api:[0-9a-f]{7,40}$`).test(img)) {
          other.push(`${where}：今の同居コンテナが運営の置き場の版でない`);
        }
      } else if (typeof img !== 'string' || OURS.test(img)) {
        other.push(`${where}：アプリでも仕掛けでもないコンテナが travel-pulse のイメージを使うか、イメージが未確定`);
      }
    }
  }
}
const reasons = [];
if (app.length) reasons.push(`仕掛けだけの計画なのにアプリの版が変わる（固定した版 ${pin}・${app.join('、')}）`);
reasons.push(...other);
out(reasons.length ? 'NG' : 'OK', reasons);
