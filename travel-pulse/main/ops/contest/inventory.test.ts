import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Ctx } from '../judge/lib.ts';
import { roster } from './team-roster.mjs';
import { assertSameInventory, inventoryEndpoint, observeTeam, validateAllocation } from './inventory.ts';

const window = { start: '2026-12-16T21:00:00+09:00', end: '2026-12-18T00:00:00+09:00' };
const allocation = {
  contest: 'test-contest',
  allocations: [
    { day: 1, revenueKind: 'normal', hotel: 'TP-SAMPLE', room: 'STD', stayDate: '2027-01-10' },
    { day: 2, revenueKind: 'normal', hotel: 'TP-SAMPLE', room: 'STD', stayDate: '2027-01-11' },
    { day: 3, revenueKind: 'normal', hotel: 'TP-SAMPLE', room: 'STD', stayDate: '2027-01-12' },
    { day: 4, revenueKind: 'normal', hotel: 'TP-SAMPLE', room: 'STD', stayDate: '2027-01-13' },
    { day: 3, revenueKind: 'sale', hotel: 'TP-SAMPLE', room: 'STD', stayDate: '2027-01-14', campaignCode: 'SALE-01' },
    { day: 4, revenueKind: 'sale', hotel: 'TP-SAMPLE', room: 'STD', stayDate: '2027-01-15', campaignCode: 'SALE-01' },
  ],
};

function fixture(price = 12_000, saleEnd = window.end, stayDate = '2027-01-14', remaining = 30) {
  const seen: string[] = [];
  const ctx = {
    api: (role) => async (method, request) => {
      seen.push(method);
      const url = new URL(request, 'http://localhost');
      const { pathname, searchParams } = url;
      if (pathname === '/api/hotels' && role === null) {
        return { status: 200, body: { hotels: [{ code: 'TP-SAMPLE', roomTypes: [{ id: 7, code: 'STD', name: 'スタンダード' }] }] } };
      }
      if (pathname === '/api/admin/inventory' && role === 'HQ') {
        assert.equal(searchParams.get('roomTypeId'), '7');
        assert.equal(searchParams.get('from'), '2027-01-10');
        assert.equal(searchParams.get('to'), '2027-01-16');
        const inventory = allocation.allocations.map(({ stayDate }) => ({ date: stayDate, total: 40, booked: 1, price }));
        return { status: 200, body: { inventory } };
      }
      if (pathname === '/api/sale' && role === null) {
        const items = [{ code: 'SALE-01', hotelCode: 'TP-SAMPLE', roomTypeCode: 'STD', stayDate, price: 10_000, quota: 30, remaining }];
        return { status: 200, body: { sale: { startsAt: window.start, endsAt: saleEnd, items } } };
      }
      throw new Error(`想定外の API: ${role} ${method} ${request}`);
    },
    own: { has: () => false, add: () => {} },
    waitMs: 5,
    log() {},
  } satisfies Ctx;
  return { ctx, seen };
}

test('全競技チームで ALB の名前と同じ ARN・DNS を照合する', () => {
  const account = '123456789012';
  const region = 'ap-northeast-1';
  for (const team of roster.executionTeams) {
    const name = 'tp-' + team;
    const lb = { LoadBalancerName: name, Type: 'application', State: { Code: 'active' }, DNSName: name + '.example.invalid',
      LoadBalancerArn: `arn:aws:elasticloadbalancing:${region}:${account}:loadbalancer/app/${name}/0123456789abcdef` };
    const base = 'http://' + lb.DNSName;
    assert.deepEqual(inventoryEndpoint(team, account, base, requested => {
      assert.equal(requested, name);
      return [lb];
    }), { base, region });
    for (const change of [{ LoadBalancerName: name + '-web' }, { Type: 'network' }, { State: { Code: 'provisioning' } },
      { LoadBalancerArn: lb.LoadBalancerArn.replace(name, name + '-web') },
      { LoadBalancerArn: lb.LoadBalancerArn.replace(account, '210987654321') }, { DNSName: 'other.example.invalid' }]) {
      assert.throws(() => inventoryEndpoint(team, account, base, () => [{ ...lb, ...change }]), /一致しません/);
    }
    for (const bad of [base + '/path', base + ':8080', 'ftp://' + lb.DNSName, 'http://user@' + lb.DNSName]) {
      assert.throws(() => inventoryEndpoint(team, account, bad, () => [lb]), /一致しません/);
    }
    for (const invalid of [[], [lb, lb]]) {
      assert.throws(() => inventoryEndpoint(team, account, base, () => invalid), /一意ではありません/);
    }
  }
});

