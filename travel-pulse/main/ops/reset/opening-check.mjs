// 14日のみ。常駐サービスはそのままに、承認済みの運営版APIで読取専用SQLを実行する。
import { createHash } from 'node:crypto';
import { readFile, mkdtemp, unlink, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual as same } from 'node:util';
import { roster } from '../contest/team-roster.mjs';
import { checkClock, verifyQueues } from './after-rehearsal.mjs';

const region='ap-northeast-1', owner='481116707014';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const requireOK=(ok,reason)=>{if(!ok) throw new Error('開幕データの照合保留　'+reason);};
const envOf=c=>Object.fromEntries(c.environment.map(({name,value})=>[name,value]));
const bookingKeys=['SAMPLE','CURRENT_REHEARSAL','PREVIOUS_REHEARSAL','UNKNOWN_OR_PRODUCTION'];
const totals=['reservations','reviews','payments','outbox','processed_events','daily_sales','campaigns',
  'campaign_sold','inventory_rows','booked','inventory_total','inventory_price','inquiries','messages'];
const readCount=(x)=>Number.isSafeInteger(x)&&x>=0;
const verifiedSeedCodes='2247050395498f8729bf8ce1aaab093e334089d7529b807fae6a3e86ff7694cc';

export function assertReservationResetSafety(counts) {
  requireOK(counts.PREVIOUS_REHEARSAL===0 && counts.UNKNOWN_OR_PRODUCTION===0 && counts.missingSamples===0,
    '旧予行、帰属不明、正式予約または見本欠落');
}

function checkMetrics(team,counts) {
  const keys=[...bookingKeys,...totals,'missingSamples'];
  requireOK(counts?.team===team && same(Object.keys(counts).sort(),[...keys,'codesSha256','team'].sort()) &&
    keys.every(k=>readCount(counts[k])) && /^[a-f0-9]{64}$/.test(counts.codesSha256) &&
    counts.reservations===bookingKeys.reduce((n,k)=>n+counts[k],0),
    'DB集計の形式または予約数');
  return counts;
}

export function checkOpeningState(team,counts,watch) {
  checkMetrics(team,counts);
  assertReservationResetSafety(counts);
  // 承認済みの開発用見本。正式在庫の増床・販売枠を表さない。
  requireOK(counts.SAMPLE===2000 && counts.CURRENT_REHEARSAL===0 && counts.reviews===2000 &&
    counts.campaigns===3 && counts.inventory_rows===12684 && counts.inventory_total===306530 &&
    counts.inventory_price===411972400 && ['payments','outbox','processed_events','daily_sales','campaign_sold','booked']
      .every(k=>counts[k]===0),'見本・取引・在庫・価格');
  const ids=['B0-1','B0-2','B0-3','B0-4',...Array.from({length:50},(_,i)=>'BG-2026-12-14-'+String(i+1).padStart(4,'0'))];
  const codes=ids.slice(1).map(id=>watch?.items?.[id]?.code);
  requireOK(watch?.version===1 && Object.keys(watch.items).length===ids.length &&
    ids.every(id=>watch.items[id]?.s==='seeded') && !Object.hasOwn(watch.items['B0-1'],'code') &&
    counts.messages===1 && counts.inquiries===codes.length && codes.every(x=>typeof x==='string'&&x) &&
    new Set(codes).size===codes.length && counts.codesSha256===verifiedSeedCodes &&
    counts.codesSha256===sha(codes.sort().join(',')),'B0と受付番号集合');
  return {watchIds:ids.length,codeMatches:codes.length};
}

async function readWatch(team,target,central) {
  const dir=await mkdtemp(join(tmpdir(),'opening-'));
  const file=join(dir,'watch.json');
  try {
    const obj=await central('s3api get-object','--bucket','travel-pulse-watch-'+owner,
      '--key',team+'/delivery.json','--expected-bucket-owner',owner,file);
    const raw=await readFile(file);
    const hash=sha(raw);
    requireOK(raw.length<=3000000 && obj.ContentLength===raw.length &&
      (target.openingWatchSha256===undefined || target.openingWatchSha256===hash),'Watch保全版');
    return {watch:JSON.parse(raw),hash};
  } finally {
    await unlink(file).catch(e=>{if(e.code!=='ENOENT') throw e;});
    await rmdir(dir);
  }
}

