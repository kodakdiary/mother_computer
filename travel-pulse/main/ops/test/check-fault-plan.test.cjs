'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');

function inspect(changes, faults = {}, options = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'tp-plan-'));
  const file = path.join(dir, 'plan.json');
  try {
    writeFileSync(file, JSON.stringify({ resource_changes: changes, ...options }));
    const run = spawnSync(process.execPath, [
      path.resolve(__dirname, '../lib/check-fault-plan.cjs'), file,
      'abc1234', 'a9a4445', '123456789012', JSON.stringify(faults),
    ], { encoding: 'utf8', timeout: 30000 });
    assert.equal(run.error, undefined);
    assert.ok([0, 2].includes(run.status), run.stderr);
    return run.status;
  } finally {
    unlinkSync(file);
    rmdirSync(dir);
  }
}

function update(type, name, before, after, index) {
  const suffix = index === undefined ? '' : '[' + JSON.stringify(index) + ']';
  return {
    address: 'module.env.' + type + '.' + name + suffix,
    module_address: 'module.env', mode: 'managed', type, name, index,
    change: { actions: ['update'], before, after },
  };
}

test('変更の行が壊れていたり計画が未完了だったりしたら通さない', () => {
  assert.equal(inspect([]), 0);
  assert.equal(inspect([null]), 2);
  assert.equal(inspect([], {}, { complete: false }), 2);
  assert.equal(inspect([], {}, { errored: true }), 2);
});

test('仕掛けで保存期間を変えてよいのはアプリの3ロググループだけ', () => {
  const log = name => update('aws_cloudwatch_log_group', 'this',
    { retention_in_days: 14 }, { retention_in_days: 1 }, name);
  assert.equal(inspect(['api', 'web', 'worker'].map(log), { no_watch: true }), 0);
  assert.equal(inspect([log('watch')], { no_watch: true }), 2);
});

test('同じサービスのタスク定義の置き換えを伴わない版変更を拒否する', () => {
  const arn = 'arn:aws:ecs:ap-northeast-1:123456789012:task-definition/tp-team1-api:7';
  const task = update('aws_ecs_task_definition', 'api', { arn }, { arn });
  task.change.actions = ['no-op'];
  const service = update('aws_ecs_service', 'api', { task_definition: arn }, { task_definition: arn + '8' });
  assert.equal(inspect([task, service], { cpu_steal: 30 }), 2);
});

test('タスク定義の新しい ARN が未確定でも、同じサービスの置き換えは順不同で確認する', () => {
  const arn = 'arn:aws:ecs:ap-northeast-1:123456789012:task-definition/tp-team1-api:7';
  const registry = '123456789012.dkr.ecr.ap-northeast-1.amazonaws.com/travel-pulse/api:';
  const app = { name: 'api', image: registry + 'abc1234' };
  const agent = { name: 'agent', image: registry + 'a9a4445' };
  const task = update('aws_ecs_task_definition', 'api',
    { arn, container_definitions: JSON.stringify([app]) },
    { container_definitions: JSON.stringify([app, agent]) });
  task.change.actions = ['create', 'delete'];
  task.change.after_unknown = { arn: true };
  const service = update('aws_ecs_service', 'api', { task_definition: arn }, {});
  service.change.after_unknown = { task_definition: true };
  assert.equal(inspect([service, task], { cpu_steal: 30 }), 0);
  service.change.after_unknown = {};
  service.change.after.task_definition = arn + '8';
  assert.equal(inspect([service, task], { cpu_steal: 30 }), 2);
});

test('DBの同時接続数は指定値と再起動待ちの変更だけを通す', () => {
  const group = (value, method) => update('aws_db_parameter_group', 'this', { parameter: [] },
    { parameter: [{ name: 'max_connections', value, apply_method: method }] });
  const faults = { db_maxconn: 30 };
  assert.equal(inspect([group('30', 'pending-reboot')], faults), 0);
  assert.equal(inspect([group('10', 'pending-reboot')], faults), 2);
  assert.equal(inspect([group('30', 'immediate')], faults), 2);
});
