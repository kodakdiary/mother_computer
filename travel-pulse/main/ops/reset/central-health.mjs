// 運営用の公式初期化だけで明示的に選択。サーバー処理は固定イメージ内の Node.js で完結する。
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { roster } from '../contest/team-roster.mjs';

const exec = promisify(execFile);
const owner = '481116707014', region = 'ap-northeast-1';
const runner = 'travel-pulse-k6-production';
const ecs = 'arn:aws:ecs:' + region + ':' + owner + ':';
const cluster = ecs + 'cluster/' + runner;
const family = 'travel-pulse-reset-health';
const name = 'reset-health';
const logGroup = '/ecs/' + runner;
const digest = 'sha256:24c4e15c491c41a498314702c40673328bc9448d1c92808dbcb1e126506fe830';
const image = owner + '.dkr.ecr.' + region + '.amazonaws.com/travel-pulse/scenario-k6-production@' + digest;
const executionRoleArn = 'arn:aws:iam::' + owner + ':role/' + runner + '-execution';
const network = { awsvpcConfiguration: { subnets: ['subnet-0b1ea852d665afd75', 'subnet-0e2a42c5866bdebfa'],
  securityGroups: ['sg-009aae73f201f7086'], assignPublicIp: 'DISABLED' } };
const teams = roster.executionTeams;
const maxMs = 240_000;
const sha = raw => createHash('sha256').update(raw).digest('hex');
const iso = ms => new Date(ms).toISOString();
const check = (ok, reason) => { if (!ok) throw new Error(reason); };

// 固定した定義に埋め込む。引数からURL、認証、任意の命令を受け付けない。
export async function probe(targets, argv, metadata, request, now) {
  const [team, runId, attempt] = argv;
  if (argv.length !== 3 || !/^team[1-6]$/.test(team) || !/^\d{14}-\d{1,5}$/.test(runId)
      || !/^[a-f0-9]{32}$/.test(attempt) || !/^http:\/\/169\.254\.170\.2\/v4\/[A-Za-z0-9_-]+$/.test(metadata)) {
    throw new Error('invalid identity');
  }
  const identity = await request(metadata + '/task', { redirect:'error', signal:AbortSignal.timeout(4000) });
  if (!identity.ok) throw new Error('missing metadata');
  const task = await identity.json();
  if (task.Family !== 'travel-pulse-reset-health' || !task.TaskARN) throw new Error('invalid task');
  const { dns, arn, account } = targets[team];
  const sentAt = now();
  const response = await request('http://' + dns + '/api/health',
    { method:'GET', redirect:'error', signal:AbortSignal.timeout(10000) });
  if (response.status !== 200 || (await response.json())?.status !== 'ok') throw new Error('unhealthy');
  const completedAt = now();
  if (completedAt < sentAt || completedAt - sentAt > 10000) throw new Error('stale');
  return { schema:1, team, account, albArn:arn, runId, attempt, taskArn:task.TaskARN, method:'GET',
    path:'/api/health', sentAt, completedAt, httpStatus:200, status:'ok' };
}

export function definition(targets) {
  check(Object.keys(targets).sort().join(',') === teams.join(',') &&
    new Set([owner, ...teams.map(team => targets[team]?.account)]).size === 7, '運営と6チームの固定対象が必要です');
  const entries = {};
  for (const team of teams) {
    const { account, dns, arn } = targets[team];
    check(/^\d{12}$/.test(account) && new RegExp('^tp-' + team + '-[a-zA-Z0-9-]+\\.ap-northeast-1\\.elb\\.amazonaws\\.com$').test(dns)
      && new RegExp('^arn:aws:elasticloadbalancing:' + region + ':' + account + ':loadbalancer/app/tp-' + team + '/[a-f0-9]{16}$').test(arn),
    '固定ALBの識別情報が一致しません');
    entries[team] = { account, dns, arn };
  }
  const source = '(' + probe.toString().replaceAll('\r\n','\n') + ')(' + JSON.stringify(entries) +
    ',process.argv.slice(1),process.env.ECS_CONTAINER_METADATA_URI_V4,fetch,Date.now)' +
    '.then(r=>console.log(JSON.stringify(r))).catch(()=>{console.error("health_failed");process.exitCode=1})';
  return { family, requiresCompatibilities:['FARGATE'], networkMode:'awsvpc', cpu:'256', memory:'512',
    runtimePlatform:{ operatingSystemFamily:'LINUX',cpuArchitecture:'X86_64' }, executionRoleArn,
    containerDefinitions:[{ name, image, essential:true, user:'node', readonlyRootFilesystem:true,
      entryPoint:['node','--input-type=module','-e',source,'--'], command:[],
      logConfiguration:{logDriver:'awslogs',options:{'awslogs-group':logGroup,'awslogs-region':region,'awslogs-stream-prefix':name}} }] };
}

