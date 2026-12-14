// 12/14 のAWS運営タスク専用。保存した承認と予行結果、実際の対象を同じ一回の初期化に結び付ける。
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile,writeFile,statfs,readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify,isDeepStrictEqual as same } from 'node:util';
import { roster } from '../contest/team-roster.mjs';
import { inventorySettings } from './inventory-release.mjs';

const exec=promisify(execFile);
const sha=b=>createHash('sha256').update(b).digest('hex');
const hash=s=>typeof s==='string' && /^[0-9a-f]{64}$/.test(s);
const version=s=>typeof s==='string' && s!=='null' && /^[A-Za-z0-9._+/=-]{1,1024}$/.test(s);
const insist=(test,what)=>{if(!test) throw Error('予行後の初期化を停止　'+what);};
const op='481116707014', region='ap-northeast-1', day='2026-12-14', prefix='maintenance/'+day+'/';
const contest='rehearsal-20261214-0000', role='travel-pulse-nightly-maintenance-rehearsal';
const start=Date.parse(day+'T03:00:00+09:00'), deadline=Date.parse(day+'T08:30:00+09:00');
const participant=Date.parse(day+'T09:00:00+09:00');
const idFor=team=>'rh-20261214-0000-'+team;
const six=roster.executionTeams;
const services=['api','web','worker'];
const read=async p=>JSON.parse(await readFile(p,'utf8'));
const save=(dir,name,data)=>writeFile(join(dir,name),JSON.stringify(data)+'\n',{flag:'wx',mode:0o600});
const arn=(account,kind,suffix)=>'arn:aws:'+kind+':'+region+':'+account+':'+suffix;
const profile=team=>'tp-'+team;
const watchBucket='travel-pulse-watch-'+op;
const envOf=c=>Object.fromEntries(c.environment.map(x=>[x.name,x.value]));

export function checkClock(now,estimate=0) {
  insist(Number.isSafeInteger(now) && Number.isSafeInteger(estimate) && estimate>=0 &&
    start<=now && now<deadline && now+estimate<=deadline,'実行期限または残時間');
}

export function validatePlan({approval:a,prepared:p,approvalSha256,account,team,runId,schedule:raw,now,starting=true}) {
  const s=JSON.parse(raw), n=s.nightlyMaintenance;
  insist(s.rehearsal?.enabled===true && s.rehearsal.date===day && s.rehearsal.window.to==='03:00' &&
    s.rehearsal.officialResultEligible===false && n?.enabled===true && n.fullResetDate===day &&
    n.preserveProductionData===true && n.startTime==='03:00' && n.timezone==='Asia/Tokyo' &&
    Date.parse(n.rehearsalResetDeadline)===deadline && Date.parse(s.participantStart)===participant &&
    same(s.nights,['2026-12-15','2026-12-16','2026-12-17','2026-12-18']), '正本の日程');
  insist(a.schemaVersion===1 && a.status==='approved' && a.phase==='rehearsal' && a.date===day &&
    a.maintenanceApproved===true && a.deliveryApproved===true && a.resetApproved===true &&
    a.runId==='maintenance-20261214' && !a.fixture && !a.testOnly && a.validationMode!=='fixture' &&
    a.contest===contest && a.scheduleSha256===sha(raw) && a.fullReset===true && a.legacyReservation==='PAUSED' &&
    typeof a.approvalId==='string' && a.approvalId.trim() && a.accountId===op && a.region===region &&
    a.taskRoleArn==='arn:aws:iam::'+op+':role/'+role && Number.isSafeInteger(a.estimatedRemainingMs) &&
    a.estimatedRemainingMs>0 && same(Object.keys(a.teams).sort(),six),'承認と実行日');
  checkClock(now,starting?a.estimatedRemainingMs:0);
  insist(hash(approvalSha256) && p.approvalSha256===approvalSha256 && p.phase===a.phase && p.date===day &&
    p.runId===a.runId && hash(p.reportSha256) &&
    p.contest===contest && p.allStopped===true && p.evidenceSaved===true && p.scoringSaved===true &&
    p.participantAccessLocked===true && p.productionStarted===false &&
    same([...p.runIds].sort(),six.map(idFor)) && same(Object.keys(p.teams).sort(),six),'全組の終了と台帳・集計保全');
  insist(six.includes(team) && runId===idFor(team) && a.teams[team].accountId===account &&
    /^[0-9]{12}$/.test(account) && account!==op,'対象の環境とアカウント');
  for (const t of six) {
    const target=a.teams[t], proof=p.teams[t];
    const base=arn(target.accountId,'ecs','task-definition/tp-'+t+'-api:');
    insist(/^[0-9a-f]{40}$/.test(target.headSha) && target.imageDigests?.worker===target.imageDigests?.api &&
      target.resetApi?.taskDefinitionArn?.startsWith(base) &&
      /^[1-9]\d*$/.test(target.resetApi.taskDefinitionArn.slice(base.length)) &&
      target.resetApi.taskDefinitionArn!==target.taskDefinitions?.api &&
      /^sha256:[0-9a-f]{64}$/.test(target.resetApi.imageDigest),'配備版と運営の単発タスク '+t);
    insist(target.runId===idFor(t) && target.dbIdentifier==='tp-'+t+'-db' &&
      target.roleArn==='arn:aws:iam::'+target.accountId+':role/tp-'+t+'-nightly-reset' &&
      target.snapshotId==='tp-'+t+'-nightly-20261214' && proof.runId===target.runId &&
      proof.snapshotId===target.snapshotId && proof.verified===true && version(proof.manifestVersion) &&
      version(proof.ledgerVersion) && hash(proof.manifestSha256) && hash(proof.ledgerSha256),
      '予行と復旧点の対応 '+t);
  }
  insist(new Set(six.map(t=>a.teams[t].accountId)).size===6,'アカウントの重複');
  return a.teams[team];
}

