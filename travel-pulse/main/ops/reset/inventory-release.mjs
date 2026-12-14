// 予行前の準備と、承認済みの予行後リセットが同じ在庫ファイルを使用する。
// このCLIはECSに渡すコマンドを組み立てるだけで、DB・AWSには接続しない。
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { roster } from '../contest/team-roster.mjs';
import inventoryCatalog from './inventory-catalog.cjs';

const scheduleFile = readFileSync(new URL('../contest/schedule.json',import.meta.url));
const schedule = JSON.parse(scheduleFile);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const check = (ok,message) => { if (!ok) throw Error("競技在庫 " + message); };
const code = value => typeof value === 'string' && /^[A-Z][A-Z0-9-]{0,39}$/.test(value);
const qty = n => Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647;
const day = v => typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v) &&
  Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0,10) === v;
const sha = v => /^[a-f0-9]{64}$/.test(v ?? '');
const protectedHotels = ['TP-SHINJUKU','TP-NAMBA','TP-NAHA'];

export function inventorySettings(bytes, digest, team, mode) {
  check(sha(digest) && digest === hash(bytes), '承認された版と異なります');
  const release = JSON.parse(bytes);
  check(release.schemaVersion === 1 && release.kind === 'contest-inventory-release' &&
    release.sourceMode === 'production' && release.contest === 'contest2026' &&
    release.sourceHashes?.schedule === hash(scheduleFile) &&
    ['catalog','hotels','sale','plan','capacity','contest-lib'].every(k => sha(release.sourceHashes[k])),
    '正式入力と日程を確認できません');
  check(JSON.stringify(release.teams) === JSON.stringify(roster.executionTeams) &&
    roster.executionTeams.includes(team) && ['prepare','check','reset'].includes(mode),'対象の指定が不正です');
  const rehearsal = schedule.rehearsal, maintenance = schedule.nightlyMaintenance;
  check(rehearsal.enabled && rehearsal.date === '2026-12-14' && maintenance.fullResetDate === rehearsal.date &&
    rehearsal.window.from === '00:00' && rehearsal.window.to === '03:00' && maintenance.enabled &&
    maintenance.rehearsalResetDeadline === '2026-12-14T08:30:00+09:00' &&
    release.publicSaleStart === schedule.publicSaleStart && release.publicSaleEnd === schedule.publicSaleEnd &&
    day(release.stayFrom) && release.stayFrom >= '2026-12-20' && day(release.stayTo) && release.stayTo <= '2027-03-22',
    '初期化と販売期間または宿泊日が一致しません');
  const { inventory } = release;
  check(Array.isArray(inventory) && inventory.length > 0 && inventory.length <= 6900 &&
    qty(release.salePerItem) && release.nightlyPeaks?.length === 4 && release.nightlyPeaks.every(qty), '件数が不正です');
  const rooms = [], seen = new Map(), dates = new Map(), slots = new Map();
  const expected = [], sale = [], campaigns = [], saleSlots = new Set();
  const targets = new Map();
  for (const item of release.campaigns) {
    const { code:id, hotel, room, price, from, to } = item;
    check(code(id) && !targets.has(id) && code(hotel) && !protectedHotels.includes(hotel) && code(room) && qty(price) &&
      day(from.stayDate) && day(to.stayDate) && qty(from.quota) && qty(to.quota) && to.quota >= Math.max(from.quota,release.salePerItem) &&
      (from.stayDate === to.stayDate || from.stayDate < release.stayFrom), '商品が不正です');
    targets.set(id,item);
    campaigns.push([id,hotel,room,price,from.stayDate,from.quota,to.stayDate,to.quota]);
    sale.push([id,hotel,room,price,to.stayDate,to.quota]);
  }
  let released = 0;
  for (const row of inventory) {
    const {hotel,room,stayDate,roomTypeName,free,price,campaignCode} = row;
    check(code(hotel) && !protectedHotels.includes(hotel) && code(room) && day(stayDate) &&
      stayDate >= release.stayFrom && stayDate < release.stayTo && typeof roomTypeName === 'string' && roomTypeName &&
      qty(free) && qty(row.originalTotal) && free >= row.originalTotal && qty(price) &&
      [1,2,3,4].includes(row.day),'対象外の施設・日付または在庫があります');
    const slot = row.day + ':' + row.revenueKind;
    if (row.revenueKind === 'sale') {
      const item = targets.get(campaignCode);
      check(item && item.hotel === hotel && item.room === room &&
        (row.day === 3 ? item.to.stayDate === stayDate : row.day === 4 && item.to.stayDate !== stayDate) &&
        free >= release.salePerItem,'セール在庫が不正です');
      saleSlots.add(row.day + '/' + campaignCode);
    } else check(row.revenueKind === 'normal' && campaignCode === undefined,'在庫区分が不正です');
    slots.set(slot,(slots.get(slot) ?? 0) + free);
    const key = hotel + '/' + room;
    if (!seen.has(key)) seen.set(key,rooms.push([hotel,room])-1);
    const idx = seen.get(key);
    if (!dates.has(stayDate)) dates.set(stayDate,[]);
    const vec = dates.get(stayDate);
    check(!vec[idx],'同じ在庫が複数の需要区分にあります');
    vec[idx] = free;
    released += free;
    expected.push([hotel,room,stayDate,roomTypeName,price,free]);
  }
  check(slots.size === 6 && campaigns.length > 0 && saleSlots.size === campaigns.length * 2 &&
    [...slots].every(([k,n])=>qty(release.requiredBySlot?.[k]) && n >= release.requiredBySlot[k]) &&
    released === release.releasedRoomNights && released >= release.requiredRoomNights &&
    [...slots.keys()].reduce((sum,k)=>sum + release.requiredBySlot[k],0) === release.requiredRoomNights,
    '必要な室泊数と販売枠を満たしません');
  return {rooms,dates:[...dates],campaigns,fingerprint:hash(JSON.stringify([expected.sort(),sale.sort()])),
    digest,team,mode,start:Date.parse(rehearsal.date+'T00:00:00+09:00'),reset:Date.parse(rehearsal.date+'T03:00:00+09:00'),
    deadline:Date.parse(maintenance.rehearsalResetDeadline),saleStart:schedule.publicSaleStart,saleEnd:schedule.publicSaleEnd};
}

