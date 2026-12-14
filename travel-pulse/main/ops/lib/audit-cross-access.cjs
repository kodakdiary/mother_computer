// ops/audit-cross-access.sh の集計（読むだけ。AWS は呼ばない）。
//   node ops/lib/audit-cross-access.cjs analyze < 取ってきたページ（下の形） > 結果の JSON
//   node ops/lib/audit-cross-access.cjs table   < 結果の JSON                 （表を出す。終わりの値 0＝見つからない・1＝見つかった・3＝読めないアカウントがある）
//
// analyze の入力（行の頭が ## の行が区切り。ほかは直前の ##PAGE の中身＝lookup-events の JSON そのまま）：
//   ##PARAM <名前> <値…>        from / to（UTC）・mgmt（管理アカウント）・regions・ops（運営アカウント）
//   ##ENV <環境> <アカウント>    ops/envs.conf の行
//   ##EXCEPT <ユーザー名>        ops/sso-exceptions.conf（外せない人）
//   ##MEMBER <ユーザー名> <team>  名簿（--members。任意）
//   ##ALLOW <役割名の形>          --allow-role（* が使える）
//   ##ACCOUNT <アカウント> ok|ng
//   ##ERR <アカウント> <理由…>
//   ##PAGE <アカウント> <リージョン> <番号>
// ページは1枚ずつ読んで捨てる（大会の4日分は数十万件になりうるので全部を覚えない）
'use strict';
const readline = require('node:readline');

const mode = process.argv[2];