export function checkRole(who,account,name) {
  const base='arn:aws:sts::'+account+':assumed-role/'+name+'/';
  insist(who.Account===account && who.Arn?.startsWith(base) && /^[a-zA-Z0-9+=,.@_-]+$/.test(who.Arn.slice(base.length)),
    '想定した引受ロールが使われていません');
}

export async function verifySnapshot(target,call,now) {
  const {accountId,dbIdentifier,snapshotId}=target;
  const {DBInstances:dbs}=await call('rds','describe-db-instances','--db-instance-identifier',dbIdentifier);
  const {DBSnapshots:snaps}=await call('rds','describe-db-snapshots','--db-snapshot-identifier',snapshotId);
  const db=dbs[0], snap=snaps[0], at=Date.parse(snap?.SnapshotCreateTime);
  insist(dbs.length===1 && db.DBInstanceIdentifier===dbIdentifier && db.DBInstanceStatus==='available' &&
    db.DBInstanceArn===arn(accountId,'rds','db:'+dbIdentifier) && db.Endpoint?.Address.startsWith(dbIdentifier+'.') &&
    snaps.length===1 && snap.Status==='available' && snap.SnapshotType==='manual' && snap.DBInstanceIdentifier===dbIdentifier &&
    snap.DBSnapshotArn===arn(accountId,'rds','snapshot:'+snapshotId) && snap.DBSnapshotIdentifier===snapshotId &&
    db.DbiResourceId && db.DbiResourceId===snap.DbiResourceId && at>=start && at<=now,'RDSの復旧点が不明または未完成');
  return db.Endpoint.Address;
}

export async function verifyQueues(team,account,call) {
  const keys=['ApproximateNumberOfMessages','ApproximateNumberOfMessagesNotVisible','ApproximateNumberOfMessagesDelayed'];
  const entries={};
  for(const name of ['tp-'+team+'-events','tp-'+team+'-events-dlq']){
    const {QueueUrl:url}=await call('sqs','get-queue-url','--queue-name',name,'--queue-owner-aws-account-id',account);
    insist(url==='https://sqs.'+region+'.amazonaws.com/'+account+'/'+name,'キューの所有者');
    const {Attributes:attrs}=await call('sqs','get-queue-attributes','--queue-url',url,'--attribute-names','QueueArn',...keys);
    insist(attrs.QueueArn===arn(account,'sqs',name) && keys.every(k=>attrs[k]==='0'),'キュー／DLQが空でない、または未確認');
    entries[name]=attrs;
  }
  return entries;
}

export function verifyWatch(team,td,sched,target) {
  const watch=profile(team)+'-ops-watch';
  const cfg=envOf(td.containerDefinitions.find(c=>c.name==='watch'));
  insist(sched.Name===watch && sched.State==='ENABLED' && sched.ScheduleExpression==='rate(5 minutes)' &&
    sched.Target.Arn===arn(target.accountId,'ecs','cluster/'+watch) &&
    sched.Target.EcsParameters.TaskDefinitionArn===target.taskDefinitions.watch &&
    !sched.Target.Input && cfg.WATCH_ENV===team && cfg.WATCH_CLUSTER===profile(team) &&
    cfg.WATCH_BUCKET===watchBucket && cfg.WATCH_WRITES==='1' && ['','seed'].includes(cfg.WATCH_B0??'') &&
    !cfg.WATCH_MODE && Date.parse(cfg.WATCH_START)===participant,'見張りの時刻・送達方式または定義');
}

