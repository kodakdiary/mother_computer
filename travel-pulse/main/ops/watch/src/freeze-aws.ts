// 締め切り後のアプリのログインの凍結（src/freeze.ts）の本物の Cognito。運営専用。docs/watch.md「13.」
// 権限は見張りのタスクの役割に、自分のチームのユーザープールだけ・凍結の時刻から（infra/modules/app-env/watch-freeze.tf）
import {
  AdminDisableUserCommand, AdminGetUserCommand, AdminUserGlobalSignOutCommand,
  CognitoIdentityProviderClient, UserNotFoundException,
} from '@aws-sdk/client-cognito-identity-provider';
import type { Config } from './config.ts';
import * as aws from './aws.ts';
import { loadFreezeConfig, runFreeze, type FreezeDeps, type FreezeResult } from './freeze.ts';

const REGION = process.env.AWS_REGION || 'ap-northeast-1';

export function cognitoDeps(pool: string): Pick<FreezeDeps, 'getUser' | 'disable' | 'signOut'> {
  const c = new CognitoIdentityProviderClient({ region: REGION, maxAttempts: 3 });
  const p = { UserPoolId: pool };
  return {
    getUser: async (u) => {
      try {
        const r = await c.send(new AdminGetUserCommand({ ...p, Username: u }));
        return { exists: true, enabled: r.Enabled !== false };
      } catch (e) {
        if (e instanceof UserNotFoundException || (e as { name?: string }).name === 'UserNotFoundException') return { exists: false, enabled: false };
        throw e;
      }
    },
    disable: async (u) => { await c.send(new AdminDisableUserCommand({ ...p, Username: u })); },
    signOut: async (u) => { await c.send(new AdminUserGlobalSignOutCommand({ ...p, Username: u })); },
  };
}

// main.ts が見張りの毎回の最初に呼ぶ。失敗しても見張りは続ける（失敗は通知する）
export async function freezeLogins(cfg: Config, now: Date, log: (m: string) => void): Promise<FreezeResult | null> {
  try {
    const fc = loadFreezeConfig();
    if (!fc) return { phase: 'off' };
    return await runFreeze(fc, {
      ...cognitoDeps(fc.pool),
      getObject: (k) => aws.getObject(cfg, k),
      putObject: (k, b, t) => aws.putObject(cfg, k, b, t),
      notify: (s, t) => aws.notify(cfg, s, t),
      log,
      clock: () => new Date(),
    }, now);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log(`ログインの凍結が動けない: ${msg}`);
    await aws.notify(cfg, `TRAVEL-PULSE watch ${cfg.env} ログインの凍結`, `ログインの凍結が動けない: ${msg}\n説明: docs/watch.md「13.」`).catch(() => {});
    return null;
  }
}