function jst(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return new Date(d.getTime() + 9 * 3600e3).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '') + ' JST';
}
function globRe(g) {
  return new RegExp('^' + g.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
}
function lastSeg(arn) { return String(arn || '').split('/').pop(); }
function acctOfArn(arn) { const m = /^arn:aws[a-z-]*:(?:iam|sts)::(\d{12}):/.exec(String(arn || '')); return m ? m[1] : ''; }
function addCap(arr, v, cap) { if (v && !arr.includes(v) && arr.length < cap) arr.push(v); }

async function analyze() {
  const P = { regions: [] };
  const envAcct = {};            // 環境 → アカウント
  const exceptUsers = new Set();
  const members = {};            // ユーザー（小文字） → team
  let haveMembers = false;
  const allow = [];
  const accounts = {};           // アカウント → 結果
  const seenParticipant = {};    // ユーザー（小文字） → Set(アカウント)
  let cur = null, buf = [];

  const acctNames = (a) => Object.keys(envAcct).filter((n) => envAcct[n] === a);
  const isContest = (a) => Object.values(envAcct).includes(a);
  const ensure = (a) => (accounts[a] ||= {
    account: a, names: acctNames(a), readOk: false, errors: [], pages: {}, events: 0,
    orgAccessAssumeRole: [], principals: {}, _ids: new Set(),
  });

  function roleRule(role, roleAcct, recipient, session) {
    const E = acctNames(roleAcct);
    const isOps = roleAcct === P.ops;
    const user = String(session || '').toLowerCase();
    if (!isContest(roleAcct)) return ['finding', `大会の外のアカウント（${roleAcct || '不明'}）の役割`];
    const cross = roleAcct !== recipient;
    if (/^AWSServiceRoleFor/.test(role)) return ['allowed', 'AWS のサービスの役割'];
    if (role === 'OrganizationAccountAccessRole') return ['finding', '組織の管理の入り口（OrganizationAccountAccessRole）'];
    if (/^AWSReservedSSO_tp-participant_[0-9a-fA-F]+$/.test(role)) {
      if (isOps) return ['finding', '運営アカウントに参加者の役割'];
      if (cross) return ['finding', `参加者の役割（${E.join('/')} のもの）で別のアカウントを操作`];
      seenParticipant[user] ||= new Set(); seenParticipant[user].add(roleAcct);
      if (haveMembers) {
        const t = members[user];
        if (!t) return ['finding', '名簿（--members）に無い人が参加者の役割で入った'];
        if (!E.includes(t)) return ['finding', `ほかのチーム（${t}）の参加者が入った`];
        return ['allowed', `参加者（${t}・名簿で確認）`];
      }
      return ['allowed', '参加者（このアカウントのチームの許可セット。名簿なし＝ほかのチームのアカウントにも入っていないかで判定）'];
    }
    if (/^AWSReservedSSO_tp-participant-rehearsal_/.test(role)) {
      return E.includes('team6') && !cross ? ['allowed', '予行の許可セット（team6）'] : ['finding', '予行の許可セットが team6 の外で使われた'];
    }
    if (/^AWSReservedSSO_AdministratorAccess_/.test(role)) {
      if (exceptUsers.has(user)) return ['finding', '外せない人（ops/sso-exceptions.conf）が運営の入り口（AdministratorAccess）を使った'];
      if (haveMembers && members[user]) return ['finding', `参加者（${members[user]}）が運営の入り口（AdministratorAccess）を使った`];
      return ['allowed', cross ? '運営（AdministratorAccess。別のアカウントから）' : '運営（AdministratorAccess）'];
    }
    if (/^AWSReservedSSO_/.test(role)) return ['finding', '想定外の許可セット'];
    for (const e of E) {
      if (role.startsWith(`tp-${e}-ops-watch`)) return ['allowed', `運営の見張り（${e}）`];
      if (role === `tp-${e}-ecs-execution` || role === `tp-${e}-ecs-task`) return ['allowed', `アプリ（${e}）`];
      if (role === `participant-${e}-deploy` || role === `participant-${e}-execution`) return ['allowed', `参加者のコードの反映（${e}）`];
    }
    if (isOps && /^github-terraform-(plan|apply)$/.test(role)) return ['allowed', '運営の CI（GitHub OIDC）'];
    for (const g of allow) if (globRe(g).test(role)) return ['allowed', `--allow-role ${g}`];
    return ['finding', '想定外の役割'];
  }

  function classify(ct, acct) {
    const ui = ct.userIdentity || {};
    const t = ui.type || 'Unknown';
    const recipient = ct.recipientAccountId || acct;
    if (t === 'AWSService') return { key: `AWSService ${ui.invokedBy || '?'}`, type: t, verdict: 'allowed', reason: 'AWS のサービス' };
    if (t === 'AssumedRole') {
      const iss = (ui.sessionContext || {}).sessionIssuer || {};
      const role = iss.userName || String(ui.arn || '').split('/')[1] || '?';
      const roleAcct = iss.accountId || ui.accountId || acctOfArn(ui.arn);
      const session = lastSeg(ui.arn);
      if (String(iss.arn || '').includes(':role/aws-service-role/')) return { key: `AssumedRole ${roleAcct}/${role}`, type: t, role, roleAcct, verdict: 'allowed', reason: 'AWS のサービスの役割' };
      const [verdict, reason] = roleRule(role, roleAcct, recipient, session);
      const perUser = /^AWSReservedSSO_/.test(role) || role === 'OrganizationAccountAccessRole';
      return { key: `AssumedRole ${roleAcct}/${role}` + (perUser ? ` #${session}` : ''), type: t, role, roleAcct, session, user: /^AWSReservedSSO_/.test(role) ? session : undefined, verdict, reason };
    }
    if (t === 'SAMLUser' || t === 'WebIdentityUser') {
      const ra = (ct.requestParameters || {}).roleArn;
      if (!ra) return { key: `${t} ${ui.userName || ui.principalId || '?'}`, type: t, verdict: 'finding', reason: '引き受け先の役割が読めない' };
      const role = lastSeg(ra), roleAcct = acctOfArn(ra);
      const session = (ct.requestParameters || {}).roleSessionName || ui.userName || '';
      const [verdict, reason] = roleRule(role, roleAcct, recipient, session);
      return { key: `${t} → ${roleAcct}/${role}` + (/^AWSReservedSSO_/.test(role) ? ` #${session}` : ''), type: t, role, roleAcct, session, user: /^AWSReservedSSO_/.test(role) ? session : undefined, verdict, reason };
    }
    if (t === 'AWSAccount') {
      const a = ui.accountId || '?';
      if (a === P.mgmt) return { key: `AWSAccount ${a} ${ui.principalId || ''}`.trim(), type: t, verdict: 'finding', reason: '会社の管理アカウントから' };
      if (isContest(a)) return { key: `AWSAccount ${a} ${ui.principalId || ''}`.trim(), type: t, verdict: 'note', reason: `大会のアカウント（${acctNames(a).join('/')}）からの呼び出し（資源の共有など。principalId を目で確かめる）` };
      return { key: `AWSAccount ${a} ${ui.principalId || ''}`.trim(), type: t, verdict: 'finding', reason: '大会の外のアカウントから' };
    }
    if (t === 'IAMUser') return { key: `IAMUser ${ui.arn || ui.userName}`, type: t, verdict: 'finding', reason: 'IAM ユーザー（大会では作らない）' };
    if (t === 'Root') return { key: `Root ${ui.accountId || ''}`.trim(), type: t, verdict: 'finding', reason: 'ルートユーザー' };
    return { key: `${t} ${ui.arn || ui.principalId || ui.userName || ''}`.trim(), type: t, verdict: 'finding', reason: '判定できない種類（目で確かめる）' };
  }

  function takePage(text) {
    if (!cur) return;
    const A = ensure(cur.acct);
    let j;
    try { j = JSON.parse(text); } catch { A.errors.push(`${cur.region} の ${cur.n} ページ目が JSON として読めない`); A._bad = true; return; }
    if (!j || !Array.isArray(j.Events)) { A.errors.push(`${cur.region} の ${cur.n} ページ目に Events が無い`); A._bad = true; return; }
    A.pages[cur.region] = (A.pages[cur.region] || 0) + 1;
    for (const e of j.Events) {
      if (A._ids.has(e.EventId)) continue;
      A._ids.add(e.EventId);
      let ct;
      try { ct = JSON.parse(e.CloudTrailEvent); } catch { A.errors.push(`出来事 ${e.EventId} の中身が読めない`); A._bad = true; continue; }
      A.events++;
      const time = ct.eventTime || e.EventTime;
      const rp = ct.requestParameters || {};
      const ui = ct.userIdentity || {};
      if (/^AssumeRole/.test(ct.eventName || '') && /:role\/OrganizationAccountAccessRole$/.test(String(rp.roleArn || ''))) {
        A.orgAccessAssumeRole.push({
          time, timeJst: jst(time), region: cur.region, eventName: ct.eventName, eventId: e.EventId,
          callerAccount: ui.accountId || '', caller: ui.arn || `${ui.type || '?'} ${ui.principalId || ''}`.trim(),
          fromManagement: ui.accountId === P.mgmt, sourceIP: ct.sourceIPAddress || '', roleSessionName: rp.roleSessionName || '',
          errorCode: ct.errorCode || '',
        });
      }
      const c = classify(ct, cur.acct);
      const p = (A.principals[c.key] ||= { key: c.key, type: c.type, role: c.role, roleAccount: c.roleAcct, user: c.user, verdict: c.verdict, reason: c.reason, count: 0, errors: 0, first: time, last: time, sourceIPs: [], sessions: [], eventNames: {}, regions: [] });
      p.count++;
      if (ct.errorCode) p.errors++;
      if (time < p.first) p.first = time;
      if (time > p.last) p.last = time;
      addCap(p.sourceIPs, ct.sourceIPAddress, 10);
      addCap(p.sessions, c.session, 10);
      addCap(p.regions, cur.region, 5);
      p.eventNames[ct.eventName] = (p.eventNames[ct.eventName] || 0) + 1;
    }
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const raw of rl) {
    const line = raw.replace(/\r$/, '');
    if (!line.startsWith('##')) { if (cur) buf.push(line); continue; }
    if (cur) { takePage(buf.join('\n')); cur = null; buf = []; }
    const [tag, ...f] = line.split(' ');
    switch (tag) {
      case '##PARAM': if (f[0] === 'regions') P.regions = f.slice(1); else P[f[0]] = f.slice(1).join(' '); break;
      case '##ENV': envAcct[f[0]] = f[1]; break;
      case '##EXCEPT': exceptUsers.add(String(f[0]).toLowerCase()); break;
      case '##MEMBER': members[String(f[0]).toLowerCase()] = f[1]; haveMembers = true; break;
      case '##ALLOW': allow.push(f[0]); break;
      case '##ACCOUNT': { const A = ensure(f[0]); A.readOk = f[1] === 'ok'; break; }
      case '##ERR': ensure(f[0]).errors.push(f.slice(1).join(' ')); break;
      case '##PAGE': cur = { acct: f[0], region: f[1], n: f[2] }; ensure(f[0]); break;
      default: throw new Error(`知らない区切り ${tag}`);
    }
  }
  if (cur) takePage(buf.join('\n'));

  // 名簿が無いとき：同じ人が参加者として2つ以上のチームのアカウントに入っていれば、全部を見つかったものにする
  const multi = Object.entries(seenParticipant).filter(([, s]) => s.size > 1).map(([u]) => u);
  for (const A of Object.values(accounts)) {
    for (const p of Object.values(A.principals)) {
      if (!haveMembers && p.user && multi.includes(String(p.user).toLowerCase()) && /tp-participant_/.test(p.role || '')) {
        p.verdict = 'finding';
        p.reason = `同じ人が参加者として複数のチームのアカウントに入った（${[...seenParticipant[String(p.user).toLowerCase()]].map((a) => acctNames(a).join('/')).join('・')}）`;
      }
    }
  }

  let findings = 0;
  const unreadable = [];
  const out = {
    tool: 'ops/audit-cross-access.sh', generatedAt: new Date().toISOString(),
    from: P.from, to: P.to, regions: P.regions, managementAccount: P.mgmt, opsAccount: P.ops,
    membersFile: haveMembers, accounts: [],
  };
  for (const A of Object.values(accounts)) {
    if (A._bad) A.readOk = false;
    const principals = Object.values(A.principals).sort((a, b) => ({ finding: 0, note: 1, allowed: 2 }[a.verdict] - { finding: 0, note: 1, allowed: 2 }[b.verdict]) || b.count - a.count);
    const nf = A.orgAccessAssumeRole.length + principals.filter((p) => p.verdict === 'finding').length;
    findings += nf;
    if (!A.readOk) unreadable.push(A.account);
    for (const p of principals) { p.firstJst = jst(p.first); p.lastJst = jst(p.last); }
    out.accounts.push({ account: A.account, names: A.names, readOk: A.readOk, errors: A.errors, pages: A.pages, events: A.events, findings: nf, orgAccessAssumeRole: A.orgAccessAssumeRole, principals });
  }
  out.findings = findings;
  out.unreadable = unreadable;
  out.result = unreadable.length ? 'incomplete' : findings ? 'findings' : 'clean';
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
}

async function table() {
  let s = '';
  for await (const ch of process.stdin) s += ch;
  const r = JSON.parse(s);
  const L = [];
  L.push(`期間: ${jst(r.from)} 〜 ${jst(r.to)}（リージョン ${r.regions.join(' ')}。名簿 ${r.membersFile ? 'あり' : 'なし'}）`);
  for (const A of r.accounts) {
    L.push('');
    L.push(`== ${A.names.join('/')}（${A.account}）: ${A.readOk ? `読めた（出来事 ${A.events} 件・ページ ${Object.entries(A.pages).map(([k, v]) => `${k} ${v}`).join('・') || '0'}）` : '読めない'}`);
    for (const e of A.errors) L.push(`   NG 読めない: ${e}`);
    if (!A.readOk) { L.push('   ※ このアカウントは確かめられていない（見つからない＝問題なし、ではない）'); }
    L.push(`  ① OrganizationAccountAccessRole への引き受け: ${A.orgAccessAssumeRole.length} 件`);
    for (const o of A.orgAccessAssumeRole) {
      L.push(`   NG ${o.timeJst} | ${o.eventName}${o.errorCode ? `（失敗 ${o.errorCode}）` : ''} | 呼んだ人 ${o.caller}（${o.callerAccount}${o.fromManagement ? '＝会社の管理アカウント' : ''}） | セッション ${o.roleSessionName || '-'} | IP ${o.sourceIP || '-'} | ${o.region}`);
    }
    const f = A.principals.filter((p) => p.verdict !== 'allowed');
    L.push(`  ② 許していない入り口: ${A.principals.filter((p) => p.verdict === 'finding').length} 件（注意 ${A.principals.filter((p) => p.verdict === 'note').length}）`);
    L.push('   | 判定 | 誰（種類 アカウント/役割 #セッション） | 件数 | 最初 | 最後 | IP | 理由 |');
    for (const p of A.principals) {
      const v = p.verdict === 'finding' ? 'NG' : p.verdict === 'note' ? '注意' : 'OK';
      const top = Object.entries(p.eventNames).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `${k}×${n}`).join(' ');
      L.push(`   | ${v} | ${p.key} | ${p.count}${p.errors ? `（失敗 ${p.errors}）` : ''} | ${p.firstJst} | ${p.lastJst} | ${p.sourceIPs.slice(0, 3).join(' ') || '-'} | ${p.reason}（${top}） |`);
    }
    if (!f.length && A.readOk) L.push('   （許していない入り口は無い）');
  }
  L.push('');
  if (r.unreadable.length) L.push(`結果: 読めないアカウントがある（${r.unreadable.join(' ')}）。見つかったもの ${r.findings} 件。読めたところだけの結果で「問題なし」としない`);
  else if (r.findings) L.push(`結果: 見つかった ${r.findings} 件（上の NG を確かめる）`);
  else L.push('結果: 見つからなかった（全アカウントを読めた）');
  process.stdout.write(L.join('\n') + '\n');
  process.exitCode = r.unreadable.length ? 3 : r.findings ? 1 : 0;
}

(mode === 'analyze' ? analyze() : mode === 'table' ? table() : Promise.reject(new Error('使い方: analyze | table')))
  .catch((e) => { console.error(`集計に失敗: ${e.message}`); process.exitCode = 4; });