function taskCheck(arn,base) {
  requireOK(typeof arn==='string'&&arn.startsWith(base)&&/^[a-f0-9]{32}$/.test(arn.slice(base.length)),'タスク識別子');
  return arn;
}

async function context(team,target,call) {
  checkClock(Date.now());
  const {accountId:acct,resetApi:fixed,taskDefinitions:ids}=target;
  const c='tp-'+team, db=c+'-db', prefix='arn:aws:ecs:'+region+':'+acct+':';
  const family=prefix+'task-definition/'+c+'-api:';
  requireOK(roster.executionTeams.includes(team) && /^\d{12}$/.test(acct) && acct!==owner &&
    target.dbIdentifier===db && target.runId==='rh-20261214-0000-'+team &&
    target.roleArn==='arn:aws:iam::'+acct+':role/'+c+'-nightly-reset' &&
    fixed.taskDefinitionArn.startsWith(family) && /^[1-9]\d*$/.test(fixed.taskDefinitionArn.slice(family.length)) &&
    fixed.taskDefinitionArn!==ids.api && /^sha256:[0-9a-f]{64}$/.test(fixed.imageDigest),'日程・対象・固定版');
  const who=await call('sts get-caller-identity');
  requireOK(who.Account===acct && who.Arn.startsWith('arn:aws:sts::'+acct+':assumed-role/'+c+'-nightly-reset/'),'実行先');
  const {DBInstances:dbs}=await call('rds describe-db-instances','--db-instance-identifier',db);
  const host=dbs[0]?.Endpoint?.Address;
  requireOK(dbs.length===1 && dbs[0].DBInstanceArn==='arn:aws:rds:'+region+':'+acct+':db:'+db &&
    dbs[0].DBInstanceStatus==='available' && host.startsWith(db+'.') && dbs[0].Endpoint.Port===5432,'通常DB');
  const {taskDefinition:td}=await call('ecs describe-task-definition','--task-definition',fixed.taskDefinitionArn);
  const defs=td.containerDefinitions;
  const api=defs.find(x=>x.name==='api'), proxy=envOf(defs.find(x=>x.name==='proxy'));
  const roles='arn:aws:iam::'+acct+':role/'+c+'-ecs-';
  requireOK(td.taskDefinitionArn===fixed.taskDefinitionArn && td.status==='ACTIVE' && td.family===c+'-api' &&
    td.executionRoleArn===roles+'execution' && td.taskRoleArn===roles+'task' &&
    same(defs.map(x=>x.name).sort(),['agent','api','proxy']) && !api.entryPoint?.length &&
    api.image.startsWith(owner+'.dkr.ecr.'+region+'.amazonaws.com/travel-pulse/api:') &&
    proxy.PG_HOST===host && proxy.PG_PORT==='5432' && proxy.PG_CA==='/app/rds-ca.pem','運営APIと直接接続先');
  const stable=async()=>{
    const result=await call('ecs describe-services','--cluster',c,'--services','api','web','worker');
    requireOK(result.failures?.length===0 && result.services?.length===3 &&
      ['api','web','worker'].every(name=>result.services.some(x=>x.serviceName===name &&
        x.serviceArn===prefix+'service/'+c+'/'+name && x.taskDefinition===ids[name] && x.status==='ACTIVE' &&
        x.pendingCount===0 && x.runningCount>0 && x.runningCount===x.desiredCount &&
        x.deployments?.length===1 && x.deployments[0].rolloutState==='COMPLETED')),'配備競合');
    return result.services.find(x=>x.serviceName==='api').networkConfiguration;
  };
  const net=await stable();
  const network=net.awsvpcConfiguration;
  // 既存の常駐APIのサブネットとセキュリティグループをそのまま使用する。
  requireOK(network?.subnets?.length===2 && network.securityGroups?.length===1 &&
    network.subnets.every(x=>/^subnet-[0-9a-f]+$/.test(x)) && /^sg-[0-9a-f]+$/.test(network.securityGroups[0]) &&
    ['ENABLED','DISABLED'].includes(network.assignPublicIp),'既存のネットワーク');
  const source=await readFile(new URL('./rehearsal-check.cjs',import.meta.url),'utf8');
  const code=source.split(/\r?\n/).filter(x=>!x.trimStart().startsWith('//')).join('\n').trimEnd();
  const environment=Object.entries({RESET_MODE:'inspect',RESET_TEAM:team,DB_HOST:host,
    DB_PORT:proxy.PG_PORT,DB_SSL_ROOT_CERT:proxy.PG_CA}).map(([name,value])=>({name,value}));
  const containerOverrides=[{name:'api',command:['node','-e',code],environment},
    {name:'agent',command:['node','-e','setInterval(()=>{},3600000)']}];
  const overrides=JSON.stringify({containerOverrides});
  requireOK(Buffer.byteLength(overrides)<=8192,'上書き長');
  return {c,fixed,net,stable,overrides,base:prefix+'task/'+c+'/',sourceSha256:sha(source),containerOverrides};
}

