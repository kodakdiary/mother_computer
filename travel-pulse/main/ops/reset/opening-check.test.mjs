import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { demandEmail, idemKey } from '../contest/contest-lib.ts';
import { inquiryCode } from '../watch/src/deliver.ts';
import { assertReservationResetSafety, checkOpeningState, verifyOpeningTeam, verifyReservationTeam } from './opening-check.mjs';
import inventoryCatalog from './inventory-catalog.cjs';

const hash=value=>createHash('sha256').update(value).digest('hex');
const next='rehearsal-20261214-0000', prev='rehearsal-20261213-0600';
const sample={idempotency_key:null,code:'sample'};
const booking=(run,team='team1',id='K000001')=>({
  code:'non-public-booking',email:demandEmail(id),idempotency_key:idemKey(run,team,id)
});
const source=await readFile(new URL('./rehearsal-check.cjs',import.meta.url),'utf8');
const totals={reservations:2000,reviews:2000,payments:0,outbox:0,processed_events:0,daily_sales:0,
  campaigns:3,campaign_sold:0,inventory_rows:12684,booked:0,inventory_total:306530,inventory_price:411972400};
const ids=['B0-1','B0-2','B0-3','B0-4',...Array.from({length:50},(_,i)=>'BG-2026-12-14-'+String(i+1).padStart(4,'0'))];
const codes=ids.slice(1).map(inquiryCode);
const watch=()=>({version:1,items:Object.fromEntries(ids.map((id,i)=>[id,i?{s:'seeded',code:codes[i-1]}:{s:'seeded'}]))});
const fixture=()=>({...totals,team:'team1',inquiries:53,messages:1,SAMPLE:2000,missingSamples:0,
  PREVIOUS_REHEARSAL:0,CURRENT_REHEARSAL:0,UNKNOWN_OR_PRODUCTION:0,codesSha256:hash([...codes].sort().join(','))});

async function readBookings(rows,mode='inspect'){
  const lines=[],used=[];
  class Client{
    async connect(){}
    async end(){}
    async query(sql){
      used.push(sql);
      if(sql.startsWith('FETCH')) {
        const batch=rows.splice(0,2);return {rowCount:batch.length,rows:batch};
      }
      if(sql.startsWith('SELECT code FROM inquiries')) return {rows:codes.map(code=>({code}))};
      if(sql.startsWith('SELECT count')) return {rows:[{n:1}]};
      if(sql.startsWith('SELECT')) return {rows:[totals]};
      assert.match(sql,/^(BEGIN READ ONLY|SET LOCAL|DECLARE)/);
    }
  }
  const env={RESET_MODE:mode,RESET_TEAM:'team1',DB_HOST:'tp-team1-db.mock',DB_SSL_ROOT_CERT:'cert'};
  const proc={env};
  await runInNewContext(source.replace("import('/app/src/seed.ts')",'Promise.resolve(seed)'),{
    require:key=>key==='pg'?{Client}:{createHash},process:proc,URL,console:{log:x=>lines.push(x)},
    seed:{reviewSeed:()=>({columns:['code'],rows:[['sample']]})}
  });
  assert.equal(lines.length,1);
  assert.doesNotMatch(lines[0],/@|non-public-booking|tp-[a-f0-9]{40}|Q-[A-Z0-9]{10}/);
  assert.match(used[0],/^BEGIN READ ONLY/);
  return {failed:proc.exitCode===1,line:lines[0],result:JSON.parse(lines[0].split(' ')[1])};
}

test('N16 旧予行は実配信と同じ冪等キーで区別する。正式・他組・偽装メールは許可しない',async()=>{
  const rows=[sample,booking(prev),booking(next),booking(prev,'team2'),booking('contest2026','team1','D000001'),
    {...booking(next),idempotency_key:'wrong'},sample];
  const {failed,result}=await readBookings([...rows]);
  assert.equal(failed,false);
  assert.equal(result.SAMPLE,1);
  assert.equal(result.PREVIOUS_REHEARSAL,1);
  assert.equal(result.CURRENT_REHEARSAL,1);
  assert.equal(result.UNKNOWN_OR_PRODUCTION,4);
  assert.equal(result.missingSamples,0);
  assert.equal((await readBookings([sample,booking(next)],'preview')).failed,false);
  for(const invalid of [[sample,booking(prev)],[sample,booking(next,'team2')],[booking(next)],rows]){
    const attempt=await readBookings([...invalid],'preview');
    assert.equal(attempt.failed,true);
    assert.match(attempt.line,/^RESET_ERROR /);
    assert.throws(()=>assertReservationResetSafety(attempt.result));
  }
  for(const n of [-1,null,undefined,1,'0']) assert.throws(()=>assertReservationResetSafety({...fixture(),PREVIOUS_REHEARSAL:n}));
});

