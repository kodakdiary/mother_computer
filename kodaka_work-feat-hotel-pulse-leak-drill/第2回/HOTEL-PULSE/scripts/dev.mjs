import { spawnSync } from 'node:child_process';

function run(args) {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run(['scripts/build.mjs']);
const wrangler = 'node_modules/wrangler/bin/wrangler.js';
run([wrangler, 'd1', 'migrations', 'apply', 'DB', '--local']);
const args = process.argv.slice(2).map(argument => argument === '--host' ? '--ip' : argument)
  .filter(argument => argument !== '--strictPort');
if (!args.includes('--ip')) args.push('--ip', '127.0.0.1');
run([wrangler, 'dev', '--local', '--inspector-port', '0',
  '--var', 'DEMO_MODE:enabled', '--var', 'LOCAL_GUEST_BOOKINGS:enabled', ...args]);
