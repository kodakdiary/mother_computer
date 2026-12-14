'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { checkServiceNetworkDeny, deployStart } = require('../lib/check-participant-cd-plan.cjs');

test('CI/CD 開始だけを先行させ、未指定の場合は参加者の開始時刻を使う', () => {
  const start = '2026-12-14T00:00:00Z';
  const end = '2026-12-17T15:00:00Z';
  const approved = '2026-12-13T20:02:36+09:00';
  assert.equal(deployStart({ deployStart: approved }, start, end), approved);
  assert.equal(deployStart({}, start, end), start);
  for (const value of [null, 'invalid', '2026-12-14T00:00:01Z', end]) {
    assert.throws(() => deployStart({ deployStart: value }, start, end), /CI\/CD開始時刻/);
  }
});

const account = '123456789012';
function rule(team = 'team1') {
  return {
    Sid: 'DenyServiceNetworkConfiguration',
    Effect: 'Deny',
    Action: ['ecs:UpdateService'],
    Resource: ['web', 'worker', 'api'].map(name =>
      `arn:aws:ecs:ap-northeast-1:${account}:service/tp-${team}/${name}`),
    Condition: { Null: { 'ecs:subnet': 'false' } },
  };
}

test('6チームとも自チームの3サービスを順不同で照合する', () => {
  for (const team of ['team1', 'team2', 'team3', 'team4', 'team5', 'team6']) {
    checkServiceNetworkDeny([rule(team)], account, team);
  }
});

test('ネットワーク指定の拒否が欠落、重複、または範囲外なら計画を通さない', () => {
  const invalid = [
    [], [rule(), rule()], [rule('team2')],
    [{ ...rule(), Resource: rule().Resource.slice(1) }],
    [{ ...rule(), Resource: ['*'] }],
    [{ ...rule(), Effect: 'Allow' }],
    [{ ...rule(), Action: 'ecs:DescribeServices' }],
    [{ ...rule(), Condition: { Null: { 'ecs:subnet': 'true' } } }],
    [{ ...rule(), Condition: { Null: { 'ecs:subnet': 'false', 'ecs:vpc': 'false' } } }],
    [{ ...rule(), Condition: { ...rule().Condition, StringEquals: { 'aws:RequestedRegion': 'ap-northeast-1' } } }],
  ];
  for (const statements of invalid) {
    assert.throws(() => checkServiceNetworkDeny(statements, account, 'team1'), /DenyServiceNetworkConfiguration/);
  }
});