async function verifyFaults(team,defs,call){
  const marker=(await readFile(new URL('../contest/faults-expected.conf',import.meta.url),'utf8'))
    .split(/\r?\n/).find(line=>line.startsWith(team+' '))?.split(/\s+/)[1];
  insist(marker==='api_cpu=30%,db=150ms,cache=10ms,no_watch,waste,helper=a9a4445','障害条件の正本');
  const c=profile(team);
  const cpu=defs.api.containerDefinitions.find(x=>x.name==='agent');
  insist(cpu?.cpu===Math.floor(256*0.3) && cpu.image.endsWith(':a9a4445'),'CPU条件');
  for(const service of ['api','worker']){
    const proxy=defs[service].containerDefinitions.find(x=>x.name==='proxy');
    insist(proxy?.image.endsWith(':a9a4445') && envOf(proxy).PG_DELAY_MS==='150' &&
      envOf(proxy).REDIS_DELAY_MS==='10','DB・キャッシュ条件');
  }
  const alarms=await call('cloudwatch','describe-alarms','--alarm-names',
    ...['alb-5xx','api-unhealthy','api-latency-p95','events-dlq','events-age','db-cpu','db-storage'].map(s=>c+'-'+s));
  const logs=await call('logs','describe-log-groups','--log-group-name-prefix','/'+c+'/');
  insist(alarms.MetricAlarms?.length===0 && services.every(s=>logs.logGroups.some(g=>g.logGroupName==='/'+c+'/'+s &&
    g.retentionInDays===1)),'監視条件');
  const tag=s=>'Name=tag:Name,Values='+c+s;
  const {Addresses:ips}=await call('ec2','describe-addresses','--filters',tag('-spare'));
  const {Volumes:vols}=await call('ec2','describe-volumes','--filters',tag('-data'));
  const {Snapshots:snaps}=await call('ec2','describe-snapshots','--owner-ids','self','--filters',tag('-data-backup'));
  insist(ips.length===1 && !ips[0].AssociationId && vols.length===1 && vols[0].State==='available' &&
    vols[0].Size===100 && vols[0].VolumeType==='gp3' && snaps.length===1 && snaps[0].State==='completed' &&
    vols[0].VolumeId===snaps[0].VolumeId,'既存の課題用資源');
  return marker;
}

