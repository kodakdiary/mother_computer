// ローカルのモックDB専用。架空の宿と商品コードを使う。AWS・競技用データではない。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { roster } from '../contest/team-roster.mjs';

const hash = b=>createHash('sha256').update(b).digest('hex');
export function inventoryFixture() {
  const bytes = readFileSync(new URL('../contest/schedule.json',import.meta.url));
  const schedule = JSON.parse(bytes);
  const inventory = [1,2,3,4,3,4].map((day,i)=>({
    day,hotel:'TP-MOCK',room:'STD',roomTypeName:'模擬客室',stayDate:'2027-02-0'+(i+1),originalTotal:5,free:100,price:12000,
    ...(i<4 ? {revenueKind:'normal'} : {revenueKind:'sale',campaignCode:'MOCK-CAMPAIGN'})
  }));
  return {schemaVersion:1,kind:'contest-inventory-release',contest:'contest2026',sourceMode:'production',
    sourceHashes:{schedule:hash(bytes),catalog:hash('catalog'),hotels:hash('hotels'),sale:hash('sale'),plan:hash('plan'),
      capacity:hash('capacity'),'contest-lib':hash('contest-lib')},
    teams:roster.executionTeams,nightlyPeaks:[1,1,1,1],salePerItem:100,stayFrom:'2026-12-20',stayTo:'2027-03-22',
    publicSaleStart:schedule.publicSaleStart,publicSaleEnd:schedule.publicSaleEnd,requiredRoomNights:600,releasedRoomNights:600,
    requiredBySlot:Object.fromEntries(inventory.map(c=>[c.day+':'+c.revenueKind,100])),
    campaigns:[{code:'MOCK-CAMPAIGN',hotel:'TP-MOCK',room:'STD',price:9500,
      from:{stayDate:'2026-12-19',quota:50},to:{stayDate:'2027-02-05',quota:100}}],inventory};
}