test('N16 予約ロック取得後に旧予行・正式・見本欠落があれば更新を許さない',async t=>{
  t.mock.method(Date,'now',()=>Date.parse('2026-12-14T03:10:00+09:00'));
  const samples=Array.from({length:2000},(_,i)=>({code:'s'+i,idempotency_key:null}));
  const src=inventoryCatalog.toString().replace('import("/app/src/seed.ts")','Promise.resolve(seed)');
  const guard=runInNewContext('('+src+')',{
    process:{env:{RESET_MODE:'reset',DB_HOST:'tp-team1-db.mock'}},Date,require:()=>({createHash}),
    seed:{reviewSeed:()=>({columns:['code'],rows:samples.map(x=>[x.code])})}
  });
  const check=async rows=>{
    const sql=[];
    await guard({query:async q=>{
      sql.push(q);
      assert.doesNotMatch(q,/TRUNCATE|INSERT|DELETE|^UPDATE/i);
      if(q.startsWith('SELECT EXISTS')) return {rows:[{found:false}]};
      if(q.startsWith('FETCH')) {const r=rows.splice(0,2000);return {rows:r,rowCount:r.length};}
    }},{mode:'reset',team:'team1',reset:Date.now()-1,deadline:Date.now()+999999},'guard');
    assert.match(sql[0],/^LOCK TABLE reservations IN SHARE ROW EXCLUSIVE MODE/);
  };
  await check([...samples,booking(next)]);
  for(const item of [booking(prev),booking(next,'team2'),booking('contest2026','team1','D000001'),sample])
    await assert.rejects(check([...samples,item]),/foreign booking/);
  await assert.rejects(check(samples.slice(1)),/missing sample/);
});

test('N02/N03 見本・在庫・販売・取引・B0の件数と受付番号集合を照合する',()=>{
  assert.deepEqual(checkOpeningState('team1',fixture(),watch()),{watchIds:54,codeMatches:53});
  for(const field of Object.keys(fixture()).filter(k=>typeof fixture()[k]==='number')){
    assert.throws(()=>checkOpeningState('team1',{...fixture(),[field]:fixture()[field]+1},watch()));
  }
  const changed=watch();changed.items['B0-2'].code='bogus';
  assert.throws(()=>checkOpeningState('team1',fixture(),changed));
  delete changed.items['B0-1'];
  assert.throws(()=>checkOpeningState('team1',fixture(),changed));
  assert.throws(()=>checkOpeningState('team2',fixture(),watch()));
});

function simulated(t,option={}) {
  t.mock.method(Date,'now',()=>Date.parse(option.now??'2026-12-14T03:05:00+09:00'));
  const acct='123456789001',region='ap-northeast-1',c='tp-team1';
  const prefix='arn:aws:ecs:'+region+':'+acct+':', dbHost=c+'-db.mock.ap-northeast-1.rds.amazonaws.com';
  const role='arn:aws:iam::'+acct+':role/'+c;
  const current=Object.fromEntries(['api','web','worker'].map(n=>[n,prefix+'task-definition/'+c+'-'+n+':8']));
  const taskDefinitionArn=prefix+'task-definition/'+c+'-api:5',imageDigest='sha256:'+hash('ops');
  const taskArn=prefix+'task/'+c+'/'+'a'.repeat(32);
  const env=x=>Object.entries(x).map(([name,value])=>({name,value}));
  const aws={subnets:['subnet-abcd','subnet-ef01'],securityGroups:['sg-ff01'],assignPublicIp:'ENABLED'};
  const events=[],store=new Map(),requests=[];
  const before=Buffer.from(JSON.stringify(watch()));
  const target={accountId:acct,roleArn:role+'-nightly-reset',dbIdentifier:c+'-db',runId:'rh-20261214-0000-team1',
    taskDefinitions:current,resetApi:{taskDefinitionArn,imageDigest},openingWatchSha256:hash(before)};
  const call=async (op,...args)=>{
    const arg=k=>args[args.indexOf(k)+1];
    events.push(op);
    switch(op){
      case 'sts get-caller-identity':return {Account:acct,Arn:'arn:aws:sts::'+acct+':assumed-role/tp-team1-nightly-reset/demo'};
      case 'rds describe-db-instances':return {DBInstances:[{DBInstanceArn:'arn:aws:rds:'+region+':'+acct+':db:'+c+'-db',
        DBInstanceStatus:'available',Endpoint:{Address:dbHost,Port:5432}}]};
      case 'ecs describe-task-definition':return {taskDefinition:{family:c+'-api',taskDefinitionArn,status:'ACTIVE',
        executionRoleArn:role+'-ecs-execution',taskRoleArn:role+'-ecs-task',containerDefinitions:[
          {name:'api',image:'481116707014.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/api:ops'},
          {name:'agent'},{name:'proxy',environment:env({PG_HOST:dbHost,PG_PORT:'5432',PG_CA:'/app/rds-ca.pem'})}]}};
      case 'ecs describe-services':return {failures:[],services:Object.keys(current).map(n=>({serviceName:n,status:'ACTIVE',
        serviceArn:prefix+'service/'+c+'/'+n,taskDefinition:current[n],runningCount:1,desiredCount:1,pendingCount:0,
        deployments:[{rolloutState:'COMPLETED'}],networkConfiguration:{awsvpcConfiguration:aws}}))};
      case 'ecs run-task':{
        assert.equal(arg('--task-definition'),taskDefinitionArn);
        assert.equal(arg('--client-token'),arg('--started-by'));
        assert.ok(store.has(arg('--started-by').replace(/-20261214$/,'-request')));
        assert.deepEqual(JSON.parse(arg('--network-configuration')),{awsvpcConfiguration:aws});
        assert.ok(Buffer.byteLength(arg('--overrides'))<=8192);
        const overrides=JSON.parse(arg('--overrides'));
        assert.equal(overrides.containerOverrides[0].environment[0].value,'inspect');
        requests.push({startedBy:arg('--started-by'),taskDefinitionArn,taskArn,overrides,launchType:'FARGATE',
          containers:[{name:'api',exitCode:0,lastStatus:'STOPPED',imageDigest:option.wrongDigest?'wrong':imageDigest}],
          lastStatus:'STOPPED',stoppedAt:new Date(Date.now()).toISOString()});
        if(option.responseLost)throw Error('lost response');
        return {failures:[],tasks:requests};
      }
      case 'ecs list-tasks':return {taskArns:args.includes('STOPPED') && !option.invisible?[taskArn]:[]};
      case 'ecs describe-tasks':return {tasks:requests,failures:[]};
      case 'logs get-log-events':return {events:[{message:'RESET_RESULT '+JSON.stringify({...fixture(),...option.counts})}]};
      case 'sqs get-queue-url':return {QueueUrl:'https://sqs.'+region+'.amazonaws.com/'+acct+'/'+arg('--queue-name')};
      case 'sqs get-queue-attributes':return {Attributes:{QueueArn:'arn:aws:sqs:'+region+':'+acct+':'+arg('--queue-url').split('/').at(-1),
        ApproximateNumberOfMessages:'0',ApproximateNumberOfMessagesNotVisible:'0',ApproximateNumberOfMessagesDelayed:'0'}};
      default:throw Error('unexpected AWS operation '+op);
    }
  };
  const central=async (op,...args)=>{
    assert.equal(op,'s3api get-object');
    assert.ok(args.includes('team1/delivery.json'));
    await writeFile(args.at(-1),before);
    return {ContentLength:before.length};
  };
  return {team:'team1',target,call,central,store,requests,events,
    record:async(k,v)=>{assert.ok(!store.has(k));store.set(k,v);},lookup:async k=>store.get(k)??null};
}