export async function verifyTargets(team,target,call,dbHost) {
  const {accountId:account,taskDefinitions:ids,imageDigests:images}=target;
  const c=profile(team), defs={}, proof={};
  const result=await call('ecs','describe-services','--cluster',c,'--services',...services);
  insist(result.failures?.length===0 && result.services?.length===3,'通常の3サービス');
  for(const name of [...services,'watch']){
    const family=c+'-'+(name==='watch'?'ops-watch':name);
    const base=arn(account,'ecs','task-definition/'+family+':');
    insist(ids[name].startsWith(base) && /^[1-9]\d*$/.test(ids[name].slice(base.length)) &&
      /^sha256:[0-9a-f]{64}$/.test(images[name]),'タスク定義とDigest '+name);
    const {taskDefinition:td}=await call('ecs','describe-task-definition','--task-definition',ids[name]);
    const main=td.containerDefinitions.find(x=>x.name===name);
    insist(td.taskDefinitionArn===ids[name] && td.status==='ACTIVE' && td.family===family && main,'固定定義 '+name);
    defs[name]=td;
    if(name==='watch'){
      insist(envOf(main).DB_HOST===dbHost,'見張りの対象DB');
      verifyWatch(team,td,await call('scheduler','get-schedule','--name',family),target);
      continue;
    }
    const repo=name==='worker'?'api':name;
    const registry=account+'.dkr.ecr.'+region+'.amazonaws.com/participant-'+team;
    insist(main.image===registry+'/'+repo+'@'+images[name] && images.worker===images.api &&
      td.executionRoleArn==='arn:aws:iam::'+account+':role/participant-'+team+'-execution','Actionsの配備先とDigest '+name);
    if(name!=='web'){
      const proxy=td.containerDefinitions.find(x=>x.name==='proxy');
      insist((proxy?envOf(proxy).PG_HOST:envOf(main).DB_HOST)===dbHost,'対象DB '+name);
    }
    const s=result.services.find(x=>x.serviceName===name);
    insist(s?.serviceArn===arn(account,'ecs','service/'+c+'/'+name) && s.taskDefinition===ids[name] &&
      s.status==='ACTIVE' && s.desiredCount>0 && s.runningCount===s.desiredCount && s.pendingCount===0 &&
      s.deployments?.length===1 && s.deployments[0].rolloutState==='COMPLETED','安定した公式版 '+name);
    const {taskArns}=await call('ecs','list-tasks','--cluster',c,'--service-name',name);
    insist(taskArns.length===s.desiredCount && taskArns.length<=100,'対象タスク数 '+name);
    const {tasks,failures}=await call('ecs','describe-tasks','--cluster',c,'--tasks',...taskArns);
    insist(failures?.length===0 && tasks.length===taskArns.length && tasks.every(t=>
      t.taskDefinitionArn===ids[name] && t.lastStatus==='RUNNING' && t.healthStatus!=='UNHEALTHY' &&
      t.containers.find(x=>x.name===name)?.imageDigest===images[name]),'稼働中の公式Digest '+name);
    proof[name]={taskDefinitionArn:ids[name],imageDigest:images[name],desired:s.desiredCount,running:s.runningCount};
    if(name!=='worker'){
      const lb=s.loadBalancers?.[0],port=name==='api'?3000:8080;
      insist(s.loadBalancers?.length===1 && lb.containerName===name && lb.containerPort===port &&
        lb.targetGroupArn.startsWith(arn(account,'elasticloadbalancing','targetgroup/'+family+'/')),
        '入口の対象 '+name);
      const {TargetHealthDescriptions:targets}=await call('elbv2','describe-target-health','--target-group-arn',lb.targetGroupArn);
      const ips=tasks.map(t=>t.containers.find(x=>x.name===name).networkInterfaces?.[0]?.privateIpv4Address);
      insist(targets.length===ips.length && ips.every(ip=>ip && targets.some(x=>x.Target.Id===ip &&
        x.Target.Port===port && x.TargetHealth.State==='healthy')),'ALBの正常性 '+name);
      proof[name].healthyTargets=targets.length;
    }
  }
  // 稼働中のAPI定義は変更しない。DB操作は既にRunTaskとPassRoleを許可した運営用の単発タスクに限る。
  const {taskDefinition:reset}=await call('ecs','describe-task-definition','--task-definition',target.resetApi.taskDefinitionArn);
  const primary=reset.containerDefinitions.find(x=>x.name==='api');
  const proxy=reset.containerDefinitions.find(x=>x.name==='proxy');
  const roleBase='arn:aws:iam::'+account+':role/'+c+'-ecs-';
  insist(reset.taskDefinitionArn===target.resetApi.taskDefinitionArn && reset.status==='ACTIVE' &&
    reset.family===c+'-api' && reset.executionRoleArn===roleBase+'execution' && reset.taskRoleArn===roleBase+'task' &&
    primary?.image?.startsWith(op+'.dkr.ecr.'+region+'.amazonaws.com/travel-pulse/api:') &&
    proxy && envOf(proxy).PG_HOST===dbHost,'運営用単発APIの版・権限・対象DB');
  const faults=await verifyFaults(team,defs,call);
  const queues=await verifyQueues(team,account,call);
  const resource='service/'+c+'/api';
  const {ScalableTargets:scaling}=await call('application-autoscaling','describe-scalable-targets',
    '--service-namespace','ecs','--resource-ids',resource);
  const scale=scaling[0];
  insist(scaling.length===1 && scale.ResourceId===resource && scale.ScalableDimension==='ecs:service:DesiredCount' &&
    scale.MinCapacity>0 && scale.MinCapacity<=proof.api.desired && scale.MaxCapacity>=proof.api.desired,
    'APIの台数上限・下限');
  return {headSha:target.headSha,resetApi:target.resetApi,services:proof,faults,queues,capacity:{min:scale.MinCapacity,max:scale.MaxCapacity}};
}

