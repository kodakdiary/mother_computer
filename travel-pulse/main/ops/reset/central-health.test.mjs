import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { definition, definitionSha, execute, probe, verifyContext } from './central-health.mjs';

const owner='481116707014',region='ap-northeast-1',family='travel-pulse-reset-health',name='reset-health';
const prefix='arn:aws:ecs:'+region+':'+owner+':',runner='travel-pulse-k6-production';
const taskDefinitionArn=prefix+'task-definition/'+family+':4';
const taskArn=prefix+'task/'+runner+'/'+'f'.repeat(32),clusterArn=prefix+'cluster/'+runner;
const t=Date.parse('2026-12-13T01:02:03Z');
const runId='20261213100203-23456',attempt='a'.repeat(32);
const metadata='http://169.254.170.2/v4/mock';
const targets=Object.fromEntries(Array.from({length:6},(_,i)=>{
  const team='team'+(i+1),account=String(100000000001+i);
  const dns='tp-'+team+'-123.'+region+'.elb.amazonaws.com';
  const arn='arn:aws:elasticloadbalancing:'+region+':'+account+':loadbalancer/app/tp-'+team+'/'+'0'.repeat(16);
  return [team,{account,dns,arn}];
}));

function fixture(team='team1') {
  const target=targets[team];
  const ctx={team,account:target.account,dns:target.dns,runId,taskDefinitionArn,definitionHash:definitionSha(targets),targets};
  const def={...definition(targets),status:'ACTIVE',taskDefinitionArn};
  const alb={LoadBalancerName:'tp-'+team,LoadBalancerArn:target.arn,DNSName:target.dns,
    Type:'application',Scheme:'internet-facing',State:{Code:'active'}};
  const task={taskArn,clusterArn,taskDefinitionArn,startedBy:attempt,group:name+'-'+team,launchType:'FARGATE',
    startedAt:new Date(t+50_000).toISOString(),stoppedAt:new Date(t+60_000).toISOString(),lastStatus:'STOPPED',
    containers:[{name,exitCode:0,imageDigest:def.containerDefinitions[0].image.split('@')[1]}],
    overrides:{containerOverrides:[{name,command:[team,runId,attempt]}]}};
  const row={schema:1,team,account:target.account,albArn:target.arn,runId,attempt,taskArn,method:'GET',
    path:'/api/health',sentAt:t+53_000,completedAt:t+53_100,httpStatus:200,status:'ok'};
  const f={ctx,alb,def,task,row,stamp:t+53_101,count:1,started:0,records:[],time:t,stopped:t+63_000,
    failures:[],sts:{techcon:owner,['tp-'+team]:target.account},pending:0,empty:0};
  const aws=async (profile,op,...args)=>{
    if(op==='sts get-caller-identity') return {Account:f.sts[profile]};
    if(op==='elbv2 describe-load-balancers') {
      assert.equal(profile,'tp-'+team);
      assert.deepEqual(args,['--names','tp-'+team]);
      return {LoadBalancers:[f.alb]};
    }
    assert.equal(profile,'techcon');
    switch(op){
      case 'ecs describe-task-definition':
        assert.deepEqual(args,['--task-definition',taskDefinitionArn]);
        return {taskDefinition:f.def};
      case 'ecs run-task': {
        f.started++;
        assert.equal(args[0],'--cli-input-json');
        const command=JSON.parse(args[1]);
        const net=command.networkConfiguration.awsvpcConfiguration;
        assert.equal(net.assignPublicIp,'DISABLED');
        assert.equal(net.subnets.length,2);
        assert.equal(net.securityGroups.length,1);
        assert.equal(command.count,1);
        assert.equal(command.cluster,clusterArn);
        assert.equal(command.taskDefinition,taskDefinitionArn);
        assert.equal(command.clientToken,attempt);
        assert.equal(command.startedBy,attempt);
        assert.deepEqual(command.overrides,{containerOverrides:[{name,command:[team,runId,attempt]}]});
        return {failures:f.failures,tasks:[{taskArn}]};
      }
      case 'ecs describe-tasks':
        assert.deepEqual(args,['--cluster',clusterArn,'--tasks',taskArn]);
        if (f.pending-->0) return {tasks:[{...f.task,lastStatus:'RUNNING'}],failures:[]};
        f.time=f.stopped;
        return {tasks:[f.task],failures:[]};
      case 'logs get-log-events':
        assert.deepEqual(args,['--log-group-name','/ecs/'+runner,'--log-stream-name',name+'/'+name+'/'+'f'.repeat(32),
          '--start-from-head','--limit','2','--no-paginate']);
        if (f.empty-->0) return {events:[]};
        return {events:Array.from({length:f.count},()=>({message:JSON.stringify(f.row),timestamp:f.stamp}))};
      default:throw new Error('unknown operation');
    }
  };
  f.dependencies={aws,attempt,now:()=>f.time,pause:async ms=>{f.time+=ms;},save:async (step,data)=>{f.records.push({step,data});}};
  f.run=()=>execute(f.ctx,f.dependencies);
  return f;
}

