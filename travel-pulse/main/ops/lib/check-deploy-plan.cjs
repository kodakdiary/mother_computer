// 参加者の版を入れる計画（terraform show -json の出力）が「タスク定義の入れ替えとサービスの更新だけ」かを確かめる。
// ops/participant-deploy.sh が使う。teams.sh の表（作る・変える・消すの数とデータが消えるか）より厳しく、
// 中身まで見る：タスク定義はイメージ以外の値が1つも変わらないこと（環境変数・役割・CPU・メモリ・ログの行き先など）、
// サービスは向け先のタスク定義以外が変わらないこと（台数が戻るのは「要確認」）、それ以外の資源は1つも動かないこと。
// 形が欠けている・読めないものは「変更なし」と見なさずに NG にする（12/9 GPT の再レビュー⑨：actions の無い行が「変更なし」、
// 無関係な向け先・未確定のネットワークが OK になっていた）。
// サービスは1つずつ、計画の後に「指定の版のタスク定義」を向くかで見る（12/9 GPT の再レビュー⑩）：
//   入れ替え（タスク定義を作り直し、サービスが付いていく）／向け直し（作り直さない Terraform のタスク定義へ戻す＝要確認）／
//   そのまま（no-op で、もう指定の版のタスク定義を向いている）。途中で止まった後の「一部だけ戻す」計画もこれで通る。
//
//   node ops/lib/check-deploy-plan.cjs <計画の JSON> <環境> <タグ> <承認した置き場>
//   承認した置き場：運営アカウントの ECR（例 481116707014.dkr.ecr.ap-northeast-1.amazonaws.com）。
//   イメージは「<置き場>/travel-pulse/<api|web>:<タグ>」と完全に一致しなければ NG（タグの末尾だけでは判定しない）
//   出力: 1行目「OK|要確認|NG」、2行目以降に理由（1行1件）。終了コード 0=OK 1=要確認 2=NG・読めない
'use strict';
const fs = require('node:fs');