export function verifyDelivery(team,row,entry,db){
  insist(row.env===team && row.rows===54 && row.inserted===54 && row.existing===0,'B0再投入または不足');
  const ids=['B0-1','B0-2','B0-3','B0-4',...Array.from({length:50},(_,i)=>'BG-'+day+'-'+String(i+1).padStart(4,'0'))];
  const codes=ids.slice(1).map(id=>entry.items[id]?.code);
  insist(entry.version===1 && Object.keys(entry.items).length===54 && ids.every(id=>entry.items[id]?.s==='seeded') &&
    codes.every(Boolean) && new Set(codes).size===53 && db.inquiries===53 && db.messages===1 &&
    db.codesSha256===sha(codes.sort().join(',')),'B0台本4件・背景50件と送達記録');
  return {script:4,background:50};
}

export function checkDatabase(first,second,final,digest) {
  insist(first.atomic===true && hash(digest) && second.inventory_release_sha256===digest &&
    second.inventory_verified===true && hash(second.inventory_catalog_sha256) &&
    second.inventory_rows>0 && second.inventory_price>0 && second.inventory_total>0 &&
    second.booked===0 && second.inquiries===0 && second.payments===0 && second.daily_sales===0 &&
    second.reservations===second.exp_reservations && second.reviews===second.exp_reviews,
    '料金・在庫・初期予約・売上の検証');
  const {atomic,...sample}=first;
  insist(same(sample,second) && same({...second,inquiries:53},final),'初期化直後、確認後、B0投入後の状態');
}

const cli=profile=>async (...args)=>{
  try {
    const {stdout}=await exec('aws',[...args,'--profile',profile,'--region',region,
      '--output','json','--no-cli-pager','--cli-connect-timeout','5','--cli-read-timeout','15'],
      {timeout:30000,maxBuffer:8*1024*1024});
    return JSON.parse(stdout);
  } catch { throw Error('AWS照合失敗 '+args.slice(0,2).join(' ')); }
};

export async function download(call,bucket,key,path,pin) {
  insist(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket),'バケット');
  if(pin) insist(version(pin.versionId) && hash(pin.sha256),'固定版の指定');
  const meta=await call('s3api','get-object','--bucket',bucket,'--key',key,
    '--expected-bucket-owner',op,...(pin?['--version-id='+pin.versionId]:[]),path);
  const body=await readFile(path);
  if(pin) insist(meta.VersionId===pin.versionId && sha(body)===pin.sha256,'保存版の不一致 '+key);
  return body;
}

export function verifyPreview(team,before) {
  insist(before.preview===team && before.foreign===0 && Number.isSafeInteger(before.rehearsal) &&
    before.rehearsal>=0,'見本と今回の予約以外のデータ');
}

export async function claim(dir,record) {
  insist((await readdir(dir)).length===0,'処理記録が残っています。再実行禁止');
  await save(dir,'claim.json',record);
}

