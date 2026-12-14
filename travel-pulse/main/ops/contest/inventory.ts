import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { addDays, hotels, JUDGE_HOTELS, liveCtx, readLogin, ROOT, STAY_FIRST, type Ctx } from '../judge/lib.ts';

import { roster } from './team-roster.mjs';

const teams = roster.executionTeams;
const region = 'ap-northeast-1';
const activeSlots = ['1-normal', '2-normal', '3-normal', '4-normal', '3-sale', '4-sale'];
type Team = typeof teams[number];
type Cell = {
  day: number;
  revenueKind: 'normal' | 'sale';
  hotel: string;
  room: string;
  stayDate: string;
  campaignCode?: string;
};
type InventoryRow = { date: string; total: number; booked: number; price: number };
type Campaign = {
  code: string; hotelCode: string; roomTypeCode: string; stayDate: string; price: number; quota: number; remaining: number;
};
type Sale = { startsAt: string; endsAt: string; items: Campaign[] };
const inventoryKey = ({ hotel, room, stayDate }: Pick<Cell, 'hotel' | 'room' | 'stayDate'>) => [hotel, room, stayDate].join('/');
const roomKey = ({ hotel, room }: Pick<Cell, 'hotel' | 'room'>) => [hotel, room].join('/');
const stringCode = (s: unknown) => typeof s === 'string' && /^[A-Z][A-Z0-9-]{0,39}$/.test(s);
const yen = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function validateAllocation(value: unknown): { contest: string; allocations: Cell[] } {
  const input = value as { contest?: unknown; allocations?: Cell[] };
  if (typeof input?.contest !== 'string' || !/^[a-z0-9][a-z0-9-]{0,49}$/.test(input.contest)
    // 初期在庫の一般75種を12月20日から審査用期間の前日まで92泊分照合する。
    || !Array.isArray(input.allocations) || input.allocations.length === 0 || input.allocations.length > 75 * 92) {
    throw new Error('大会 ID と在庫の利用枠が必要です');
  }
  const cells = new Set<string>();
  const slots = new Set<string>();
  for (const c of input.allocations) {
    const slot = `${c?.day}-${c?.revenueKind}`;
    if (!c || !Number.isInteger(c.day) || !activeSlots.includes(slot) || !stringCode(c.hotel) || !stringCode(c.room)
      || JUDGE_HOTELS.includes(c.hotel) || !/^\d{4}-\d{2}-\d{2}$/.test(c.stayDate)
      || !Number.isFinite(Date.parse(c.stayDate)) || addDays(c.stayDate, 0) !== c.stayDate
      || c.stayDate < '2026-12-19' || c.stayDate >= STAY_FIRST
      || (c.revenueKind === 'sale' ? !stringCode(c.campaignCode) : c.campaignCode !== undefined)) {
      throw new Error('在庫枠に対象外の競技日・施設・宿泊日・商品が含まれています');
    }
    const key = inventoryKey(c);
    if (cells.has(key)) throw new Error(`在庫枠が物理在庫を共有しています: ${key}`);
    cells.add(key);
    slots.add(slot);
  }
  if (slots.size !== activeSlots.length) throw new Error('６つすべての売上評価枠の在庫が必要です');
  return { contest: input.contest, allocations: [...input.allocations].sort((a, b) => inventoryKey(a).localeCompare(inventoryKey(b))) };
}

