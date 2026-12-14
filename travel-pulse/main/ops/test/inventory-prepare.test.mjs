// 予行在庫のコマンド全体を一時フォルダーで試す。通常の AWS 設定・実行ファイルは一切使わない。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { inventoryFixture } from './inventory-fixture.mjs';
import { inventorySettings } from '../reset/inventory-release.mjs';

test('予行前タスクの模擬試験。ARN相違・応答不明で停止、同じリクエストを再送しない', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'tp-inventory-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const path of ['inventory-prepare.sh', 'lib/envmap.sh', 'lib/envlock.sh', 'lib/onetask.sh',
    'reset/inventory-release.mjs', 'reset/inventory-catalog.cjs', 'reset/reset-db.cjs',
    'contest/schedule.json', 'contest/team-roster.mjs']) {
    const dst = join(cwd, 'ops', path);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(new URL('../'+path, import.meta.url),dst);
  }
  const account = '123456789012';
  const definition = 'arn:aws:ecs:ap-northeast-1:'+account+':task-definition/tp-team6-api:19';
  const task = '0123456789abcdef0123456789abcdef';
  const entries = ['ops','master','team1','team2','team3','team4','team5','team6'];
  writeFileSync(join(cwd,'ops/envs.conf'), entries.map(e=>[e,account,'ap-northeast-1','tp-'+e].join(' ')).join('\n')+'\n');
  writeFileSync(join(cwd,'clock.cjs'), "Date.now=()=>Date.parse('2026-12-13T23:30:00+09:00');\n");
  writeFileSync(join(cwd,'aws-stub'), `#!/usr/bin/env bash
set -eu
case "$1 $2" in
'sts get-caller-identity') echo "$ACCOUNT" ;;
'ecs describe-services') if [[ "$*" = *taskDefinition* ]]; then echo "$LIVE_TASK"; else echo '{}'; fi ;;
'ecs describe-task-definition') echo '[{"name":"api","environment":[{"name":"DB_HOST","value":"127.0.0.1"}]},{"name":"proxy","environment":[{"name":"PG_HOST","value":"tp-team6-db.example.invalid"},{"name":"PG_PORT","value":"5432"},{"name":"PG_CA","value":"/app/ca.pem"}]},{"name":"agent"}]' ;;
'ecs run-task')
  echo submit >> tasks
  while [[ "$1" != --overrides ]]; do shift; done
  printf '%s' "$2" > payload
  if [[ "$ERROR" = yes ]]; then exit 1; fi
  echo "arn:aws:ecs:ap-northeast-1:$ACCOUNT:task/tp-team6/$TASK" ;;
'ecs wait') exit 0 ;;
'ecs describe-tasks') echo '[{"name":"api","exitCode":0}]' ;;
'logs get-log-events') echo "RESET_RESULT $RESULT" ;;
*) exit 93 ;;
esac
`, { mode: 0o700 });
  const bytes=JSON.stringify(inventoryFixture());
  const sha=createHash('sha256').update(bytes).digest('hex');
  const data=inventorySettings(bytes,sha,'team6','prepare');
  writeFileSync(join(cwd,'inventory.json'), bytes);
  const bash = process.platform==='win32' ? join(process.env.ProgramFiles,'Git','bin','bash.exe') : 'bash';
  const run=(td, error = 'no')=>spawnSync(bash, ['ops/inventory-prepare.sh','team6','inventory.json',sha,td,'--yes=team6'],
    {cwd,encoding:'utf8',windowsHide:true,timeout:90000, env:{...process.env, AWS_CLI:'./aws-stub', LIVE_TASK:definition, ACCOUNT:account,
      TASK:task, TP_ENVS_CONF:'./ops/envs.conf', NODE_OPTIONS:'--require=./clock.cjs', ERROR:error,
      RESULT:JSON.stringify({inventory_verified:true,inventory_release_sha256:sha,inventory_catalog_sha256:data.fingerprint})}});
  const get=path=>readFileSync(join(cwd,path),'utf8').trim();
  assert.notEqual(run(definition+'1').status,0);
  const success=run(definition);
  assert.equal(success.status,0,success.error?.message??success.stderr+success.stdout);
  assert.ok(get('ops/.out/team6/inventory-'+task+'.ok').endsWith(sha+' '+data.fingerprint));
  assert.equal(get('tasks'),'submit');
  const payload=get('payload');
  assert.ok(Buffer.byteLength(payload)<=8192);
  const {containerOverrides}=JSON.parse(payload);
  assert.deepEqual(containerOverrides[0].environment[0],{ name:'RESET_MODE',value:'prepare'});
  assert.notEqual(run(definition,'yes').status,0);
  assert.notEqual(run(definition).status,0);
  assert.equal(get('tasks'),'submit\nsubmit');
});
