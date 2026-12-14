// 締め切り後のアプリのログインの凍結（台帳 L-88。12/10 藤原さん「0:00 に人の作業なしで自動で閉じる」）。運営専用。docs/watch.md「13.」
// 見張りの毎回（5分ごと）の最初に動く。AWS は deps として渡す（test/freeze.test.ts は偽物を渡す）。
//   from より前      : 何もしない（Cognito を1回も呼ばない）。役割の権限も from より前は拒否（infra/modules/app-env/watch-freeze.tf）
//   from〜until の間 : 参加者のログイン（下の一覧だけ）を毎回確かめ、有効なら止めて（AdminDisableUser）全部の端末からサインアウト（AdminUserGlobalSignOut）。
//                      止まっていてもサインアウトが済んだ記録が無い人は、サインアウトだけをやり直す（無効化とサインアウトを人ごとに別々に記録）。
//                      止めたのを誰かが戻しても、次の回にまた止める。最初の回に1回だけ通知（止め直した・失敗したときも通知）
//   until から        : 何もしない（止めたまま）。採点の後に人が ops/app-logins.sh enable で戻す。
//                      4:00 の採点（ops/judge）は参加者と別の審査用ユーザー（judge-*。ops/judge-logins.sh が作る）を使うので、戻さなくてよい
// 時刻は Terraform が渡す（from＝ops/policy/participant-permset.json の DenyAllAfterContestEnd、until＝ops/contest/schedule.json の最後の夜の終わり）。

/** 掲載施設向けのログイン（ID＝事業者コードの小文字。12/10 藤原さん。docs/edge-auth.md）。参加者に配った10社全部（12/10 運営の指示で pockestay も止める） */
export const PARTICIPANT_OPERATOR_USERS = ['veltoria', 'miora', 'pockestay', 'aokaji', 'harunagi', 'hodoke', 'kuzunoya', 'lindecross', 'shizuse', 'sotone'] as const;

/** 審査用ユーザーの名前の頭（ops/judge-logins.sh が作る judge-hq など）。一覧に決して入らないことを participantUsers で確かめる */
export const JUDGE_USER_PREFIX = 'judge-';

/** 本部（管理画面）のログイン。team1〜5 は team0NID（12/9 藤原さん。docs/edge-auth.md）。team6 は藤原さんが決めた別の名前（リポジトリに無い）なので止めない */
export function hqUser(env: string): string | null {
  const m = /^team([1-5])$/.exec(env);
  return m ? `team0${m[1]}ID` : null;
}

/** 止めるユーザーの一覧（明示の一覧だけ。「ほか全部」にはしない）。master は参加者がいないので空。審査用（judge-*）・使い捨ての score-* などは一覧に無いので触らない */
export function participantUsers(env: string): string[] {
  if (!/^team[1-6]$/.test(env)) return [];
  const hq = hqUser(env);
  const list = [...(hq ? [hq] : []), ...PARTICIPANT_OPERATOR_USERS];
  if (list.some((u) => u.startsWith(JUDGE_USER_PREFIX))) throw new Error('審査用ユーザーが凍結の一覧に入っている');
  return list;
}

export interface FreezeConfig {
  env: string;
  from: string;  // RFC3339。この時刻ちょうどから止める
  until: string; // RFC3339。この時刻で止め直しを終える（戻さない。止めたまま）
  pool: string;  // そのチームのユーザープール ID
}

// 環境変数（watch-freeze.tf が入れる）。WATCH_FREEZE=off なら null（master など）。on で値が欠けていれば止める（黙って凍結しないことを防ぐ）
export function loadFreezeConfig(e: NodeJS.ProcessEnv = process.env): FreezeConfig | null {
  const mode = e.WATCH_FREEZE ?? '';
  if (mode === 'off') return null;
  if (mode !== 'on') throw new Error(`WATCH_FREEZE は on か off（今: ${mode || '無い'}）`);
  const env = e.WATCH_ENV ?? '';
  if (!/^team[1-6]$/.test(env)) throw new Error(`ログインの凍結は team1〜6 だけ（WATCH_ENV: ${env}）`);
  const from = e.WATCH_FREEZE_FROM ?? '', until = e.WATCH_FREEZE_UNTIL ?? '', pool = e.WATCH_FREEZE_POOL ?? '';
  const rfc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/;
  if (!rfc.test(from) || !rfc.test(until) || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(until))) throw new Error('WATCH_FREEZE_FROM・WATCH_FREEZE_UNTIL が RFC3339 でない');
  if (!(Date.parse(from) < Date.parse(until))) throw new Error('WATCH_FREEZE_FROM が WATCH_FREEZE_UNTIL より後');
  if (!/^[a-z]{2}-[a-z]+-\d_[A-Za-z0-9]+$/.test(pool)) throw new Error('WATCH_FREEZE_POOL（ユーザープール ID）の形が違う');
  return { env, from, until, pool };
}

