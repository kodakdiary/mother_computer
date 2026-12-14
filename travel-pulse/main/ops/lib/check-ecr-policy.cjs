// 置き場（ECR）の取り出しの許可（リポジトリポリシー）を JSON として確かめる（ops/acct-check.sh が使う）。
//   node ops/lib/check-ecr-policy.cjs <アカウント ID> <実行ロールの ARN>  （ポリシーの本文は標準入力）
// 合格の条件（infra/shared が作る形と同じ。文字列が含まれるかではなく、文ごとに見る）：
//   ・すべての文が Allow で、操作は取り出しの3つ（BatchGetImage・GetDownloadUrlForLayer・BatchCheckLayerAvailability）の中だけ
//   ・すべての文が、相手をアカウント（:root）で書き、条件 ArnEquals aws:PrincipalArn でチームの実行ロール（tp-teamN-ecs-execution）に絞っている
//   ・NotAction・NotPrincipal・相手 "*" が無い（広い許可が混ざっていない）
//   ・指定のアカウントと実行ロールが、同じ文の中にそろっている
// 合格なら "OK" を出して 0。だめなら理由を1行出して 1
"use strict";
const [acct, role] = process.argv.slice(2);
const PULL = new Set(["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]);
const ROLE_RE = /^arn:aws:iam::\d{12}:role\/tp-team[1-6]-ecs-execution$/;
const ROOT_RE = /^arn:aws:iam::\d{12}:root$/;
const arr = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
let text = "";
process.stdin.on("data", (c) => (text += c));
process.stdin.on("end", () => {
  const fail = (m) => { console.log(m); process.exit(1); };
  let doc;
  try { doc = JSON.parse(text.trim()); } catch { fail("JSON として読めない（許可がまだ無い・読めない）: " + text.trim().split("\n").pop().slice(0, 160)); }
  const sts = arr(doc.Statement);
  if (sts.length === 0) fail("文が無い");
  let found = false;
  for (const [i, st] of sts.entries()) {
    const n = `文${i + 1}（${st.Sid || "名前なし"}）`;
    if (st.Effect !== "Allow") fail(`${n}: Allow ではない`);
    if (st.NotAction || st.NotPrincipal || st.NotResource) fail(`${n}: NotAction・NotPrincipal・NotResource がある（広すぎる）`);
    const acts = arr(st.Action);
    if (acts.length === 0 || !acts.every((a) => PULL.has(a))) fail(`${n}: 取り出し以外の操作がある（${acts.join(",")}）`);
    const prin = st.Principal === "*" ? ["*"] : arr(st.Principal && st.Principal.AWS);
    if (prin.length === 0 || !prin.every((p) => ROOT_RE.test(p))) fail(`${n}: 相手がアカウント（:root）だけではない（${prin.join(",")}）`);
    const cond = st.Condition && st.Condition.ArnEquals && arr(st.Condition.ArnEquals["aws:PrincipalArn"]);
    if (!cond || cond.length === 0) fail(`${n}: 実行ロールで絞る条件（ArnEquals aws:PrincipalArn）が無い＝アカウントの誰でも取り出せる`);
    if (!cond.every((r) => ROLE_RE.test(r))) fail(`${n}: 条件にチームの実行ロール以外がある（${cond.join(",")}）`);
    const others = Object.keys(st.Condition).filter((k) => k !== "ArnEquals");
    if (others.length) fail(`${n}: 想定外の条件がある（${others.join(",")}）`);
    if (prin.includes(`arn:aws:iam::${acct}:root`) && cond.includes(role)) found = true;
  }
  if (!found) fail(`${role} を、アカウント ${acct} と同じ文で許していない`);
  console.log("OK");
});