export const definitionSha = targets => sha(JSON.stringify(definition(targets)) + '\n');

function verifyDefinition(actual, expected, arn) {
  const c = actual?.containerDefinitions?.[0], spec = expected.containerDefinitions[0];
  check(actual?.status === 'ACTIVE' && actual.taskDefinitionArn === arn && actual.family === family &&
    actual.networkMode === 'awsvpc' && actual.executionRoleArn === executionRoleArn && !actual.taskRoleArn &&
    actual.cpu === expected.cpu && actual.memory === expected.memory &&
    isDeepStrictEqual(actual.runtimePlatform, expected.runtimePlatform) &&
    isDeepStrictEqual(actual.requiresCompatibilities, ['FARGATE']) && !actual.volumes?.length &&
    actual.containerDefinitions.length === 1 && c.name === name && c.image === image && c.essential === true &&
    c.user === 'node' && c.readonlyRootFilesystem === true && !c.privileged &&
    !c.command?.length && !c.environment?.length && !c.environmentFiles?.length && !c.secrets?.length &&
    !c.mountPoints?.length && !c.extraHosts?.length && !c.dnsServers?.length &&
    isDeepStrictEqual(c.entryPoint, spec.entryPoint) && c.logConfiguration?.logDriver === 'awslogs' &&
    isDeepStrictEqual(c.logConfiguration.options, spec.logConfiguration.options), '固定タスク定義の照合に失敗しました');
}

export async function verifyContext(ctx, aws) {
  const {team, account, runId, dns, targets, taskDefinitionArn, definitionHash} = ctx;
  check(teams.includes(team) && /^[0-9]{14}-[0-9]{1,5}$/.test(runId) &&
    targets[team]?.account === account && targets[team]?.dns === dns &&
    new RegExp('^' + ecs + 'task-definition/' + family + ':[1-9][0-9]*$').test(taskDefinitionArn ?? '') &&
    definitionHash === definitionSha(targets), '環境・対象・実行ID・定義の固定情報が不足しています');
  const profile = 'tp-' + team;
  check((await aws(profile,'sts get-caller-identity')).Account === account &&
    (await aws('techcon','sts get-caller-identity')).Account === owner, 'AWSアカウント不一致');
  const lbs = (await aws(profile,'elbv2 describe-load-balancers','--names',profile)).LoadBalancers;
  const lb = lbs?.[0];
  check(lbs?.length === 1 && lb.LoadBalancerName === profile && lb.LoadBalancerArn === targets[team].arn &&
    lb.DNSName === dns && lb.Type === 'application' && lb.Scheme === 'internet-facing' && lb.State?.Code === 'active',
  '実環境のALBが固定版と一致しません');
  const result = await aws('techcon','ecs describe-task-definition','--task-definition',taskDefinitionArn);
  verifyDefinition(result.taskDefinition,definition(targets),taskDefinitionArn);
}

