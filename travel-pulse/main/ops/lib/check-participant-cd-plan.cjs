'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { START_SID, SID, NIGHT_PREFIX, verifySchedule } = require('../../infra/shared/files/permset-times.cjs');

const region = 'ap-northeast-1';
const oidcHost = 'token.actions.githubusercontent.com';
const provider = 'registry.terraform.io/hashicorp/aws';
const services = ['api', 'web', 'worker'];
const repositoryNames = ['api', 'web'];

const values = item => Array.isArray(item) ? item : [item];
const same = (item, expected) => JSON.stringify([...values(item)].sort()) === JSON.stringify([...expected].sort());

function checkServiceNetworkDeny(deploy, account, team) {
  const [rule, ...duplicates] = deploy.filter(item => item.Sid === 'DenyServiceNetworkConfiguration');
  const serviceArns = services.map(service => `arn:aws:ecs:${region}:${account}:service/tp-${team}/${service}`);
  if (duplicates.length || rule?.Effect !== 'Deny' ||
      !same(Object.keys(rule), ['Sid', 'Effect', 'Action', 'Resource', 'Condition']) ||
      !same(rule.Action, ['ecs:UpdateService']) || !same(rule.Resource, serviceArns) ||
      !same(Object.keys(rule.Condition ?? {}), ['Null']) ||
      !same(Object.keys(rule.Condition.Null ?? {}), ['ecs:subnet']) ||
      !same(rule.Condition.Null['ecs:subnet'], ['false'])) {
    throw new Error('Expected DenyServiceNetworkConfiguration on all three team services.');
  }
}

function deployStart(schedule, participantStart, cutoff) {
  const start = schedule.deployStart === undefined ? participantStart : schedule.deployStart;
  if (typeof start !== 'string' || !(Date.parse(start) <= Date.parse(participantStart) && Date.parse(start) < Date.parse(cutoff))) {
    throw new Error('CI/CD開始時刻が正式競技日程と矛盾しています。');
  }
  return start;
}