export function inventoryCommand(bytes,digest,team,mode) {
  const data = inventorySettings(bytes,digest,team,mode);
  const source = readFileSync(new URL('./reset-db.cjs',import.meta.url),'utf8');
  // 圧縮対象のコードはリポジトリの既存スクリプトだけ。固定入力は別のJSONとして復元する。
  const script = 'const approvedStock = (c,s) => ('+inventoryCatalog.toString()+')(c,stockData,s);\n'+source;
  const pack = value => deflateRawSync(Buffer.from(value),{level:9}).toString('base64');
  const compressed = pack(script.split('\n').filter(s=>!s.trimStart().startsWith('//')).join('\n'));
  const payload = pack(JSON.stringify(data));
  const command = "const unzip=b=>require('node:zlib').inflateRawSync(Buffer.from(b,'base64')).toString();"+
    "const stockData=JSON.parse(unzip('"+payload+"'));eval(unzip('"+compressed+"'));";
  check(Buffer.byteLength(command) <= 7450,'ECS上書きに収まりません。実行前に停止します');
  return command;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [file,digest,team,mode,...extra] = process.argv.slice(2);
    check(file && !extra.length,'使い方 inventory-release.mjs <file> <sha256> <team> <prepare|reset|check>');
    process.stdout.write(inventoryCommand(readFileSync(file),digest,team,mode));
  } catch(e) { console.error(e.message); process.exitCode=1; }
}