export function validateReceipt(ctx, task, event, checkedAt) {
  const {taskArn, team, account, runId, attempt, target, submittedAt, taskDefinitionArn} = ctx;
  const started = Date.parse(task.startedAt), stopped = Date.parse(task.stoppedAt);
  const container = task.containers?.[0];
  check(task.taskArn === taskArn && task.clusterArn === cluster && task.taskDefinitionArn === taskDefinitionArn &&
    task.startedBy === attempt && task.group === name + '-' + team && task.launchType === 'FARGATE' &&
    task.lastStatus === 'STOPPED' && task.containers?.length === 1 && container?.name === name &&
    container.imageDigest === digest && container.exitCode === 0 &&
    submittedAt <= started && started <= stopped && stopped <= checkedAt && checkedAt - submittedAt <= maxMs,
  'ECS停止証跡または時刻の不一致');
  const row = JSON.parse(event.message);
  check(row.schema === 1 && row.team === team && row.account === account && row.albArn === target.arn &&
    row.runId === runId && row.attempt === attempt && row.taskArn === taskArn && row.method === 'GET' &&
    row.path === '/api/health' && row.httpStatus === 200 && row.status === 'ok' &&
    Number.isSafeInteger(row.sentAt) && Number.isSafeInteger(row.completedAt) && Number.isSafeInteger(event.timestamp) &&
    started <= row.sentAt && row.sentAt <= row.completedAt && row.completedAt - row.sentAt <= 10_000 &&
    row.completedAt <= stopped && event.timestamp >= row.completedAt && event.timestamp <= checkedAt &&
    event.timestamp - row.completedAt <= 10_000, '今回の確認結果と実行ID・時刻・応答が一致しません');
  return {schema:1, team,account,runId,attempt,taskArn,taskDefinitionArn,albArn:target.arn,definitionHash:ctx.definitionHash,
    imageDigest:digest,submittedAt:iso(submittedAt),startedAt:iso(started),sentAt:iso(row.sentAt),
    completedAt:iso(row.completedAt),stoppedAt:iso(stopped),checkedAt:iso(checkedAt),exitCode:0,
    httpStatus:200,status:'ok',path:'/api/health',logSha256:sha(event.message)};
}

export async function execute(ctx, { aws, now=Date.now, pause=sleep, attempt=randomBytes(16).toString('hex'), save }) {
  await verifyContext(ctx,aws);
  const {team,runId,taskDefinitionArn} = ctx;
  check(/^[a-f0-9]{32}$/.test(attempt), '試行IDが不正です');
  const command = [team,runId,attempt];
  const input = {cluster,taskDefinition:taskDefinitionArn,launchType:'FARGATE',platformVersion:'1.4.0',count:1,
    group:name+'-'+team,startedBy:attempt,clientToken:attempt,networkConfiguration:network,
    overrides:{containerOverrides:[{name,command}]}};
  const submittedAt=now();
  const deadline=submittedAt+maxMs;
  const within = () => check(now() < deadline,'中央の確認が240秒以内に完了しませんでした');
  const call = async (...args) => { within(); const r=await aws('techcon',...args); within(); return r; };
  await save('request',{team,runId,attempt,taskDefinitionArn,submittedAt:iso(submittedAt)});
  const result = await call('ecs run-task','--cli-input-json',JSON.stringify(input));
  const taskArn = result.tasks?.[0]?.taskArn;
  check(result.failures?.length===0 && result.tasks?.length===1 &&
    new RegExp('^'+ecs+'task/'+runner+'/[a-f0-9]{32}$').test(taskArn ?? ''), '中央の起動結果が不明です。再起動せずに照合してください');
  await save('started',{team,runId,attempt,taskArn,taskDefinitionArn});
  let task;
  while (true) {
    const result=await call('ecs describe-tasks','--cluster',cluster,'--tasks',taskArn);
    task=result.tasks?.[0];
    check(result.failures?.length===0 && result.tasks?.length===1 && task.taskArn===taskArn &&
      task.clusterArn===cluster && task.taskDefinitionArn===taskDefinitionArn && task.startedBy===attempt &&
      task.group===input.group && task.overrides?.containerOverrides?.length===1 &&
      task.overrides.containerOverrides[0].name===name && isDeepStrictEqual(task.overrides.containerOverrides[0].command,command),
    '起動したタスクの同一性を確認できません');
    if (task.lastStatus==='STOPPED') break;
    await pause(3000);
  }
  check(task.containers?.length===1 && task.containers[0].exitCode===0,'中央のヘルス確認タスクが失敗しました');
  const stream=name+'/'+name+'/'+taskArn.split('/').at(-1);
  while (true) {
    const data=await call('logs get-log-events','--log-group-name',logGroup,'--log-stream-name',stream,
      '--start-from-head','--limit','2','--no-paginate');
    if (!data.events?.length) { await pause(2000); continue; }
    check(data.events.length===1, '中央のヘルス確認結果が一意ではありません');
    const proof=validateReceipt({...ctx,target:ctx.targets[team],submittedAt,attempt,taskArn},task,data.events[0],now());
    await save('verified',proof);
    return proof;
  }
}

