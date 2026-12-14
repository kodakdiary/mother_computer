// 実AWS、DB、運営アカウントの認証情報を使わない。
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { checkClock, validatePlan, checkRole, claim, download, verifySnapshot, verifyTargets, verifyDelivery,
  verifyPreview, checkDatabase } from './after-rehearsal.mjs';
import { roster } from '../contest/team-roster.mjs';
import { inventoryFixture } from '../test/inventory-fixture.mjs';
import { inventoryCommand, inventorySettings } from './inventory-release.mjs';

const six=roster.executionTeams;
const sha=b=>createHash('sha256').update(b).digest('hex');
const schedule=await readFile(new URL('../contest/schedule.json',import.meta.url));
const day='2026-12-14', contest='rehearsal-20261214-0000', region='ap-northeast-1', op='481116707014';
const now=Date.parse(day+'T04:00:00+09:00'), h=sha('pin');
const id=t=>'rh-20261214-0000-'+t;
const sc=['api','web','worker'];
const inventory=JSON.stringify(inventoryFixture()), digest=sha(inventory);
const record=(keys,fn)=>Object.fromEntries(keys.map(k=>[k,fn(k)]));
const host=t=>'tp-'+t+'-db.mock.ap-northeast-1.rds.amazonaws.com';
const task=(acct,suffix)=>'arn:aws:ecs:'+region+':'+acct+':'+suffix;
const target=t=>{
  const accountId='12345678900'+t.at(-1);
  return {accountId,runId:id(t),dbIdentifier:'tp-'+t+'-db',snapshotId:'tp-'+t+'-nightly-20261214',
    roleArn:'arn:aws:iam::'+accountId+':role/tp-'+t+'-nightly-reset',
    headSha:sha(t).slice(0,40),
    resetApi:{taskDefinitionArn:task(accountId,'task-definition/tp-'+t+'-api:8'),imageDigest:'sha256:'+sha('ops')},
    taskDefinitions:record([...sc,'watch'],name=>task(accountId,'task-definition/tp-'+t+'-'+(name==='watch'?'ops-watch':name)+':9')),
    imageDigests:record([...sc,'watch'],name=>'sha256:'+sha(name==='worker'?'api':name))};
};
function plan(team='team6'){
  const teams=record(six,target);
  const approval={schemaVersion:1,status:'approved',phase:'rehearsal',date:day,contest,runId:'maintenance-20261214',scheduleSha256:sha(schedule),
    maintenanceApproved:true,deliveryApproved:true,resetApproved:true,fullReset:true,legacyReservation:'PAUSED',approvalId:'local-only',accountId:op,region,
    taskRoleArn:'arn:aws:iam::'+op+':role/travel-pulse-nightly-maintenance-rehearsal',
    estimatedRemainingMs:1800000,teams};
  const prepared={approvalSha256:h,date:day,contest,phase:approval.phase,runId:approval.runId,reportSha256:h,allStopped:true,evidenceSaved:true,
    scoringSaved:true,participantAccessLocked:true,productionStarted:false,runIds:six.map(id),
    teams:record(six,t=>({verified:true,manifestVersion:'m',ledgerVersion:'l',runId:id(t),snapshotId:teams[t].snapshotId,manifestSha256:h,ledgerSha256:h}))};
  return {approval,prepared,approvalSha256:h,account:teams[team].accountId,team,runId:id(team),schedule,now};
}