function checkTask(x,task,id) {
  requireOK(task.startedBy===id && task.taskDefinitionArn===x.fixed.taskDefinitionArn &&
    task.launchType==='FARGATE','処理と実行者');
  const overrides=task.overrides?.containerOverrides;
  requireOK(Array.isArray(overrides) && x.containerOverrides.every(expected=>{
    const actual=overrides.find(y=>y.name===expected.name);
    return actual && same(actual.command,expected.command) &&
      (!expected.environment || same(envOf(actual),envOf(expected)));
  }),'読み取りモード');
  return taskCheck(task.taskArn,x.base);
}

// 応答消失時は稼働中と停止済の両方から対象を探す。該当0件でも送信し直さない。
async function locate(x,id,call) {
  const active=await call('ecs list-tasks','--cluster',x.c,'--started-by',id);
  const ended=await call('ecs list-tasks','--cluster',x.c,'--family',x.c+'-api','--desired-status','STOPPED');
  requireOK(Array.isArray(active.taskArns) && Array.isArray(ended.taskArns) &&
    !active.nextToken && !ended.nextToken,'既存の照会タスク一覧');
  const ids=[...new Set([...active.taskArns,...ended.taskArns])];
  const found=[];
  for(let i=0;i<ids.length;i+=15){
    const batch=ids.slice(i,i+15).map(arn=>taskCheck(arn,x.base));
    const page=await call('ecs describe-tasks','--cluster',x.c,'--tasks',...batch);
    requireOK(page.failures?.length===0 && page.tasks?.length===batch.length,'タスクの実行状態');
    for(const task of page.tasks) if(task.startedBy===id) found.push(checkTask(x,task,id));
  }
  requireOK(found.length===1,'既存の照会要求の結果が不明、再送禁止');
  return found[0];
}

async function startOrReconcile(x,key,io) {
  const {team,call,record,lookup,allowStart=true}=io;
  const id=key+'-20261214';
  const request={team,startedBy:id,sourceSha256:x.sourceSha256,taskDefinitionArn:x.fixed.taskDefinitionArn,
    imageDigest:x.fixed.imageDigest,overrideSha256:sha(x.overrides)};
  const prev=await lookup(key+'-request'), receipt=await lookup(key+'-task');
  if(receipt) {
    requireOK(same(prev,request) && receipt.startedBy===id,'永続化した照会タスクと対象');
    return taskCheck(receipt.taskArn,x.base);
  }
  let taskArn;
  if(prev) {
    requireOK(same(prev,request),'前回の読取内容との相違');
    taskArn=await locate(x,id,call);
  } else {
    requireOK(allowStart===true,'新規の読取起動が無効');
    checkClock(Date.now(),600000);
    await record(key+'-request',request);
    checkClock(Date.now(),600000);
    let r;
    try {
      r=await call('ecs run-task','--cluster',x.c,'--task-definition',x.fixed.taskDefinitionArn,
        '--launch-type','FARGATE','--count','1','--network-configuration',JSON.stringify(x.net),
        '--overrides',x.overrides,'--client-token',id,'--started-by',id);
    } catch {
      taskArn=await locate(x,id,call);
    }
    if(!taskArn) {
      requireOK(r?.failures?.length===0 && r.tasks?.length===1 &&
        r.tasks[0].taskDefinitionArn===x.fixed.taskDefinitionArn,'起動結果が不明、再送禁止');
      taskArn=taskCheck(r.tasks[0].taskArn,x.base);
    }
  }
  await record(key+'-task',{startedBy:id,taskArn});
  return taskArn;
}