function cliAws() {
  const allowed = new Set(['sts get-caller-identity','elbv2 describe-load-balancers','ecs describe-task-definition',
    'ecs run-task','ecs describe-tasks','logs get-log-events']);
  let deadline;
  return async (profile,command,...args) => {
    check(allowed.has(command) && (profile==='techcon' || /^tp-team[1-6]$/.test(profile)), 'AWS操作が範囲外です');
    if (command==='ecs run-task') deadline=Date.now()+maxMs;
    const timeout=Math.min(30_000,deadline ? deadline-Date.now() : 30_000);
    check(timeout>0,'中央の確認期限を過ぎました');
    try {
      const result = await exec('aws',[...command.split(' '),...args,'--profile',profile,'--region',region,
        '--output','json','--no-cli-pager','--cli-connect-timeout','5','--cli-read-timeout','15'],{
        windowsHide:true,timeout,env:{...process.env,AWS_PAGER:'',AWS_CLI_AUTO_PROMPT:'off',
          AWS_MAX_ATTEMPTS:'1',AWS_IGNORE_CONFIGURED_ENDPOINT_URLS:'true'}});
      return JSON.parse(result.stdout);
    } catch (e) {
      if (command==='logs get-log-events' && /\(ResourceNotFoundException\)/.test(e.stderr??'')) return {events:[]};
      throw new Error('AWS照合に失敗しました。操作: '+command);
    }
  };
}

async function main() {
  const [mode,team,account,runId,dns,...extra]=process.argv.slice(2);
  const targets=JSON.parse(await readFile(process.env.TP_RESET_HEALTH_TARGETS,'utf8'));
  if (mode==='plan' && !team) {
    process.stdout.write(JSON.stringify(definition(targets))+'\n');
    return;
  }
  check(['verify','run'].includes(mode) && dns && !extra.length,'使い方: central-health.mjs <verify|run> <team> <account> <runId> <dns>');
  const ctx={team,account,runId,dns,targets,taskDefinitionArn:process.env.TP_RESET_HEALTH_TASK_ARN,
    definitionHash:process.env.TP_RESET_HEALTH_SHA256};
  const aws=cliAws();
  if (mode==='verify') { await verifyContext(ctx,aws); return; }
  check(teams.includes(team) && /^\d{14}-\d{1,5}$/.test(runId),'環境と実行IDを確認できません');
  const base=process.env.TP_RESET_NIGHTLY==='1' ? '/ledger/maintenance/2026-12-14'
    : join(dirname(fileURLToPath(import.meta.url)),'..','.out');
  const output=join(base,team,'reset-health-'+runId);
  const save=async (step,obj) => {
    if (step==='request') await mkdir(output,{mode:0o700});
    await writeFile(join(output,step+'.json'),JSON.stringify(obj,null,2)+'\n',{flag:'wx',mode:0o600});
  };
  await execute(ctx,{aws,save});
  console.log('200');
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  main().catch(error=>{ console.error(error.message); process.exitCode=1; });
}