const env=values=>Object.entries(values).map(([name,value])=>({name,value}));
function simulated(team,overrides={}) {
  const c='tp-'+team,w=c+'-ops-watch',t=target(team),acct=t.accountId;
  const alarms={MetricAlarms:[]};
  const mock={
    'rds describe-db-instances':{DBInstances:[{DBInstanceIdentifier:t.dbIdentifier,DBInstanceStatus:'available',
      DBInstanceArn:'arn:aws:rds:'+region+':'+acct+':db:'+t.dbIdentifier,DbiResourceId:'resource',
      Endpoint:{Address:host(team)}}]},
    'rds describe-db-snapshots':{DBSnapshots:[{DBInstanceIdentifier:t.dbIdentifier,DBSnapshotIdentifier:t.snapshotId,
      DBSnapshotArn:'arn:aws:rds:'+region+':'+acct+':snapshot:'+t.snapshotId,DbiResourceId:'resource',SnapshotType:'manual',
      Status:'available',SnapshotCreateTime:new Date(now-1800000).toISOString()}]},
    'ecs describe-services':{failures:[],services:sc.map(n=>({serviceName:n,serviceArn:task(acct,'service/'+c+'/'+n),
      loadBalancers:[{containerName:n,containerPort:n==='api'?3000:8080,
        targetGroupArn:'arn:aws:elasticloadbalancing:'+region+':'+acct+':targetgroup/'+c+'-'+n+'/target'}],
      taskDefinition:t.taskDefinitions[n],status:'ACTIVE',desiredCount:1,runningCount:1,pendingCount:0,deployments:[{rolloutState:'COMPLETED'}]}))},
    'ecs describe-task-definition':def=>{
      const reset=def===t.resetApi.taskDefinitionArn;
      const n=reset?'api':Object.keys(t.taskDefinitions).find(key=>t.taskDefinitions[key]===def);
      const containerDefinitions=[{name:n,environment:env(n==='watch'?{WATCH_ENV:team,WATCH_CLUSTER:c,
        WATCH_START:day+'T09:00:00+09:00',WATCH_BUCKET:'travel-pulse-watch-'+op,WATCH_WRITES:'1',DB_HOST:host(team)}:{})}];
      if(n==='api'||n==='worker')containerDefinitions.push({name:'proxy',image:'image:a9a4445',environment:env({
        PG_HOST:host(team),PG_DELAY_MS:'150',REDIS_DELAY_MS:'10'})});
      if(n==='api')containerDefinitions.push({name:'agent',cpu:76,image:'image:a9a4445'});
      const repo=n==='worker'?'api':n;
      containerDefinitions[0].image=reset?op+'.dkr.ecr.'+region+'.amazonaws.com/travel-pulse/api:fixture':
        acct+'.dkr.ecr.'+region+'.amazonaws.com/participant-'+team+'/'+repo+'@'+t.imageDigests[n];
      const role='arn:aws:iam::'+acct+':role/';
      return {taskDefinition:{taskDefinitionArn:def,family:n==='watch'?w:c+'-'+n,status:'ACTIVE',containerDefinitions,
        taskRoleArn:role+c+'-ecs-task',executionRoleArn:role+(reset?c+'-ecs':'participant-'+team)+'-execution'}};
    },
    'ecs list-tasks':n=>({taskArns:[n]}),
    'ecs describe-tasks':n=>({tasks:[{taskDefinitionArn:t.taskDefinitions[n],lastStatus:'RUNNING',
      healthStatus:'HEALTHY',containers:[{name:n,imageDigest:t.imageDigests[n],networkInterfaces:[{privateIpv4Address:'10.0.0.1'}]}]}],failures:[]}),
    'elbv2 describe-target-health':def=>({TargetHealthDescriptions:[{Target:{Id:'10.0.0.1',Port:def.includes('-api/')?3000:8080},
      TargetHealth:{State:'healthy'}}]}),
    'application-autoscaling describe-scalable-targets':{ScalableTargets:[{ResourceId:'service/'+c+'/api',
      ScalableDimension:'ecs:service:DesiredCount',MinCapacity:1,MaxCapacity:1}]},
    'scheduler get-schedule':{Name:w,State:'ENABLED',ScheduleExpression:'rate(5 minutes)',Target:{
      Arn:task(acct,'cluster/'+w),EcsParameters:{TaskDefinitionArn:t.taskDefinitions.watch}}},
    'cloudwatch describe-alarms':alarms,
    'logs describe-log-groups':{logGroups:sc.map(n=>({logGroupName:'/'+c+'/'+n,retentionInDays:1}))},
    'ec2 describe-addresses':{Addresses:[{}]},'ec2 describe-volumes':{Volumes:[{State:'available',Size:100,VolumeType:'gp3',VolumeId:'v'}]},
    'ec2 describe-snapshots':{Snapshots:[{State:'completed',VolumeId:'v'}]},
    'sqs get-queue-url':(_n,args)=>({QueueUrl:'https://sqs.'+region+'.amazonaws.com/'+acct+'/'+args[1]}),
    'sqs get-queue-attributes':(_n,args)=>({Attributes:{QueueArn:'arn:aws:sqs:'+region+':'+acct+':'+args[1].split('/').at(-1),
      ApproximateNumberOfMessages:'0',ApproximateNumberOfMessagesNotVisible:'0',ApproximateNumberOfMessagesDelayed:'0'}}),
    ...overrides
  };
  return async (service,action,...args)=>{
    const key=service+' '+action, value=mock[key];
    assert.ok(value,'未許可のmock操作 '+key);
    return typeof value==='function'?value(args.at(-1),args):value;
  };
}

function b0(t){
  const ids=['B0-1','B0-2','B0-3','B0-4',...Array.from({length:50},(_,i)=>'BG-'+day+'-'+String(i+1).padStart(4,'0'))];
  const items=record(ids,key=>({s:'seeded',...(key!=='B0-1'?{code:sha(key).slice(0,20)}:{})}));
  return [{env:t,rows:54,inserted:54,existing:0},{version:1,items},{inquiries:53,messages:1,
    codesSha256:sha(Object.values(items).map(x=>x.code).filter(Boolean).sort().join(','))}];
}