async function queryOnce(key,io) {
  const {team,target,call,lookup,record}=io;
  const x=await context(team,target,call);
  const taskArn=await startOrReconcile(x,key,io);
  const recorded=await lookup(key+'-counts');
  if(recorded) {
    requireOK(recorded.taskArn===taskArn && recorded.imageDigest===x.fixed.imageDigest &&
      recorded.taskDefinitionArn===x.fixed.taskDefinitionArn && recorded.sourceSha256===x.sourceSha256 &&
      recorded.exitCode===0 && recorded.status==='STOPPED','永続化した結果');
    checkMetrics(team,recorded.counts);
    return recorded;
  }
  let completed,primary;
  for(let i=0;i<60;i++){
    checkClock(Date.now());
    const response=await call('ecs describe-tasks','--cluster',x.c,'--tasks',taskArn);
    const task=response.tasks?.[0];
    if(response.tasks?.length===0 && response.failures?.[0]?.reason==='MISSING' && i<4){
      await sleep(5000);continue;
    }
    requireOK(response.failures?.length===0 && response.tasks?.length===1 && task.taskArn===taskArn &&
      checkTask(x,task,key+'-20261214')===taskArn,'照会中の固定タスク');
    if(task.lastStatus==='STOPPED'){
      const api=task.containers.find(y=>y.name==='api');
      requireOK(api?.lastStatus==='STOPPED' && api.exitCode===0 && api.imageDigest===x.fixed.imageDigest,
        '運営用APIの終了状態とDigest');
      completed=task;primary=api;
      break;
    }
    await sleep(8000);
  }
  requireOK(completed,'終了未確定、既存タスクを照会し再送禁止');
  let counts;
  for(let i=0;i<5;i++){
    const stream='api/api/'+taskArn.split('/').at(-1);
    let events;
    try {
      events=await call('logs get-log-events','--log-group-name','/'+x.c+'/api',
        '--log-stream-name',stream,'--start-from-head','--no-paginate');
    } catch (error) {
      // ECSの停止結果が先に届いた場合も、同じストリームの出現だけを待つ。
      if (error.code!=='ResourceNotFoundException' || i===4) throw error;
      await sleep(3000);
      continue;
    }
    const result=events.events.filter(e=>e.message.startsWith('RESET_'));
    if(result.length){
      requireOK(result.length===1 && result[0].message.startsWith('RESET_RESULT '),'DB集計の終了記録');
      counts=checkMetrics(team,JSON.parse(result[0].message.slice('RESET_RESULT '.length)));
      break;
    }
    await sleep(3000);
  }
  requireOK(counts,'DB集計結果の未到着');
  const proof={team,taskArn,taskDefinitionArn:x.fixed.taskDefinitionArn,sourceSha256:x.sourceSha256,
    status:completed.lastStatus,exitCode:primary.exitCode,imageDigest:primary.imageDigest,counts,
    stoppedAt:completed.stoppedAt,checkedAt:new Date().toISOString()};
  await x.stable();
  await record(key+'-counts',proof);
  return proof;
}

// 開発用初期化済みの状態。照合結果から初期化やB0の再投入を呼び出す経路はない。
export async function verifyOpeningTeam(io) {
  const {team,target,call,central}=io;
  const proof=await queryOnce('opening-'+team,io);
  const {watch,hash}=await readWatch(team,target,central);
  const matched=checkOpeningState(team,proof.counts,watch);
  await verifyQueues(team,target.accountId,(service,cmd,...args)=>call(service+' '+cmd,...args));
  return {...proof,...matched,watchSha256:hash,verified:true};
}

// 予行が実施されたときは全組を事前確認する。台数停止後とDB更新トランザクション内にも検査がある。
export async function verifyReservationTeam(io) {
  const proof=await queryOnce('reservations-'+io.team,io);
  assertReservationResetSafety(proof.counts);
  requireOK(proof.counts.SAMPLE===2000,'見本件数');
  return {...proof,reservationSafetyVerified:true};
}