const [file, env, tag, registry] = process.argv.slice(2);
const out = (verdict, reasons) => {
  process.stdout.write([verdict, ...reasons].join('\n') + '\n');
  process.exit(verdict === 'OK' ? 0 : verdict === '要確認' ? 1 : 2);
};
if (!file || !/^team[1-6]$/.test(env || '') || !/^(p-team[1-6]-)?[0-9a-f]{7,40}$/.test(tag || '') ||
    !/^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com$/.test(registry || '')) {
  out('NG', ['使い方: check-deploy-plan.cjs <計画の JSON> <team1〜6> <タグ> <承認した置き場（<12桁>.dkr.ecr.<region>.amazonaws.com）>']);
}
let plan;
try {
  plan = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (e) {
  out('NG', [`計画の JSON を読めない（${e.message}）`]);
}
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
if (!isObj(plan) || !Array.isArray(plan.resource_changes)) out('NG', ['計画の JSON に resource_changes が無い（terraform show -json の出力か確かめる）']);

// 値の比べ方：AWS が返す既定値（空の配列・0・null・false）と、設定に書かない項目の違いは差にしない。
// 名前を持つものの配列（環境変数・秘密）は並び順を問わない（AWS は並びを保たない）
const isEmpty = (v) =>
  v === null || v === undefined || v === false || v === 0 || v === '' ||
  (Array.isArray(v) && v.length === 0) || (isObj(v) && Object.keys(v).length === 0);
function canon(v) {
  if (Array.isArray(v)) {
    const a = v.map(canon).filter((x) => !isEmpty(x));
    if (a.every((x) => x && typeof x === 'object' && typeof x.name === 'string')) a.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
    return a;
  }
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).sort()) {
      const c = canon(v[k]);
      if (!isEmpty(c)) o[k] = c;
    }
    return o;
  }
  return v;
}
const norm = (v) => {
  const c = canon(v);
  return isEmpty(c) ? null : c;
};
const same = (a, b) => JSON.stringify(norm(a)) === JSON.stringify(norm(b));
// AWS が足す値：awsvpc では hostPort が containerPort と同じ値で返る（設定に書かなくても同じ意味）
const containerNorm = (c) => {
  const o = Object.fromEntries(Object.entries(c).filter(([k]) => k !== 'image'));
  if (Array.isArray(o.portMappings)) {
    o.portMappings = o.portMappings.map((p) => {
      const q = { ...p };
      if (q.hostPort === q.containerPort) delete q.hostPort;
      return q;
    });
  }
  return o;
};
const parseDefs = (s) => {
  try {
    const v = typeof s === 'string' ? JSON.parse(s) : s;
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
};
// after_unknown の中で true（＝反映するまで値が決まらない）になっている場所を、上の階層の名前つきで集める
// after_unknown で true の葉だけを取り除く（ブロックごとは外さない。同じブロックのほかの値は比べる。12/9 GPT の再レビュー⑩）
function dropUnknown(v, u) {
  if (u === true) return undefined;
  if (Array.isArray(u) && Array.isArray(v)) return v.map((x, i) => dropUnknown(x, u[i]));
  if (isObj(u) && isObj(v)) {
    const o = {};
    for (const k of Object.keys(v)) {
      const r = dropUnknown(v[k], u[k]);
      if (r !== undefined) o[k] = r;
    }
    return o;
  }
  return v;
}
function unknownPaths(u, path = '') {
  if (u === true) return [path];
  if (Array.isArray(u)) return u.flatMap((x, i) => unknownPaths(x, `${path}[${i}]`));
  if (isObj(u)) return Object.entries(u).flatMap(([k, v]) => unknownPaths(v, path ? `${path}.${k}` : k));
  return [];
}

const NG = [];
const WARN = [];
const SVCS = ['api', 'web', 'worker'];
const repoOf = { api: 'travel-pulse/api', worker: 'travel-pulse/api', web: 'travel-pulse/web' };
const wantImage = (s) => `${registry}/${repoOf[s]}:${tag}`;
const ACTS = new Set(['no-op', 'read', 'create', 'update', 'delete']);
// 反映まで決まらなくてよい値（AWS が付ける番号・ARN、設定に書かない項目の既定値）。
// 一覧は AWS provider 6.74.0 の定義で「計算で決まる」項目（12/9 確認）。これ以外が未確定なら NG
const tdUnknownOk = new Set(['arn', 'arn_without_revision', 'id', 'revision', 'tags_all', 'track_latest', 'enable_fault_injection', 'region']);
const tdUnknownPathOk = (p) => tdUnknownOk.has(p) || /^volume\[\d+\]\.configure_at_launch$/.test(p);
// 計算で決まる項目（新しい版の番号・ARN など）は比べない
const tdComputed = new Set(['arn', 'arn_without_revision', 'id', 'revision', 'tags_all', 'track_latest']);
const svcAllowed = new Set(['task_definition']);

const seen = new Map(); // ECS の6つの資源：address → actions
const tdReplaced = new Set();
const noopTd = {}; // 変わらないタスク定義：イメージと ARN
const svcTarget = {}; // サービスの向け先：'new'（同じ計画で作るタスク定義に付いていく）か既知の ARN
const svcNoop = {}; // 変わらないサービス：今の向け先の ARN

for (const [i, rc] of plan.resource_changes.entries()) {
  if (!isObj(rc) || typeof rc.address !== 'string' || !rc.address) {
    NG.push(`resource_changes の ${i} 番目に address が無い（形が違う）`);
    continue;
  }
  const addr = rc.address;
  const ch = rc.change;
  if (!isObj(ch) || !Array.isArray(ch.actions) || ch.actions.length === 0 || !ch.actions.every((a) => ACTS.has(a))) {
    NG.push(`${addr}: 変更の中身（change.actions）が無いか読めない（形が違う計画は「変更なし」と見なさない）`);
    continue;
  }
  const acts = ch.actions;
  const m = /^module\.env\.(aws_ecs_task_definition|aws_ecs_service)\.(api|web|worker)$/.exec(addr);
  if (m) {
    if (seen.has(addr)) NG.push(`${addr}: 計画に2回出てくる（形が違う）`);
    seen.set(addr, acts);
  }
  const noop = acts.length === 1 && (acts[0] === 'no-op' || acts[0] === 'read');
  if (noop) {
    if (!m) continue;
    // ECS の6つは no-op の行も形を確かめて覚える（「変更なし」「向け直し」「そのまま」で、今の版・向け先を確かめる。12/9 GPT の再レビュー⑩）
    if (acts[0] !== 'no-op' || !isObj(ch.after)) {
      NG.push(`${addr}: 変わらない行の形が違う（${acts.join('・')}・変更の後〔after〕${isObj(ch.after) ? 'あり' : 'なし'}）`);
      continue;
    }
    if (m[1] === 'aws_ecs_task_definition') {
      const defs = parseDefs(ch.after.container_definitions);
      const app = defs && defs.find((c) => isObj(c) && c.name === m[2]);
      if (!app || typeof ch.after.arn !== 'string' || !ch.after.arn) {
        NG.push(`${addr}: 変わらないタスク定義の ARN かコンテナ（${m[2]}）の定義が読めない`);
        continue;
      }
      noopTd[m[2]] = { image: String(app.image || ''), arn: ch.after.arn };
    } else {
      if (typeof ch.after.task_definition !== 'string' || !ch.after.task_definition) {
        NG.push(`${addr}: 変わらないサービスの向け先（task_definition）が読めない`);
        continue;
      }
      svcNoop[m[2]] = ch.after.task_definition;
    }
    continue;
  }
  if (!m) {
    NG.push(`タスク定義・サービスの外の資源が動く: ${addr}（${acts.join('・')}）`);
    continue;
  }
  const [, type, svc] = m;
  if (!isObj(ch.before) || !isObj(ch.after) || !isObj(ch.after_unknown)) {
    NG.push(`${addr}: 変更の前（before）・後（after）・未確定の値（after_unknown）のどれかが無い（形が違う）`);
    continue;
  }
  const { before, after } = ch;
  const unk = unknownPaths(ch.after_unknown);
  const au = ch.after_unknown;
  if (type === 'aws_ecs_task_definition') {
    const replace = acts.length === 2 && acts.includes('delete') && acts.includes('create');
    if (!replace) {
      NG.push(`${addr}: 入れ替え（作って消す）でない（${acts.join('・')}。環境が立っていない？）`);
      continue;
    }
    const badU = unk.filter((p) => !tdUnknownPathOk(p));
    if (badU.length) NG.push(`${addr}: 反映まで決まらない値がある（${badU.join('・')}）`);
    for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (tdComputed.has(k) || k === 'container_definitions' || au[k] === true) continue;
      if (!same(dropUnknown(before[k], au[k]), dropUnknown(after[k], au[k]))) NG.push(`${addr}: イメージ以外の値が変わる（${k}）`);
    }
    if (after.family !== `tp-${env}-${svc}`) NG.push(`${addr}: 系列（family）が tp-${env}-${svc} でない（${after.family}）`);
    const b = parseDefs(before.container_definitions);
    const a = parseDefs(after.container_definitions);
    if (!b || !a) {
      NG.push(`${addr}: コンテナの定義を読めない`);
      continue;
    }
    // コンテナは前後で同じ顔ぶれ（同居コンテナ＝課題の仕掛けを外す・足す計画は NG。infra/modules/app-env/faults.tf）。
    // 変わってよいのはアプリのコンテナ（名前＝サービス名）のイメージだけ。同居コンテナはイメージも含めて1つも変わらない
    const names = (d) => d.map((c) => (isObj(c) ? String(c.name) : '?')).join(',');
    if (names(b) !== names(a)) {
      NG.push(`${addr}: コンテナの顔ぶれが変わる（前 ${names(b)}・後 ${names(a)}）`);
      continue;
    }
    const ia = a.findIndex((c) => isObj(c) && c.name === svc);
    if (ia < 0) {
      NG.push(`${addr}: アプリのコンテナ（${svc}）が無い`);
      continue;
    }
    for (let j = 0; j < a.length; j++) {
      const nb = j === ia ? containerNorm(b[j]) : containerNorm({ ...b[j], image: undefined, _image: b[j].image });
      const na = j === ia ? containerNorm(a[j]) : containerNorm({ ...a[j], image: undefined, _image: a[j].image });
      if (!same(nb, na)) {
        const keys = new Set([...Object.keys(nb), ...Object.keys(na)]);
        const diff = [...keys].filter((k) => !same(nb[k], na[k])).map((k) => (k === '_image' ? 'image' : k));
        NG.push(`${addr}: ${j === ia ? 'イメージ以外の' : `同居コンテナ ${a[j].name} の`}設定が変わる（${diff.join('・') || '?'}）`);
      }
    }
    const img = String(a[ia].image || '');
    if (img !== wantImage(svc)) NG.push(`${addr}: 新しいイメージが承認した置き場の ${wantImage(svc)} でない（${img || '空'}）`);
    else tdReplaced.add(svc);
  } else {
    if (!(acts.length === 1 && acts[0] === 'update')) {
      NG.push(`${addr}: サービスの更新でない（${acts.join('・')}。作り直しはサービスが止まる）`);
      continue;
    }
    const badU = unk.filter((p) => !svcAllowed.has(p));
    if (badU.length) NG.push(`${addr}: 反映まで決まらない値がある（${badU.join('・')}）`);
    if (unk.includes('task_definition')) svcTarget[svc] = 'new';
    else if (typeof after.task_definition === 'string' && after.task_definition) svcTarget[svc] = after.task_definition;
    else NG.push(`${addr}: 向け先のタスク定義が読めない`);
    for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (svcAllowed.has(k) || au[k] === true || k === 'tags_all') continue;
      if (same(dropUnknown(before[k], au[k]), dropUnknown(after[k], au[k]))) continue;
      if (k === 'desired_count') WARN.push(`${addr}: 台数が ${before[k]} → ${after[k]} に戻る（自動で増えた分が減る。負荷の最中なら待つ）`);
      else NG.push(`${addr}: 向け先のタスク定義以外が変わる（${k}）`);
    }
  }
}