test('登録するエントリポイントをローカルで起動。メタデータと1回のGETだけを模擬する',()=>{
  const d=definition(targets),c=d.containerDefinitions[0];
  assert.equal(d.containerDefinitions.length,1);
  assert.equal(d.taskRoleArn,undefined);
  assert.equal(d.volumes,undefined);
  assert.equal(c.environment,undefined);
  assert.equal(c.readonlyRootFilesystem,true);
  assert.equal(c.user,'node');
  const [program,mode,flag,source,end]=c.entryPoint;
  assert.equal(program,'node');
  const mock=[
    'let calls=0;',
    'globalThis.fetch=async (url, options)=>{',
    ' if(options.redirect!=="error")throw Error("redirect");',
    ' if(++calls===1 && url===process.env.ECS_CONTAINER_METADATA_URI_V4+"/task")',
    '   return {ok:true,json:async()=>({Family:'+JSON.stringify(family)+',TaskARN:'+JSON.stringify(taskArn)+'})};',
    ' if(calls!==2 || url!=="http://'+targets.team2.dns+'/api/health" || options.method!=="GET")throw Error("request");',
    ' return {status:200,json:async()=>({status:"ok"})};',
    '};',
    'process.on("exit",()=>{if(calls!==2)process.exitCode=2});'
  ].join('\n');
  const json=execFileSync(process.execPath,[mode,flag,mock+'\n'+source,end,'team2',runId,attempt],{
    encoding:'utf8',env:{...process.env,ECS_CONTAINER_METADATA_URI_V4:metadata},windowsHide:true});
  const row=JSON.parse(json);
  assert.equal(row.taskArn,taskArn);
  assert.equal(row.runId,runId);
  assert.equal(row.attempt,attempt);
  assert.equal(row.albArn,targets.team2.arn);
  assert.equal(row.status,'ok');
  assert.equal(row.httpStatus,200);
});

test('許可しない環境・日時・メタデータは送信前に拒否',async()=>{
  let calls=0;
  for(const [argv,meta] of [[['master',runId,attempt],metadata],[['team1','other',attempt],metadata],
    [['team1',runId,attempt,'extra'],metadata],[['team1',runId,attempt],'http://example.invalid']]){
    await assert.rejects(probe(targets,argv,meta,async()=>{calls++;},Date.now),/invalid identity/);
  }
  assert.equal(calls,0);
});
test('リダイレクト、サービス停止、応答不一致、期限切れはいずれも再送しない',async()=>{
  for(const [status,health,delay] of [[301,'ok',300],[503,'ok',300],[200,'no',300],[200,'ok',10001]]) {
    let calls=0,clock=t;
    const request=async url=>{
      if(url===metadata+'/task')return {ok:true,json:async()=>({Family:family,TaskARN:taskArn})};
      calls++;
      clock+=delay;
      return {status,json:async()=>({status:health})};
    };
    await assert.rejects(probe(targets,['team1',runId,attempt],metadata,request,()=>clock),/unhealthy|stale/);
    assert.equal(calls,1);
  }
});