export async function observeTeam(team: Team, ctx: Ctx, allocations: Cell[], saleWindow: { start: string; end: string },
  proposedStays: Record<string, string> = {}) {
  // 予行前の増床案に限り、対象外の未販売商品を新しい割当日に対応付ける。実測は元の宿泊日のまま記録する。
  if (!proposedStays || typeof proposedStays !== 'object' || Array.isArray(proposedStays) ||
      !Object.entries(proposedStays).every(([code, to]) => stringCode(code) && typeof to === 'string' && to >= '2026-12-20' &&
        allocations.some(c => c.campaignCode === code && c.day === 3 && c.stayDate === to))) {
    throw new Error('宿泊日変更案と第3夜の在庫配分が一致しません');
  }
  const rooms = new Map<string, Cell[]>();
  for (const cell of allocations) {
    const key = roomKey(cell);
    const selected = rooms.get(key) ?? [];
    rooms.set(key, selected);
    selected.push(cell);
  }
  const hotelList = await hotels(ctx);
  const inventory = [];
  for (const [key, cells] of rooms) {
    const first = cells[0]!;
    const room = hotelList.find(h => h.code === first.hotel)?.roomTypes.find(r => r.code === first.room) as ({ id: number; name?: string } | undefined);
    if (!room || !Number.isSafeInteger(room.id) || room.id <= 0 || typeof room.name !== 'string' || !room.name) {
      throw new Error(`${team} の在庫に対応する部屋を確認できません: ${key}`);
    }
    const days = [...cells].sort((a, b) => a.stayDate.localeCompare(b.stayDate));
    for (let i = 0; i < days.length;) {
      const from = days[i]!.stayDate;
      const limit = addDays(from, 14);
      let last = i;
      while (last + 1 < days.length && days[last + 1]!.stayDate < limit) last++;
      const to = addDays(days[last]!.stayDate, 1);
      const query = new URLSearchParams({ roomTypeId: String(room.id), from, to });
      const response = await ctx.api('HQ')('GET', `/api/admin/inventory?${query}`);
      if (response.status !== 200 || !Array.isArray(response.body?.inventory)) {
        throw new Error(`${team} の在庫を取得できません: ${key} ${from} (${response.status})`);
      }
      const rows = new Map<string, InventoryRow>();
      for (const row of response.body.inventory as InventoryRow[]) {
        if (!row || typeof row.date !== 'string' || row.date < from || row.date >= to || rows.has(row.date)
          || !yen(row.total) || !yen(row.booked) || row.booked > row.total || !yen(row.price) || row.price === 0) {
          throw new Error(`${team} の在庫応答が不正です: ${key} ${from}`);
        }
        rows.set(row.date, row);
      }
      for (; i <= last; i++) {
        const { hotel, room: roomCode, stayDate } = days[i]!;
        const row = rows.get(stayDate);
        if (!row) throw new Error(`${team} の対象在庫が見つかりません: ${key}/${stayDate}`);
        inventory.push({ hotel, room: roomCode, stayDate, roomTypeName: room.name, total: row.total, booked: row.booked, priceYen: String(row.price) });
      }
    }
  }
  const response = await ctx.api(null)('GET', '/api/sale');
  const sale = response.body?.sale as Sale | undefined;
  if (response.status !== 200 || !Array.isArray(sale?.items)
    || Date.parse(sale.startsAt) !== Date.parse(saleWindow.start) || Date.parse(sale.endsAt) !== Date.parse(saleWindow.end)) {
    throw new Error(`${team} の公開セール期間が正本と一致しません`);
  }
  const content = new Map<string, Campaign>();
  for (const campaign of sale.items) {
    if (!stringCode(campaign?.code) || content.has(campaign.code)) throw new Error(`${team} の公開商品の識別子が不正です`);
    content.set(campaign.code, campaign);
  }
  const selectedCampaigns = new Set<string>();
  for (const cell of allocations) {
    if (!cell.campaignCode) continue;
    const found = content.get(cell.campaignCode);
    const proposed = Object.hasOwn(proposedStays, cell.campaignCode);
    if (!found || found.hotelCode !== cell.hotel || found.roomTypeCode !== cell.room
      || (proposed && (found.stayDate !== '2026-12-19' || found.remaining !== found.quota))
      || (cell.day === 3 ? (proposed ? proposedStays[cell.campaignCode] : found.stayDate) !== cell.stayDate :
        found.stayDate === cell.stayDate || (proposed && proposedStays[cell.campaignCode] === cell.stayDate))
      || !yen(found.price) || found.price === 0 || !yen(found.quota) || !yen(found.remaining) || found.remaining > found.quota) {
      throw new Error(`${team} の公開商品と売上評価枠が一致しません: ${cell.campaignCode}`);
    }
    selectedCampaigns.add(cell.campaignCode);
  }
  const campaigns = [...selectedCampaigns].sort().map(code => {
    const value = content.get(code)!;
    return { code, hotel: value.hotelCode, room: value.roomTypeCode, stayDate: value.stayDate, priceYen: String(value.price), quota: value.quota, remaining: value.remaining };
  });
  const receipt = { team, observedAt: new Date().toISOString(), inventory, campaigns };
  return { ...receipt, receiptSha256: sha(receipt) };
}

