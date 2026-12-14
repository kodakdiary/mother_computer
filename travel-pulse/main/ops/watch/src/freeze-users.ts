// ログインの凍結の一覧を出す（ops/app-logins.sh が読む。一覧は src/freeze.ts の1か所だけ）。運営専用
//   node ops/watch/src/freeze-users.ts <team1〜6>   … 1行に1人
import { participantUsers } from './freeze.ts';

const [env, ...rest] = process.argv.slice(2);
if (!env || !/^team[1-6]$/.test(env) || rest.length > 0) {
  console.error('使い方: node ops/watch/src/freeze-users.ts <team1〜6>');
  process.exit(2);
}
for (const u of participantUsers(env)) console.log(u);