test('6つの固定対象それぞれで起動前検証は読取りだけ、終了確認は1件だけ起動し一意の証跡を保存',async()=>{
  for(const team of Object.keys(targets)){
    const f=fixture(team);
    await verifyContext(f.ctx,f.dependencies.aws);
    assert.equal(f.started,0);
    f.pending=2;
    f.empty=1;
    const result=await f.run();
    assert.equal(f.started,1);
    assert.deepEqual(f.records.map(r=>r.step),['request','started','verified']);
    assert.equal(result.exitCode,0);
    assert.equal(result.httpStatus,200);
    assert.equal(result.runId,runId);
    assert.equal(result.attempt,attempt);
    assert.equal(result.albArn,targets[team].arn);
    assert.equal(result.completedAt,new Date(f.row.completedAt).toISOString());
    assert.match(result.logSha256,/^[a-f0-9]{64}$/);
  }
});

test('対象差替え、別アカウント、タスク定義の変更では起動しない',async()=>{
  for(const mutate of [
    f=>f.ctx.dns='other',f=>f.ctx.team='master',f=>f.ctx.runId='yesterday',f=>f.ctx.definitionHash='wrong',
    f=>f.ctx.taskDefinitionArn=family,f=>f.alb.LoadBalancerArn+='0',f=>f.alb.DNSName+='x',f=>f.alb.State.Code='failed',
    f=>f.sts.techcon='other',f=>f.sts['tp-team1']='other',f=>f.def.status='INACTIVE',f=>f.def.taskRoleArn='other',
    f=>f.def.containerDefinitions[0].entryPoint[3]='other',f=>f.def.containerDefinitions[0].image='mutable',
    f=>f.def.containerDefinitions[0].secrets=[{}],f=>f.def.containerDefinitions[0].environment=[{}],
    f=>f.def.containerDefinitions[0].logConfiguration.options['awslogs-group']='other']){
    const f=fixture();
    mutate(f);
    await assert.rejects(f.run(),/固定|不一致|実環境/);
    assert.equal(f.started,0);
    assert.equal(f.records.length,0);
  }
});
test('起動の不確実性、タスク失敗、時刻・実行ID・応答の不一致、複数・欠落は全て未合格',async()=>{
  for(const mutate of [
    f=>f.failures=[{}],f=>f.task.taskArn+='0',f=>f.task.taskDefinitionArn+='0',f=>f.task.clusterArn+='0',
    f=>f.task.overrides.containerOverrides[0].command[2]='other',f=>f.task.startedBy='other',
    f=>f.task.containers[0].exitCode=1,f=>delete f.task.containers[0].exitCode,f=>f.task.containers[0].imageDigest='other',
    f=>f.task.startedAt=new Date(t-1).toISOString(),f=>f.task.stoppedAt=new Date(t+64_000).toISOString(),
    f=>f.row.team='team2',f=>f.row.runId='other',f=>f.row.account='other',f=>f.row.attempt='other',f=>f.row.taskArn='other',
    f=>f.row.albArn='other',f=>f.row.method='POST',f=>f.row.path='/other',f=>f.row.httpStatus=301,f=>f.row.status='failed',
    f=>f.row.sentAt=t+49_999,f=>delete f.row.completedAt,f=>f.row.completedAt=t+60_001,f=>f.stamp=t+53_099,
    f=>f.count=0,f=>f.count=2,f=>f.stopped=t+240_000]){
    const f=fixture();
    mutate(f);
    await assert.rejects(f.run(),/起動|失敗|不一致|一致しません|秒以内|一意/);
    assert.equal(f.started,1);
    assert.equal(f.records.some(r=>r.step==='verified'),false);
  }
});