// ECS の6つの資源は、変わらなくても計画に並ぶ（terraform show -json は no-op も並べる）。無ければ計画の形が違う
for (const s of SVCS) {
  for (const t of ['aws_ecs_task_definition', 'aws_ecs_service']) {
    if (!seen.has(`module.env.${t}.${s}`)) NG.push(`module.env.${t}.${s} が計画に無い（team の計画か・形が違わないか確かめる）`);
  }
}
// 設定（configuration）：サービスの向け先は同じ系列のタスク定義（infra/modules/app-env/ecs.tf の task_definition = aws_ecs_task_definition.<名前>.arn）
const envRes = (((((plan.configuration || {}).root_module || {}).module_calls || {}).env || {}).module || {}).resources;
if (!Array.isArray(envRes)) NG.push('計画に設定（configuration の module.env）が無い（サービスの向け先がどのタスク定義かを確かめられない）');
else {
  for (const s of SVCS) {
    const r = envRes.find((x) => isObj(x) && x.address === `aws_ecs_service.${s}`);
    const refs = r && isObj(r.expressions) && isObj(r.expressions.task_definition) && Array.isArray(r.expressions.task_definition.references) ? r.expressions.task_definition.references : null;
    if (!refs || !refs.includes(`aws_ecs_task_definition.${s}.arn`) || refs.some((x) => /^aws_ecs_task_definition\./.test(x) && !x.startsWith(`aws_ecs_task_definition.${s}`))) {
      NG.push(`aws_ecs_service.${s}: 設定の向け先が aws_ecs_task_definition.${s}.arn でない（${refs ? refs.join('・') : '読めない'}）`);
    }
  }
}
if (NG.length) out('NG', [...NG, ...WARN]);