export function assertSameInventory(receipts: Awaited<ReturnType<typeof observeTeam>>[]) {
  const observed = new Set(receipts.map(r => r.team));
  if (receipts.length !== teams.length || teams.some(team => !observed.has(team))) {
    throw new Error('全実行チームの在庫と価格の実測が必要です');
  }
  const reference = receipts[0]!;
  const comparison = (r: typeof reference) => sha({ inventory: r.inventory, campaigns: r.campaigns });
  for (const receipt of receipts.slice(1)) {
    if (comparison(receipt) !== comparison(reference)) {
      throw new Error(`${reference.team} と ${receipt.team} の在庫・価格・公開商品の条件が一致しません`);
    }
  }
}

// ALB は tp-teamN。末尾に -web が付くのは画面用のターゲットグループ。
export function inventoryEndpoint(team: Team, account: string, base: string, describe: (name: string) => unknown) {
  const name = `tp-${team}`;
  const lbs = describe(name);
  if (!Array.isArray(lbs) || lbs.length !== 1) throw new Error(`${team} の ALB が一意ではありません`);
  const lb = lbs[0];
  const url = new URL(base);
  const arnPrefix = `arn:aws:elasticloadbalancing:${region}:${account}:loadbalancer/app/${name}/`;
  if (lb?.State?.Code !== 'active' || lb.Type !== 'application' || lb.LoadBalancerName !== name ||
      !String(lb.LoadBalancerArn).startsWith(arnPrefix) || !['http:', 'https:'].includes(url.protocol) ||
      url.hostname !== lb.DNSName || url.username || url.password || url.port || url.origin !== base) {
    throw new Error(`${team} の管理 API が照合した ALB と一致しません`);
  }
  return { base, region };
}

function verifiedContext(team: Team): Promise<Ctx> {
  const mappings = readFileSync(path.join(ROOT, 'ops/envs.conf'), 'utf8').split(/\r?\n/)
    .map(line => line.trim().split(/\s+/));
  const rows = mappings.filter(row => row[0] === team);
  const [, account, configuredRegion, profile] = rows[0] ?? [];
  const confirmed = readFileSync(path.join(ROOT, 'ops/acct-confirmed.conf'), 'utf8').split(/\r?\n/)
    .map(line => line.trim().split(/\s+/)).filter(row => row[0] === team);
  if (rows.length !== 1 || confirmed.length !== 1 || confirmed[0]?.[1] !== account ||
      !account || !/^\d{12}$/.test(account) || configuredRegion !== region || profile !== ('tp-' + team)) {
    throw new Error(`${team} の AWS アカウント対応表が不正です`);
  }
  const get = (args: string[]) => {
    try {
      return JSON.parse(execFileSync('aws', [...args, '--profile', profile, '--region', region, '--output', 'json', '--no-cli-pager'], {
        encoding: 'utf8', timeout: 120_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, AWS_PAGER: '', AWS_CLI_AUTO_PROMPT: 'off', AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true' },
      }));
    } catch {
      throw new Error(`${team} の AWS アカウントまたは ALB を照合できません（${profile}）`);
    }
  };
  if (get(['sts', 'get-caller-identity']).Account !== account) throw new Error(`${team} の AWS アカウントが一致しません`);
  const verifiedEndpoint = inventoryEndpoint(team, account, readLogin(team).base,
    name => get(['elbv2', 'describe-load-balancers', '--names', name]).LoadBalancers);
  return liveCtx(team, { verifiedEndpoint });
}

async function main() {
  const [input, output, ...extra] = process.argv.slice(2);
  if (!input || !output || (extra.length && (extra.length !== 2 || extra[0] !== '--propose-sale-stays'))) {
    throw new Error('使用方法: node ops/contest/inventory.ts <在庫配分JSON> <新規出力JSON> [--propose-sale-stays <宿泊日変更案JSON>]');
  }
  const proposedStays = extra.length ? JSON.parse(readFileSync(extra[1]!, 'utf8')) : {};
  const { contest, allocations } = validateAllocation(JSON.parse(readFileSync(input, 'utf8')));
  const sale = JSON.parse(readFileSync(path.join(ROOT, 'ops/score/score-all.json'), 'utf8')).sale as { start: string; end: string };
  const receipts = [];
  for (const team of teams) receipts.push(await observeTeam(team, await verifiedContext(team), allocations, sale, proposedStays));
  assertSameInventory(receipts);
  writeFileSync(output, JSON.stringify({ schemaVersion: 1, contest, validationMode: 'production', allocations, teams: receipts }, null, 2) + '\n',
    { flag: 'wx', mode: 0o600 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : '在庫の照合に失敗しました'); process.exitCode = 1; });
}