test('T10 各組の固定対象・復旧点・障害・運営DBタスク・B0計54件の模擬照合',async()=>{
  for(const team of six){
    const approved=validatePlan(plan(team)),call=simulated(team);
    const endpoint=await verifySnapshot(approved,call,now);
    const actual=await verifyTargets(team,approved,call,endpoint);
    assert.equal(actual.services.api.imageDigest,approved.imageDigests.api);
    assert.equal(actual.headSha,approved.headSha);
    assert.equal(actual.resetApi.taskDefinitionArn,approved.resetApi.taskDefinitionArn);
    assert.notEqual(actual.services.api.taskDefinitionArn,actual.resetApi.taskDefinitionArn);
    verifyPreview(team,{preview:team,rehearsal:555,foreign:0});
    const preview=inventorySettings(inventory,digest,team,'reset');
    const base={inventory_release_sha256:digest,inventory_catalog_sha256:preview.fingerprint,inventory_verified:true,
      inventory_rows:6900,inventory_price:450000,inventory_total:5000,booked:0,inquiries:0,
      payments:0,daily_sales:0,reservations:10,exp_reservations:10,reviews:10,exp_reviews:10};
    checkDatabase({...base,atomic:true},base,{...base,inquiries:53},digest);
    assert.throws(()=>checkDatabase({...base,atomic:true},base,{...base,inquiries:53,daily_sales:1},digest));
    for(const mode of ['reset','check']){
      const cmd=inventoryCommand(inventory,digest,team,mode);
      const payload=JSON.stringify({containerOverrides:[{name:'api',command:['node','-e',cmd],environment:
        env({RESET_MODE:mode,DB_HOST:endpoint,DB_PORT:'5432',DB_SSL_ROOT_CERT:'/app/rds-ca.pem'})},
      {name:'agent',command:['node','-e','setInterval(()=>{},3600000)']}]});
      assert.ok(Buffer.byteLength(payload)<=8192);
    }
    assert.deepEqual(verifyDelivery(team,...b0(team)),{script:4,background:50});
  }
});

test('T07/T08/T11/T24/T30 停止未完・未保全・正式実行・旧予約・時間不足を拒否',()=>{
  for (const breakIt of [
    a=>a.prepared.allStopped=false,a=>a.prepared.evidenceSaved=false,a=>a.prepared.scoringSaved=false,
    a=>a.prepared.participantAccessLocked=false,a=>a.prepared.productionStarted=true,
    a=>a.prepared.teams.team4.ledgerSha256='',a=>a.prepared.runIds.pop(),a=>a.runId=id('team1'),
    a=>a.approval.scheduleSha256=h,a=>a.approval.region='us-east-1',a=>a.approval.legacyReservation='ENABLED',
    a=>a.approval.maintenanceApproved=false,a=>a.approval.deliveryApproved=false,a=>a.approval.resetApproved=false,
    a=>a.approval.phase='production',a=>a.approval.date='2026-12-15',a=>a.team='master',
    a=>delete a.approval.teams.team2.headSha,
    a=>a.approval.teams.team2.imageDigests.worker='sha256:'+sha('different'),
    a=>a.approval.teams.team2.resetApi.taskDefinitionArn=a.approval.teams.team2.taskDefinitions.api,
    a=>a.approval.teams.team2.resetApi=a.approval.teams.team5.resetApi,
    a=>a.approval.status='draft',a=>a.approval.teams.team6.roleArn=a.approval.teams.team1.roleArn,
    a=>a.approval.estimatedRemainingMs=0,a=>a.now=Date.parse(day+'T08:01:00+09:00')]){
    const input=plan();breakIt(input);
    assert.throws(()=>validatePlan(input),/予行後/);
  }
  for(const at of [day+'T02:59:59',day+'T08:30:00',day+'T09:00:00','2026-12-15T03:00:00','2026-12-18T03:00:00'])
    assert.throws(()=>checkClock(Date.parse(at+'+09:00')));
  checkClock(Date.parse(day+'T03:00:00+09:00'));
});