async function main() {
  const [action,team,account,runId,resetId,...extra]=process.argv.slice(2);
  const e=process.env, temp=e.HOME;
  checkClock(Date.now());
  insist(!extra.length && six.includes(team) && runId===idFor(team) && /^\d{14}-\d{1,5}$/.test(resetId) &&
    e.TP_RESET_NIGHTLY==='1' && e.TP_MAINT_KEY===prefix+'approval.json' && e.AWS_REGION===region &&
    e.AWS_PROFILE===profile(team),'実行元と対象');
  const dir='/ledger/'+prefix+team;
  insist((await statfs(dir)).type===0x6969,'EFSがマウントされていません');
  const central=cli('techcon'), call=cli(profile(team));
  const approvalSha256=e.TP_MAINT_SHA256, preparedSha256=e.TP_PREPARED_SHA256;
  const bucket=e.TP_MAINT_BUCKET;
  const files=key=>join(temp,key+'.json');
  if(action==='prepare'){
    checkRole(await central('sts','get-caller-identity'),op,role);
    checkRole(await call('sts','get-caller-identity'),account,profile(team)+'-nightly-reset');
    await download(central,bucket,e.TP_MAINT_KEY,files('approval'),{versionId:e.TP_MAINT_VERSION,sha256:approvalSha256});
    await download(central,bucket,prefix+'prepared.json',files('prepared'),{versionId:e.TP_PREPARED_VERSION,sha256:preparedSha256});
  }
  const raw=await readFile(files('approval')), preserved=await readFile(files('prepared'));
  insist(sha(raw)===approvalSha256 && sha(preserved)===preparedSha256,'承認または保全記録の不一致');
  const approval=JSON.parse(raw), prepared=JSON.parse(preserved);
  const target=validatePlan({approval,prepared,approvalSha256,account,team,runId,
    schedule:await readFile(new URL('../contest/schedule.json',import.meta.url)),now:Date.now(),
    starting:['prepare','authorize','stopped'].includes(action)});
  const receipt={schemaVersion:1,team,runId,accountId:account,region,snapshotId:target.snapshotId,resetId,
    approvalSha256,preparedSha256};
  const {inventory,health}=approval;
  if(action==='prepare'){
    insist(inventory.bucket===bucket && inventory.key===prefix+'inventory.json' && hash(health.definitionHash) &&
      /^arn:aws:ecs:ap-northeast-1:481116707014:task-definition\/[\w-]+:\d+$/.test(health.taskDefinitionArn),
      '在庫または入口確認の固定情報');
    const bytes=await download(central,bucket,inventory.key,files('inventory'),inventory);
    inventorySettings(bytes,inventory.sha256,team,'reset');
    await save(temp,'targets.json',health.targets);
    const host=await verifySnapshot(target,call,Date.now());
    const initial=await verifyTargets(team,target,call,host);
    checkClock(Date.now(),approval.estimatedRemainingMs);
    await claim(dir,receipt);
    await save(dir,'initial.json',initial);
    console.log(health.taskDefinitionArn,health.definitionHash,inventory.sha256,target.taskDefinitions.api,
      target.taskDefinitions.watch,target.resetApi.taskDefinitionArn,target.resetApi.imageDigest,target.imageDigests.watch);
    return;
  }
  insist(same(await read(join(dir,'claim.json')),receipt),'対象を占有できていません');
  if(action==='deadline') return;
  const get=name=>read(join(dir,name+'.json'));
  verifyPreview(team,await get('preview'));
  if(action==='watch'){
    // 台数復帰とDB確認の待機中に通常配信が再開されていないことを照合する。
    const {taskDefinition:td}=await call('ecs','describe-task-definition','--task-definition',target.taskDefinitions.watch);
    insist(td.taskDefinitionArn===target.taskDefinitions.watch && td.status==='ACTIVE','見張りの固定定義');
    verifyWatch(team,td,await call('scheduler','get-schedule','--name',profile(team)+'-ops-watch'),target);
    checkClock(Date.now());
    return;
  }
  if(action==='authorize'){
    const host=await verifySnapshot(target,call,Date.now());
    insist(same(await get('initial'),await verifyTargets(team,target,call,host)),'停止直前に環境が変化');
    checkClock(Date.now(),approval.estimatedRemainingMs);
    return;
  }
  if(action==='stopped'){
    const state=await call('ecs','describe-services','--cluster',profile(team),'--services','api','worker');
    insist(state.failures?.length===0 && state.services?.length===2 && ['api','worker'].every(name=>
      state.services.some(s=>s.serviceName===name && s.taskDefinition===target.taskDefinitions[name] &&
      s.desiredCount===0 && s.runningCount===0 && s.pendingCount===0)),'停止確認');
    await verifySnapshot(target,call,Date.now());
    await verifyQueues(team,account,call);
    checkClock(Date.now(),approval.estimatedRemainingMs);
    return;
  }
  insist(action==='finish','不明な処理');
  const after=await get('post-b0');
  checkDatabase(await get('reset'),await get('checked'),after,inventory.sha256);
  insist(after.inventory_catalog_sha256===inventorySettings(await readFile(files('inventory')),inventory.sha256,team,'check').fingerprint,
    '在庫とセールの実測ハッシュ');
  const delivery=await download(central,watchBucket,team+'/delivery.json',files('delivery'));
  const b0=verifyDelivery(team,await get('seed-b0'),JSON.parse(delivery),await get('delivery'));
  const healthProof=await get('reset-health-'+resetId+'/verified');
  insist(healthProof.account===account && healthProof.team===team && healthProof.runId===resetId &&
    healthProof.httpStatus===200 && healthProof.status==='ok' && healthProof.definitionHash===health.definitionHash &&
    healthProof.taskDefinitionArn===health.taskDefinitionArn,'運営経由の正常性確認');
  const current=await verifyTargets(team,target,call,await verifySnapshot(target,call,Date.now()));
  insist(same(current,await get('initial')),'初期化前後で環境が変化');
  const now=Date.now();
  checkClock(now);
  await save(dir,'verified.json',{...receipt,status:'OK',completedAt:new Date(now).toISOString(),b0,centralHealth:200,
    evidence:{...current,inventorySha256:inventory.sha256,catalogSha256:after.inventory_catalog_sha256,
      deliverySha256:sha(delivery),healthLogSha256:healthProof.logSha256}});
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  main().catch(error=>{console.error(error.message);process.exitCode=1;});
}