function check(plan) {
  if (plan?.complete !== true || plan.errored !== false || !Array.isArray(plan.resource_changes)) {
    throw new Error('A complete participant deployment plan is required.');
  }
  const variables = Object.fromEntries(Object.entries(plan.variables ?? {}).map(([name, item]) => [name, item.value]));
  const { team, account_id: account } = variables;
  const ops = path.join(__dirname, '..');
  const confirmed = fs.readFileSync(path.join(ops, 'acct-confirmed.conf'), 'utf8')
    .match(/^team[1-6][ \t]+[0-9]{12}[ \t]*$/gm)
    .map(row => row.trim().split(/\s+/));
  if (Object.fromEntries(confirmed)[team] !== account || !account) {
    throw new Error('The team and AWS account must match ops/acct-confirmed.conf.');
  }

  const participant = JSON.parse(fs.readFileSync(path.join(ops, 'policy/participant-permset.json'), 'utf8'));
  const schedule = JSON.parse(fs.readFileSync(path.join(ops, 'contest/schedule.json'), 'utf8'));
  const { start: participantStart, end: cutoff, nightLocks } = verifySchedule(participant, schedule);
  const start = deployStart(schedule, participantStart, cutoff);
  const prefix = 'participant-' + team;
  const app = 'tp-' + team;
  const ecs = 'arn:aws:ecs:' + region + ':' + account;
  const role = 'arn:aws:iam::' + account + ':role/';
  const managed = new Map([
    ...repositoryNames.map(name => ['aws_ecr_repository.this["' + name + '"]', ['name', prefix + '/' + name]]),
    ['aws_iam_role.deploy', ['name', variables.reuse_legacy_deploy_role ? 'team0' + team.slice(4) + '-github-deploy' : prefix + '-deploy']],
    ['aws_iam_role_policy.deploy', ['name', variables.reuse_legacy_deploy_role ? 'deploy-only-' + app : 'participant-deploy']],
    ['aws_iam_role.execution', ['name', prefix + '-execution']],
    ['aws_iam_role_policy.execution', ['name', 'participant-execution']],
  ]);
  if (variables.manage_oidc_provider) managed.set('aws_iam_openid_connect_provider.github[0]', ['url', oidcHost]);

  const entries = new Map();
  const actions = [];
  for (const item of plan.resource_changes) {
    const { address, change, mode, provider_name: source } = item;
    if (mode === 'data' && source === provider && change.actions.every(action => ['read', 'no-op'].includes(action))) continue;
    const expected = managed.get(address);
    const [action, ...extraActions] = change.actions;
    const identity = change.after?.[expected?.[0]];
    const normalized = expected?.[0] === 'url' ? identity?.replace(/^https:\/\//, '') : identity;
    if (!expected || mode !== 'managed' || source !== provider || entries.has(address) || extraActions.length ||
        !['create', 'update', 'no-op'].includes(action) || change.importing || item.previous_address ||
        normalized !== expected[1] || (change.after?.region && change.after.region !== region)) {
      throw new Error('Unexpected resource or state operation for ' + address);
    }
    if (address.startsWith('aws_ecr_repository.') &&
        (change.after.image_tag_mutability !== 'IMMUTABLE' || change.after.force_delete !== false)) {
      throw new Error('Unsafe ECR configuration for ' + address);
    }
    entries.set(address, change.after);
    if (action !== 'no-op') actions.push({ address, action });
  }
  for (const address of managed.keys()) {
    if (!entries.has(address)) throw new Error('Missing resource ' + address);
  }

  const [trust, ...nightTrust] = JSON.parse(entries.get('aws_iam_role.deploy').assume_role_policy).Statement;
  const federated = ['arn:aws:iam::' + account + ':oidc-provider/' + oidcHost];
  const conditionTime = (operator, time) =>
    same(Object.keys(operator ?? {}), ['aws:CurrentTime']) && same(operator['aws:CurrentTime'], [time]);
  const environment = ':environment:' + team + '-deploy';
  const subject = trust.Condition?.StringEquals?.[oidcHost + ':sub'];
  if (trust.Effect !== (variables.enable_deploy_trust ? 'Allow' : 'Deny') ||
      !same(trust.Action, ['sts:AssumeRoleWithWebIdentity']) ||
      Object.keys(trust.Principal ?? {}).length !== 1 ||
      !same(trust.Principal.Federated, federated) ||
      !same(subject, [variables.github_oidc_subject]) ||
      variables.github_oidc_subject?.replace(/@[0-9]+/g, '') !== 'repo:' + variables.github_repository + environment ||
      !same(Object.keys(trust.Condition ?? {}), ['StringEquals', 'DateGreaterThanEquals', 'DateLessThan']) ||
      !same(Object.keys(trust.Condition.StringEquals ?? {}), [oidcHost + ':aud', oidcHost + ':sub']) ||
      !same(trust.Condition.StringEquals[oidcHost + ':aud'], ['sts.amazonaws.com']) ||
      !conditionTime(trust.Condition.DateGreaterThanEquals, start) ||
      !conditionTime(trust.Condition.DateLessThan, cutoff)) {
    throw new Error('The deploy trust must match the reviewed repository, Environment, audience and competition window.');
  }

  const deploy = JSON.parse(entries.get('aws_iam_role_policy.deploy').policy).Statement;
  checkServiceNetworkDeny(deploy, account, team);
  const pauses = [...nightLocks];
  const rehearsalSid = 'DenyAllDuringRehearsal';
  if (variables.pause_rehearsal_deploys) {
    const { date, window } = schedule.rehearsal;
    const early = Date.parse(`${date}T${window.from}:00+09:00`) - 15 * 60000;
    const from = new Date(early + 9 * 3600000).toISOString().replace('.000Z', '+09:00');
    pauses.push({ sid: rehearsalSid, start: from, end: schedule.nightlyMaintenance.rehearsalResetDeadline });
  }
  const nightDeploy = deploy.filter(statement => statement.Sid?.startsWith(NIGHT_PREFIX) || statement.Sid === rehearsalSid);
  if (nightTrust.length !== pauses.length || nightDeploy.length !== pauses.length) {
    throw new Error('Expected the nightly Deny statements on both trust and issued session permissions.');
  }
  const matchesNight = (statement, night) => statement?.Effect === 'Deny' &&
    same(Object.keys(statement.Condition ?? {}), ['DateGreaterThanEquals', 'DateLessThan']) &&
    conditionTime(statement.Condition.DateGreaterThanEquals, night.start) &&
    conditionTime(statement.Condition.DateLessThan, night.end);
  for (const night of pauses) {
    const matchedTrust = nightTrust.filter(statement => statement.Sid === night.sid);
    const matchedDeploy = nightDeploy.filter(statement => statement.Sid === night.sid);
    const [assume] = matchedTrust;
    const [issued] = matchedDeploy;
    if (matchedTrust.length !== 1 || matchedDeploy.length !== 1 || !matchesNight(assume, night) || !matchesNight(issued, night) ||
        !same(Object.keys(assume), ['Sid', 'Effect', 'Principal', 'Action', 'Condition']) ||
        !same(assume.Action, ['sts:AssumeRoleWithWebIdentity']) ||
        !same(Object.keys(assume.Principal ?? {}), ['Federated']) || !same(assume.Principal.Federated, federated) ||
        !same(Object.keys(issued), ['Sid', 'Effect', 'Action', 'Resource', 'Condition']) ||
        !same(issued.Action, ['*']) || !same(issued.Resource, ['*'])) {
      throw new Error('Untrusted nightly deny policy: ' + night.sid);
    }
  }
  const policies = new Map(deploy.map(statement => [statement.Sid, statement]));
  const images = policies.get('PublishOwnImages');
  if (images?.Effect !== 'Allow' ||
      !same(images.Resource, repositoryNames.map(name => 'arn:aws:ecr:' + region + ':' + account + ':repository/' + prefix + '/' + name))) {
    throw new Error('ECR publishing must be limited to the team repositories.');
  }
  for (const service of services) {
    const update = policies.get('Update' + service[0].toUpperCase() + service.slice(1) + 'Definition');
    if (update?.Effect !== 'Allow' || !same(update.Action, ['ecs:UpdateService']) ||
        !same(update.Resource, [ecs + ':service/' + app + '/' + service]) ||
        !same(update.Condition?.ArnEquals?.['ecs:cluster'], [ecs + ':cluster/' + app]) ||
        !same(update.Condition?.ArnLike?.['ecs:task-definition'], [ecs + ':task-definition/' + app + '-' + service + ':*'])) {
      throw new Error('Unexpected ECS update scope for ' + service);
    }
  }
  const pass = policies.get('PassOwnApplicationRolesToEcsTasks');
  if (pass?.Effect !== 'Allow' || !same(pass.Action, ['iam:PassRole']) ||
      !same(pass.Resource, [role + app + '-ecs-task', role + app + '-ecs-execution', role + prefix + '-execution']) ||
      !same(pass.Condition?.StringEquals?.['iam:PassedToService'], ['ecs-tasks.amazonaws.com'])) {
    throw new Error('Unexpected PassRole scope.');
  }
  for (const [sid, operator, time] of [[START_SID, 'DateLessThan', start], [SID, 'DateGreaterThanEquals', cutoff]]) {
    const [statement, ...duplicates] = deploy.filter(item => item.Sid === sid);
    if (duplicates.length || statement?.Effect !== 'Deny' ||
        !same(statement.Action, ['*']) || !same(statement.Resource, ['*']) ||
        !same(Object.keys(statement.Condition ?? {}), [operator]) ||
        !conditionTime(statement.Condition[operator], time)) {
      throw new Error('Issued credentials must be denied outside the competition window: ' + sid);
    }
  }
  return { status: 'PASS', team, account, region, start, participantStart, cutoff, nightLocks: pauses, actions };
}

if (require.main === module) {
  try {
    const [document, binary] = process.argv.slice(2);
    const report = check(JSON.parse(fs.readFileSync(document, 'utf8').replace(/^\uFEFF/, '')));
    if (binary) report.savedPlanSha256 = crypto.createHash('sha256').update(fs.readFileSync(binary)).digest('hex');
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } catch (error) {
    if (error instanceof SyntaxError) {
      process.stderr.write('Terraform plan JSON could not be parsed.\n');
    } else {
      process.stderr.write(error.message + '\n');
    }
    process.exitCode = 2;
  }
}

module.exports = { check, checkServiceNetworkDeny, deployStart };