export interface UserState { exists: boolean; enabled: boolean }
export interface FreezeDeps {
  getUser(user: string): Promise<UserState>;
  disable(user: string): Promise<void>;
  signOut(user: string): Promise<void>;
  getObject(key: string): Promise<string | null>;
  putObject(key: string, body: string, contentType: string): Promise<void>;
  notify(subject: string, text: string): Promise<void>;
  log(msg: string): void;
  /** 今の時刻。人ごとの記録（disabledAt・signedOutAt）は Cognito の呼び出しが済んだ直後のこの時刻（回の始まりの時刻ではない。12/12 GPT ⑯） */
  clock(): Date;
}

/** 人ごとの結果（GPT ⑮：無効化とサインアウトを別々に記録する。サインアウトが済んでいない人は次の回にやり直す） */
export interface FreezeUserRecord {
  disabledAt?: string;   // 止まっていると分かった時刻：見張りが止めた（AdminDisableUser が済んだ直後）か、もともと止まっていた人は見張りが止まっているのを確かめた最初の時刻（AdminGetUser の直後）
  foundDisabled?: true;  // disabledAt が「もともと止まっていた（人が手で前もって止めた等）のを確かめた時刻」のとき。見張りが止め直せば消える
  signedOutAt?: string;  // 全部の端末からのサインアウト（AdminUserGlobalSignOut）が済んだ直後の時刻（最後の1回）。無ければ次の回にやり直す
  lastError?: string;    // この人の最後の失敗（「disable: …」か「signout: …」）。済めば消す
}

export interface FreezeState {
  startNotifiedAt?: string;           // 「止めた」を知らせた時刻（1回だけ）
  actions: { at: string; user: string; action: 'disabled' }[]; // 証拠（見張りが止めた。前からの形のまま＝watch-snapshot が読む。終了の合図は 12/12 GPT ⑯ から users を読む）
  users?: Record<string, FreezeUserRecord>; // 人ごとの無効化・サインアウトの結果（docs/watch.md「13.」の形）
  lastError?: string;                 // 前の回の失敗（同じ失敗は続けて知らせない）。サインアウトの失敗も入る＝済むまで消えない
}

export type FreezeResult =
  | { phase: 'off' | 'before' | 'after' }
  | { phase: 'freeze'; disabled: string[]; already: string[]; absent: string[]; signedOutRetry: string[]; errors: string[]; notified: boolean }

// 凍結の回ごと（始まりの時刻ごと）に分ける＝team6 の予行の記録が本番の「1回だけ」を邪魔しない
export const stateKey = (cfg: Pick<FreezeConfig, 'env' | 'from'>) => `${cfg.env}/freeze-logins/${cfg.from.replace(/[^0-9TZ+-]/g, '')}.json`;
const errText = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e)).replace(/\s+/g, ' ').slice(0, 200);

export function parseFreezeState(raw: string | null): FreezeState {
  if (raw === null) return { actions: [] };
  const v = JSON.parse(raw) as FreezeState;
  if (!v || typeof v !== 'object' || !Array.isArray(v.actions)) throw new Error('凍結の記録（freeze-logins）の形が違う');
  if (v.users !== undefined && (!v.users || typeof v.users !== 'object' || Array.isArray(v.users))) throw new Error('凍結の記録（freeze-logins）の users の形が違う');
  return v;
}