test('審査施設を除く75室種と92泊の全在庫を照合できる', () => {
  const allocations = Array.from({ length: 75 * 92 }, (_, i) => ({
    ...allocation.allocations[i % 6]!, room: 'ROOM' + Math.floor(i / 92),
    stayDate: new Date(Date.parse('2026-12-20') + (i % 92) * 86_400_000).toISOString().slice(0, 10),
  }));
  assert.equal(validateAllocation({ ...allocation, allocations }).allocations.length, 6900);
  assert.throws(() => validateAllocation({ ...allocation, allocations: [...allocations, allocations[0]] }), /利用枠/);
});

test('増床案の作成時のみ未販売の12月19日を明示して観測し、実際の宿泊日を残す', async () => {
  const { allocations } = validateAllocation(allocation);
  const input = { 'SALE-01': '2027-01-14' };
  const old = fixture(12_000, window.end, '2026-12-19');
  await assert.rejects(() => observeTeam('team1', old.ctx, allocations, window), /公開商品/);
  const observed = await observeTeam('team1', old.ctx, allocations, window, input);
  assert.equal(observed.campaigns[0]!.stayDate, '2026-12-19');
  await assert.rejects(() => observeTeam('team1', old.ctx, allocations, window, { 'SALE-01': '2027-01-15' }), /第3夜/);
  const sold = fixture(12_000, window.end, '2026-12-19', 29);
  await assert.rejects(() => observeTeam('team1', sold.ctx, allocations, window, input), /公開商品/);
  await assert.rejects(() => observeTeam('team1', fixture().ctx, allocations, window, input), /公開商品/);
});

test('異なる日・種別に同じ物理在庫を割り当てない', () => {
  const cells = structuredClone(allocation);
  cells.allocations[5]!.stayDate = cells.allocations[4]!.stayDate;
  assert.throws(() => validateAllocation(cells), /物理在庫/);
  const judge = structuredClone(allocation);
  judge.allocations[0]!.hotel = 'TP-NAHA';
  assert.throws(() => validateAllocation(judge), /対象外/);
});

test('読み取りで全枠を照合し、第４夜は公開商品と別の在庫として通常料金を確認する', async () => {
  const { ctx, seen } = fixture();
  const receipts = await observeTeam('team1', ctx, validateAllocation(allocation).allocations, window);
  assert.deepEqual(seen, ['GET', 'GET', 'GET']);
  assert.equal(receipts.inventory[5]!.stayDate, '2027-01-15');
  assert.equal(receipts.inventory[5]!.priceYen, '12000');
  assert.equal(receipts.campaigns[0]!.priceYen, '10000');
  assert.match(receipts.receiptSha256, /^[0-9a-f]{64}$/);
});

test('他チームとの料金差と公開終了の変更を拒否する', async () => {
  const { allocations } = validateAllocation(allocation);
  const receipts: Awaited<ReturnType<typeof observeTeam>>[] = [];
  for (const team of roster.executionTeams) {
    receipts.push(await observeTeam(team, fixture(team === 'team6' ? 12_001 : 12_000).ctx, allocations, window));
  }
  assert.throws(() => assertSameInventory(receipts.slice(0, -1)), /全実行/);
  assert.throws(() => assertSameInventory([...receipts.slice(0, -1), receipts[0]!]), /全実行/);
  assert.throws(() => assertSameInventory(receipts), /一致しません/);
  receipts[receipts.length - 1] = await observeTeam('team6', fixture().ctx, allocations, window);
  assert.doesNotThrow(() => assertSameInventory(receipts));
  await assert.rejects(() => observeTeam('team1', fixture(12_000, '2026-12-18T03:00:00+09:00').ctx, allocations, window), /公開セール期間/);
});