test('N01/N02/N10 03時に固定APIで照会し、同じ日の照会済みタスクを新規起動しない',async t=>{
  const io=simulated(t);
  const result=await verifyOpeningTeam(io);
  assert.equal(result.verified,true);
  assert.equal(result.watchIds,54);
  assert.equal(result.counts.SAMPLE,2000);
  assert.equal((await verifyOpeningTeam(io)).taskArn,result.taskArn);
  assert.equal(io.requests.length,1);
});
test('N11 起動応答を受け取れなくても既存の停止済みタスクを照合する',async t=>{
  const io=simulated(t,{responseLost:true});
  assert.equal((await verifyOpeningTeam(io)).verified,true);
  assert.ok(io.events.includes('ecs list-tasks'));
  assert.equal(io.requests.length,1);
});
test('N11 結果不明なら新規起動せず照会を継続する',async t=>{
  const io=simulated(t,{responseLost:true,invisible:true});
  for(let i=0;i<2;i++)await assert.rejects(verifyOpeningTeam(io),/結果が不明/);
  assert.equal(io.requests.length,1);
  assert.ok(!io.store.has('opening-team1-counts'));
});
test('N03 運営用APIのDigestが違えば不成立',async t=>{
  const io=simulated(t,{wrongDigest:true});
  await assert.rejects(verifyOpeningTeam(io),/Digest/);
  assert.ok(!io.store.has('opening-team1-counts'));
});
test('N04 終了後の予約帰属の確認は見本と当夜分のみ受理する',async t=>{
  const io=simulated(t,{counts:{reservations:2001,CURRENT_REHEARSAL:1}});
  assert.equal((await verifyReservationTeam(io)).reservationSafetyVerified,true);
});
test('N16 旧予行を見つけたら件数を残し停止する',async t=>{
  const io=simulated(t,{counts:{reservations:2001,PREVIOUS_REHEARSAL:1}});
  await assert.rejects(verifyReservationTeam(io),/旧予行/);
  assert.equal(io.store.get('reservations-team1-counts').counts.PREVIOUS_REHEARSAL,1);
});
test('N06 正式夜間に開幕検査用タスクを起動しない',async t=>{
  const io=simulated(t,{now:'2026-12-15T03:05:00+09:00'});
  await assert.rejects(verifyOpeningTeam(io));
  assert.equal(io.events.length,0);
});