export async function runFreeze(cfg: FreezeConfig | null, deps: FreezeDeps, now: Date): Promise<FreezeResult> {
  if (!cfg) return { phase: 'off' };
  const t = now.getTime();
  if (t < Date.parse(cfg.from)) return { phase: 'before' }; // 早くは動かない（Cognito を呼ばない）
  if (t >= Date.parse(cfg.until)) return { phase: 'after' }; // 止め直しの時間の後。止めたまま（戻すのは人。ops/app-logins.sh enable）
  const key = stateKey(cfg);
  const subject = `TRAVEL-PULSE watch ${cfg.env} ログインの凍結`;
  let state: FreezeState = { actions: [] };
  let readFailed = false;
  try { state = parseFreezeState(await deps.getObject(key)); } catch (e) { readFailed = true; deps.log(`凍結の記録を読めない: ${errText(e)}`); }
  const at = now.toISOString();
  const stamp = () => deps.clock().toISOString(); // 呼び出しが済んだ直後の時刻（回の始まりの時刻ではない）
  const save = async () => {
    if (readFailed) return false; // 読めなかった回は上書きしない（前の証拠を消さない）
    try { await deps.putObject(key, JSON.stringify(state, null, 1), 'application/json'); return true; } catch (e) { deps.log(`凍結の記録を置けない: ${errText(e)}`); return false; }
  };
  const send = async (text: string) => {
    try { await deps.notify(subject, `${text}\n説明: docs/watch.md「13.」`); return true; } catch (e) { deps.log(`凍結の通知を送れない: ${errText(e)}`); return false; }
  };

  // ---- 止める（毎回確かめる。止めてからサインアウト＝間にログインされない） ----
  // 無効化とサインアウトは別々に記録する。止まっているがサインアウトが済んだ記録が無い人（前の回にサインアウトだけ失敗した・
  // もともと止まっていた・記録を読めない回）は、サインアウトだけをやり直す（何度流しても同じ。済んだ人は呼ばない）
  const disabled: string[] = [], already: string[] = [], absent: string[] = [], signedOutRetry: string[] = [], errors: string[] = [];
  const users = (state.users ??= {});
  for (const u of participantUsers(cfg.env)) {
    const rec = (users[u] ??= {});
    let step: 'get' | 'disable' | 'signout' = 'get';
    try {
      const s = await deps.getUser(u);
      if (!s.exists) { absent.push(u); delete users[u]; continue; }
      if (s.enabled) {
        step = 'disable';
        await deps.disable(u);
        const dAt = stamp();
        rec.disabledAt = dAt;
        delete rec.foundDisabled;
        delete rec.signedOutAt; // 止め直した＝この後のサインアウトが済むまで「済んでいない」
        state.actions.push({ at: dAt, user: u, action: 'disabled' });
        step = 'signout';
        await deps.signOut(u);
        rec.signedOutAt = stamp();
        disabled.push(u);
      } else {
        already.push(u);
        // もともと止まっていた（人が手で前もって止めた等）：止まっているのを確かめた時刻を残す＝終了の合図が「全員止まっている」と読める
        if (!rec.disabledAt) { rec.disabledAt = stamp(); rec.foundDisabled = true; }
        if (!rec.signedOutAt) {
          step = 'signout';
          await deps.signOut(u);
          rec.signedOutAt = stamp();
          signedOutRetry.push(u);
        }
      }
      delete rec.lastError;
    } catch (e) {
      rec.lastError = `${step}: ${errText(e)}`;
      errors.push(step === 'signout' ? `${u}: 止めたがサインアウトできない（${errText(e)}）` : `${u}: ${errText(e)}`);
    }
  }
  const lines: string[] = [];
  if (!state.startNotifiedAt && !readFailed) {
    lines.push(`締め切り（${cfg.from}）を過ぎたので、参加者のアプリのログインを止めた（${cfg.until} まで毎回確かめる）。`,
      `止めた: ${disabled.join('・') || 'なし'} / 止まっていた: ${already.join('・') || 'なし'} / 無い: ${absent.join('・') || 'なし'}`,
      `止めない: 審査用（${JUDGE_USER_PREFIX}*）・一覧に無い運営のユーザー。${cfg.until} の後も止めたまま。採点の後に bash ops/app-logins.sh enable ${cfg.env} --yes で戻す`);
  } else if (disabled.length > 0) {
    lines.push(`止めたログインが有効に戻されていたので、また止めた: ${disabled.join('・')}`);
  }
  const errKey = errors.join(' / ');
  if (errors.length > 0 && errKey !== state.lastError) lines.push(`止められなかった・サインアウトできなかった（次の回にやり直す）: ${errKey}。手で止めるなら docs/watch.md「13.」`);
  if (errors.length === 0 && state.lastError) lines.push('止められなかったもの・サインアウトできなかったものは、やり終えた');
  state.lastError = errors.length > 0 ? errKey : undefined;
  let notified = false;
  if (lines.length > 0) {
    notified = await send(lines.join('\n'));
    if (notified && !state.startNotifiedAt && !readFailed) state.startNotifiedAt = at;
  }
  await save();
  deps.log(`ログインの凍結: 止めた ${disabled.length}・止まっていた ${already.length}（うちサインアウトをやり直した ${signedOutRetry.length}）・無い ${absent.length}・失敗 ${errors.length}`);
  return { phase: 'freeze', disabled, already, absent, signedOutRetry, errors, notified };
}