// サービスごとに、計画の後に指定の版のタスク定義を向くか（12/9 GPT の再レビュー⑩：「変更なし」でもサービスの向け先を見る・一部だけ戻す計画を通す）
const how = {};
const bad = [];
for (const s of SVCS) {
  const n = noopTd[s];
  if (tdReplaced.has(s)) {
    // 入れ替え：同じ計画で作り直す自分の系列のタスク定義に付いていく
    if (svcTarget[s] === 'new') how[s] = '入れ替え';
    else bad.push(`${s}: サービスの向け先が、この計画で作る tp-${env}-${s} のタスク定義でない（${svcTarget[s] || (svcNoop[s] ? '変わらない' : '読めない')}）`);
    continue;
  }
  if (!n) {
    bad.push(`${s}: タスク定義が入れ替わらず、変わらない行も読めない`);
    continue;
  }
  if (n.image !== wantImage(s)) {
    bad.push(`${s}: 戻り先のイメージ（変わらないタスク定義の版）が ${wantImage(s)} でない（${n.image || '読めない'}）`);
    continue;
  }
  if (svcTarget[s] === 'new') bad.push(`${s}: タスク定義は変わらないのに、向け先が決まらない`);
  else if (svcTarget[s] !== undefined) {
    // 向け直し：作り直さない Terraform のタスク定義へ戻す（Terraform の外で入った版・途中で止まった版を戻す）
    if (svcTarget[s] === n.arn) how[s] = '向け直し';
    else bad.push(`${s}: 向け先が Terraform のタスク定義（指定の版）でない（${svcTarget[s]}）`);
  } else if (svcNoop[s] !== undefined) {
    // そのまま：もう指定の版のタスク定義を向いている
    if (svcNoop[s] === n.arn) how[s] = 'そのまま';
    else bad.push(`${s}: 変更なしだが、サービスが指定の版のタスク定義を向いていない（${svcNoop[s]}）`);
  } else bad.push(`${s}: サービスの行が読めない`);
}
if (bad.length) out('NG', [...bad, ...WARN]);
const list = (h) => SVCS.filter((s) => how[s] === h);
const desc = ['入れ替え', '向け直し', 'そのまま'].filter((h) => list(h).length).map((h) => `${h}＝${list(h).join('・')}`).join('／');
if (list('そのまま').length === 3) out('OK', ['変更なし（もうこの版で動いている）']);
if (list('向け直し').length) {
  out('要確認', [`サービスを Terraform の版（タスク定義は作り直さない）へ戻す計画＝Terraform の外で入った版・途中で止まった版を戻す（${desc}）`, ...WARN]);
}
if (WARN.length) out('要確認', [desc, ...WARN]);
out('OK', [list('入れ替え').length === 3 ? 'タスク定義3つの入れ替え（イメージだけ・承認した置き場）とサービス3つの向け先の更新だけ' : `タスク定義の入れ替え（イメージだけ・承認した置き場）とサービスの向け先の更新だけ（${desc}）`]);
