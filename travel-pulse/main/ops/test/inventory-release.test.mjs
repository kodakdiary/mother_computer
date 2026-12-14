import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { inventorySettings, inventoryCommand } from '../reset/inventory-release.mjs';
import { inventoryFixture } from './inventory-fixture.mjs';

const hash = b => createHash('sha256').update(b).digest('hex');
const before = '2026-12-13T22:45:00+09:00';
const after = '2026-12-14T03:45:00+09:00';
const released = inventoryFixture();
const samples=Array.from({length:2000},(_,i)=>['sample-'+i]);

function stock() {
  return { rows:released.inventory.map(r=>({...r,total:5,booked:2})),quota:50,sold:0,date:'2026-12-19',
    seed:0,truncated:0,commits:0,history:[],official:false,
    bookings:samples.map(([code])=>({code,idempotency_key:null})) };
}

// コマンドを展開し、外部のDBドライバーとseedだけをメモリ上のものに差し替える。
async function run(db,mode,team,at,env={}) {
  const bytes=JSON.stringify(released);
  const command=inventoryCommand(bytes,hash(bytes),team,mode);
  const [config,code] = [...command.matchAll(/unzip\('([^']+)'\)/g)].map(m=>inflateRawSync(Buffer.from(m[1],'base64')).toString());
  const lines=[];
  let exited=false;
  const tables=['hotels','room_types','inventory','campaigns','reservations','payments','outbox','daily_sales','processed_events','reviews','inquiries'];
  class Client {
    cursor=null;
    async connect(){}
    async end(){}
    async query(sql,args) {
      db.history.push(sql);
      if(sql.includes("FROM pg_tables")) return {rows:tables.map(tablename=>({tablename}))};
      if(sql.startsWith('SELECT EXISTS')) return {rows:[{found:db.official}]};
      if(sql.startsWith('DECLARE locked_bookings ')){
        this.cursor=db.bookings.slice();
        return {rows:[]};
      }
      if(sql==='FETCH 2000 FROM locked_bookings'){
        const rows=this.cursor.splice(0,2000);
        return {rows,rowCount:rows.length};
      }
      if(sql==='CLOSE locked_bookings'){
        this.cursor=null;
        return {rows:[]};
      }
      if(sql.startsWith('TRUNCATE')) db.truncated++;
      if(sql.startsWith('COMMIT')) db.commits++;
      if(sql.startsWith('UPDATE inventory')) {
        for(const q of JSON.parse(args[0])){
          const row=db.rows.find(r=>r.hotel===q.h && r.room===q.r && r.stayDate===q.d);
          if(row && row.total===row.originalTotal && row.total<row.booked+q.n) row.total=row.booked+q.n;
        }
      }
      if(sql.startsWith('UPDATE campaigns') && !db.sold && db.date===args[1] && db.quota===args[2]){
        db.date=args[3];db.quota=args[4];
      }
      if(sql.startsWith('SELECT x.h')) return {rows:db.rows.map(r=>({
        h:r.hotel,r:r.room,d:r.stayDate,name:r.roomTypeName,price:r.price,free:r.total-r.booked
      }))};
      if(sql.startsWith('SELECT c.code')) return {rows:db.sold?[]:[{
        code:'MOCK-CAMPAIGN',h:'TP-MOCK',r:'STD',d:db.date,price:9500,quota:db.quota
      }]};
      if(sql.startsWith('select\n')) return {rows:[{hotels:1,inventory_rows:db.rows.length}]};
      if(!/^(BEGIN|COMMIT|LOCK|SET|SELECT pg_advisory|UPDATE |TRUNCATE )/.test(sql)) throw Error('unexpected SQL');
      return {rows:[]};
    }
  }
  const seed = {reviewSeed(){return {columns:['code'],rows:samples};},async seedWithClient(){
    db.seed++;
    for(const row of db.rows){row.booked=0;row.total=5;}
    db.date='2026-12-19'; db.quota=50;db.sold=0;
  }};
  const app=code.replaceAll(/await import\((['"])\/app\/src\/seed\.ts\1\)/g,'seed');
  const ctx = {stockData:JSON.parse(config),seed,URL,Date:class extends Date { static now(){return Date.parse(at);} },
    process:{env:{RESET_MODE:mode,DB_HOST:'tp-'+team+'-db.mock',DB_SSL_ROOT_CERT:'/app/ca.pem',...env},
      exit(){exited=true;}},console:{log(s){lines.push(s);}},
    require(name){if(name==='pg')return {Client};if(name==='crypto'||name==='node:crypto')return{createHash};throw Error(name);}};
  await runInNewContext(app,ctx);
  if(exited)throw Error(lines.at(-1));
  return JSON.parse(lines.at(-1).slice('RESET_RESULT '.length));
}

test('全6組で同じ価格・空室・販売枠。予行前は既存予約を維持、二重増量なし、B0初期化後にも再現',async()=>{
  const results=new Set();
  for(const team of released.teams){
    const db=stock();
    const pre=await run(db,'prepare',team,before);
    assert.equal(db.truncated,0);
    assert.equal(db.seed,0);
    assert.equal(db.rows[0].booked,2);
    assert.equal(db.rows[0].total,102);
    assert.equal(db.quota,100);
    assert.equal(db.date,'2027-02-05');
    const second=await run(db,'prepare',team,before);
    assert.equal(db.rows[0].total,102);
    assert.equal(second.inventory_catalog_sha256,pre.inventory_catalog_sha256);
    db.rows[0].booked=51;
    const post=await run(db,'reset',team,after);
    assert.equal(db.truncated,1);
    assert.equal(db.seed,1);
    assert.equal(db.rows[0].booked,0);
    assert.equal(db.rows[0].total,100);
    assert.equal(db.rows[0].price,12000);
    const read=await run(db,'check',team,after);
    assert.equal(read.inventory_verified,true);
    assert.equal(read.inventory_release_sha256,hash(JSON.stringify(released)));
    assert.equal(db.commits,3);
    for(const v of [pre,post,read])results.add(v.inventory_catalog_sha256);
  }
  assert.equal(results.size,1);
});

test('運営用の固定ファイル・6組・対象期間・審査データ・セール区分を確認',()=>{
  const bytes=JSON.stringify(released);
  assert.throws(()=>inventorySettings(bytes,'0'.repeat(64),'team6','check'));
  assert.throws(()=>inventorySettings(bytes,hash(bytes),'team6-ref','check'));
  for(const tamper of [
    r=>r.teams.pop(),r=>r.sourceMode='fixture',r=>r.contest='rehearsal-20261214',r=>r.sourceHashes.schedule='f'.repeat(64),
    r=>r.inventory[1].hotel='TP-SHINJUKU',r=>r.inventory[1].stayDate='2027-03-22',r=>r.inventory[1].price=0,
    r=>r.inventory[1].free=4,r=>r.inventory[1].free=99,r=>r.inventory[5].campaignCode='OTHER',
    r=>r.inventory[5].stayDate=r.inventory[4].stayDate,r=>r.campaigns[0].to.quota=70,r=>r.publicSaleEnd=r.publicSaleStart,
  ]){
    const r=structuredClone(released);tamper(r);const raw=JSON.stringify(r);
    assert.throws(()=>inventorySettings(raw,hash(raw),'team6','prepare'));
  }
});

test('開始後の準備、予行中と期限後の全リセット、正式予約、DB誤選択を拒否',async()=>{
  for(const [mode,at,options] of [
    ['prepare','2026-12-14T00:00:00+09:00'],['reset','2026-12-14T02:59:59+09:00'],
    ['reset','2026-12-14T08:30:00+09:00'],['reset','2026-12-15T03:00:00+09:00'],
    ['reset',after,{DB_HOST:'tp-team6-ref-db.mock'}],['reset',after,{DB_HOST:'tp-team2-db.mock'}],
    ['prepare',before,{RESET_MODE:'reset'}],
  ]){
    const db=stock();
    await assert.rejects(run(db,mode,'team6',at,options),/inventory/);
    assert.equal(db.truncated+db.commits,0);
  }
  const db=stock();db.official=true;
  await assert.rejects(run(db,'reset','team6',after),/official booking/);
  assert.equal(db.truncated+db.commits,0);
});

test('初期化前に見本欠落と2ページ目の旧予行予約を拒否する',async()=>{
  const missing=stock();
  missing.bookings.pop();
  await assert.rejects(run(missing,'reset','team1',after),/missing sample/);
  const previous=stock();
  previous.bookings.push({code:'previous',email:'k000001@demand.example.com',
    idempotency_key:'tp-'+hash('rehearsal-20261213-0600/team1/K000001').slice(0,40)});
  await assert.rejects(run(previous,'reset','team1',after),/foreign booking/);
  for(const db of [missing,previous])assert.equal(db.truncated+db.seed+db.commits,0);
});

test('値が違う・欠落・販売済みの入力はコミットせず、checkは更新しない',async()=>{
  for(const bad of [d=>d.rows.pop(),d=>d.rows[0].price++,d=>d.sold++,d=>d.rows[1].total=450]){
    const db=stock();bad(db);
    await assert.rejects(run(db,'prepare','team1',before),/mismatch/);
    assert.equal(db.commits,0);
  }
  const db=stock();
  await assert.rejects(run(db,'check','team4',after),/mismatch/);
  assert.ok(db.history.every(sql=>!/UPDATE|TRUNCATE|COMMIT|BEGIN/.test(sql)));
});

test('見本投入と競技在庫を同じトランザクションに含める。既存手動コマンドは7,500バイト以内',async()=>{
  const db=stock();await run(db,'reset','team3',after);
  assert.ok(db.history.findIndex(s=>s.startsWith('TRUNCATE')) < db.history.findIndex(s=>s.startsWith('UPDATE inventory')));
  assert.ok(db.history.findIndex(s=>s.startsWith('SELECT x.h')) < db.history.indexOf('COMMIT'));
  const manual=readFileSync(new URL('../reset/reset-db.cjs',import.meta.url),'utf8').split('\n').filter(s=>!s.trimStart().startsWith('//')).join('\n');
  assert.ok(Buffer.byteLength(manual)<=7500);
});