test('T09/T29 識別子不一致・未完成の復旧点・誤ったロールと障害・キューを拒否',async()=>{
  const t='team2', spec=target(t), get=simulated(t);
  const original=await get('rds','describe-db-snapshots');
  for(const change of [{Status:'creating'},{DbiResourceId:'other'},{SnapshotCreateTime:new Date(now-86400000).toISOString()}]){
    const call=simulated(t,{'rds describe-db-snapshots':{DBSnapshots:[{...original.DBSnapshots[0],...change}]}});
    await assert.rejects(verifySnapshot(spec,call,now),/復旧点/);
  }
  const who={Account:spec.accountId,Arn:'arn:aws:sts::'+spec.accountId+':assumed-role/tp-team2-nightly-reset/session'};
  checkRole(who,spec.accountId,'tp-team2-nightly-reset');
  assert.throws(()=>checkRole(who,op,'tp-team2-nightly-reset'));
  assert.throws(()=>checkRole(who,spec.accountId,'tp-team1-nightly-reset'));
  for(const overrides of [{'cloudwatch describe-alarms':{MetricAlarms:[{}]}},
    {'elbv2 describe-target-health':{TargetHealthDescriptions:[]}},
    {'sqs get-queue-attributes':{Attributes:{ApproximateNumberOfMessages:'1'}}},
    {'scheduler get-schedule':{Name:'tp-team2-ops-watch',State:'DISABLED'}}])
    await assert.rejects(verifyTargets(t,spec,simulated(t,overrides),host(t)),/予行後/);
  await assert.rejects(verifyTargets(t,spec,get,host('team4')),/対象DB/);
  spec.imageDigests.api='sha256:'+sha('old');
  await assert.rejects(verifyTargets(t,spec,get,host(t)),/Digest/);
});

test('T08/T14/T15/T17 保全版の実体とEFSを模した永続記録。応答途中でも再取得しない',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'reset-mock-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,'pin');
  const fetch=async (...args)=>{await writeFile(args.at(-1),'pin');return {VersionId:'version'};};
  const read=pin=>download(fetch,'mock-bucket','fixed-key',file,pin);
  await read({versionId:'version',sha256:h});
  await assert.rejects(read({versionId:'changed',sha256:h}));
  await assert.rejects(read({versionId:'version',sha256:sha('different')}));
  await rm(file);
  const attempts=await Promise.allSettled([claim(dir,{runId:'first'}),claim(dir,{runId:'second'})]);
  assert.equal(attempts.filter(x=>x.status==='fulfilled').length,1);
  await writeFile(join(dir,'reset.unsafe'),'unknown');
  await assert.rejects(claim(dir,{runId:'again'}));
  assert.equal(await readFile(join(dir,'reset.unsafe'),'utf8'),'unknown');
});

test('T12 本番予約・異なる組の予行予約・未確認の見本をDB照合で拒否',async()=>{
  const src=(await readFile(new URL('./rehearsal-check.cjs',import.meta.url),'utf8'))
    .replace("import('/app/src/seed.ts')",'Promise.resolve(seed)');
  const row={email:'k000001@demand.example.com',code:'k',idempotency_key:'tp-'+sha(contest+'/team1/K000001').slice(0,40)};
  const sample={code:'sample',idempotency_key:null};
  async function attempt(rows){
    const lines=[];
    class Client{
      async connect(){}
      async query(sql){
        if(sql.startsWith('FETCH'))return {rowCount:rows.length,rows:rows.splice(0)};
        assert.ok(/^(BEGIN READ ONLY|SET LOCAL|DECLARE)/.test(sql),'読取専用でないSQL');
      }
      async end(){}
    }
    const env={RESET_MODE:'preview',RESET_TEAM:'team1',DB_HOST:host('team1'),DB_SSL_ROOT_CERT:'cert'};
    await runInNewContext(src,{require:k=>k==='pg'?{Client}:{createHash},process:{env},URL,
      seed:{reviewSeed:()=>({columns:['code'],rows:[['sample']]})},console:{log:l=>lines.push(l)}});
    return lines[0];
  }
  assert.match(await attempt([sample,row]),/^RESET_RESULT/);
  assert.match(await attempt([sample,{...row,email:'d000001@demand.example.com'}]),/^RESET_ERROR/);
  assert.match(await attempt([sample,{...row,idempotency_key:'tp-'+sha(contest+'/team6/K000001').slice(0,40)}]),/^RESET_ERROR/);
  assert.match(await attempt([row]),/^RESET_ERROR/);
});

test('T25 B0の重複、欠落、DB不一致、参考組の取り違えを拒否',()=>{
  for (const breakIt of [a=>a[0].existing=1,a=>delete a[1].items['B0-2'],
    a=>a[1].items['B0-4'].code=a[1].items['B0-3'].code,a=>a[2].codesSha256=h,a=>a[0].env='team4']){
    const fixture=b0('team6');breakIt(fixture);
    assert.throws(()=>verifyDelivery('team6',...fixture),/予行後/);
  }
});
