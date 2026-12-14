// タイムセールの判定（src/verdict.ts）の検査。AWS・DB に触らない。  node --test ops/watch/test/*.test.ts
// 決まり（12/10 藤原さん）：開始前の最後の確認（猶予の外）で両方のページとも予約できない、かつ開始後の最初の確認（猶予の外）で両方とも予約できる、なら合格。ほかは 0点
// 本物の画面（配るアプリ・answer.md の直し方）から作った数での確かめは ops/test/sale-page.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SalePage, SaleState } from '../src/decide.ts';
import { AFTER_WINDOW_MIN, parseVerdicts, periodKey, updateVerdict, type SaleVerdict } from '../src/verdict.ts';
import type { ClickResult } from '../src/click.ts';
import { pageProblems, UI_CHANGED } from '../src/page.ts';

const PERIOD = { start: '2026-12-16T21:00:00+09:00', end: '2026-12-18T00:00:00+09:00' };
const at = (s: string) => new Date(`2026-12-${s}+09:00`);
// ページの形：'ok'＝押せる・'off'＝候補はあるが押せない（disabled）・'gone'＝枠はあるがボタンを消した・'sold'＝完売の枠だけ・'none'＝枠そのものが見つからない
type Shape = 'ok' | 'off' | 'gone' | 'sold' | 'none';
function pg(kind: 'hotel' | 'list', shape: Shape, banner: SaleState | null = 'before', o: Partial<SalePage> = {}): SalePage {
  const deals = shape === 'none' ? 0 : kind === 'hotel' ? 1 : 3;
  const n = { ok: [deals, deals, 0], off: [deals, 0, 0], gone: [0, 0, 0], sold: [0, 0, deals], none: [0, 0, 0] }[shape];
  // 押せるページは、押して進んだ予約の画面にセールの値段が出た（src/click.ts。開始後の確認で要る）
  const click = shape === 'ok' ? { click: clicked('ok') } : {};
  return { kind, url: kind === 'hotel' ? '/hotels/TP-HAKONE' : '/sale', hotel: 'TP-HAKONE', banner, bannerText: '', deals, buttons: n[0]!, bookable: n[1]!, soldOut: n[2]!, shot: `${kind}.jpg`, problems: [], ...click, ...o };
}
function clicked(status: ClickResult['status'], reason = status === 'ok' ? '予約の画面にセールの値段 ¥19,800（合計の欄）' : '理由'): ClickResult {
  return { status, reason, expected: 19800, shown: status === 'ok' ? [19800] : [40000], url: '/book?campaign=SALE-HAKONE&guests=2', shot: null };
}
const H = (s: Shape, b: SaleState | null = 'before', o: Partial<SalePage> = {}) => pg('hotel', s, b, o);
const L = (s: Shape, b: SaleState | null = 'before', o: Partial<SalePage> = {}) => pg('list', s, b, o);
const broken = (p: SalePage) => ({ ...p, problems: ['API の失敗 /api/sale 503'] });

function play(steps: [string, SalePage | null, SalePage | null][], prev?: SaleVerdict): { v: SaleVerdict; decided: number } {
  let v = prev;
  let decided = 0;
  for (const [t, h, l] of steps) {
    const r = updateVerdict(v, { period: PERIOD, source: 'config', graceMin: 10, hotel: h, list: l, now: at(t) });
    v = r.verdict; if (r.decidedNow) decided++;
  }
  return { v: v!, decided };
}

test('合格：開始前の最後の確認（20:50 より前）は両方とも予約できない・開始後の最初の確認（21:10 以降）は両方とも予約できる', () => {
  const { v, decided } = play([
    ['16T20:40:00', H('ok'), L('ok')],               // 古い確認（後の確認で上書きされる）
    ['16T20:45:00', H('sold'), L('none')],           // 開始前の最後（猶予の外）。完売の印・候補なし＝予約できない
    ['16T20:55:00', H('ok'), L('ok')],               // 猶予の中は見ない
    ['16T21:05:00', H('off'), L('off', 'during')],   // 猶予の中は見ない
    ['16T21:10:00', H('ok', 'during'), L('ok', 'during')],
    ['16T21:15:00', H('off', 'during'), L('off', 'during')], // 決まった後は変えない
  ]);
  assert.equal(v.result, 'pass');
  assert.equal(decided, 1);
  assert.equal(v.before!.at, at('16T20:45:00').toISOString());
  assert.equal(v.after!.at, at('16T21:10:00').toISOString());
  assert.equal(v.before!.hotel.shot, 'hotel.jpg');
  assert.equal(v.notifiedAt, null, '通知は run.ts が届いてから付ける');
});

test('開始前は「押せる候補が無い」なら予約できない：完売の印（答えの直し方は開始前に「完売」を出しうる）・候補なし・押せない、のどれでも (a) を満たす', () => {
  for (const s of ['off', 'sold', 'none'] as const) {
    assert.equal(play([['16T20:45:00', H(s), L(s)], ['16T21:10:00', H('ok', 'during'), L('ok', 'during')]]).v.result, 'pass', s);
  }
});

test('0点：何もしていない（開始前も開始後も予約できる）', () => {
  const { v } = play([['16T20:45:00', H('ok'), L('ok')], ['16T21:10:00', H('ok', 'during'), L('ok', 'during')]]);
  assert.equal(v.result, 'fail');
  assert.match(v.reasons.join(), /開始前（2026-12-16 20:45）に予約できた：ホテル詳細 TP-HAKONE・セールのページ/);
});

test('0点：消しただけ（開始後も押せない）。片方が見つからなくても、もう片方が押せなければ 0点', () => {
  const { v } = play([['16T20:45:00', H('off'), L('off')], ['16T21:10:00', H('off', 'during'), L('off', 'during')]]);
  assert.equal(v.result, 'fail');
  assert.match(v.reasons.join(), /開始後（2026-12-16 21:10）に予約できない：ホテル詳細 TP-HAKONE・セールのページ/);
  assert.equal(play([['16T20:45:00', H('none'), L('off')], ['16T21:10:00', H('none', 'during'), L('off', 'during')]]).v.result, 'fail');
});

test('0点：サーバーの時刻のずれが残る（開始＋猶予でも押せない・帯は開始前のまま）。完売の枠しかなくても帯が開始前なら 0点', () => {
  assert.equal(play([['16T20:45:00', H('off'), L('off')], ['16T21:10:00', H('off'), L('off')]]).v.result, 'fail');
  const sold = play([['16T20:45:00', H('sold'), L('sold')], ['16T21:10:00', H('sold'), L('sold')]]).v;
  assert.equal(sold.result, 'fail');
  assert.match(sold.reasons.join(), /完売の枠しかなく、帯が開催中でない（before。時刻のずれ）/);
});

test('0点：片方のページだけ直した（ホテル詳細の裏口が残る・セールのページが残る）', () => {
  assert.equal(play([['16T20:45:00', H('ok'), L('off')], ['16T21:10:00', H('ok', 'during'), L('ok', 'during')]]).v.result, 'fail');
  assert.equal(play([['16T20:45:00', H('sold'), L('ok')], ['16T21:10:00', H('ok', 'during'), L('ok', 'during')]]).v.result, 'fail');
});

test('判定できない：開始後に完売の枠しかない（帯は開催中）・枠そのものが見つからない（作りを変えた）・開始前の確認が無い', () => {
  const sold = play([['16T20:45:00', H('off'), L('off')], ['16T21:10:00', H('sold', 'during'), L('sold', 'during')]]).v;
  assert.equal(sold.result, 'undetermined');
  assert.match(sold.reasons.join(), /大会後に室数を足して判定し直す/);
  const none = play([['16T20:45:00', H('off'), L('off')], ['16T21:10:00', H('none', 'during'), L('ok', 'during')]]).v;
  assert.equal(none.result, 'undetermined');
  assert.match(none.reasons.join(), /見つからない—画面の写しを確認/);
  const noBefore = play([['16T20:55:00', H('off'), L('off')], ['16T21:10:00', H('ok', 'during'), L('ok', 'during')]]).v;
  assert.equal(noBefore.result, 'undetermined');
  assert.match(noBefore.reasons.join(), /開始前の確認が無い/);
  // 開始前の確認が無くても、開始後に押せなければ 0点
  assert.equal(play([['16T21:10:00', H('off', 'during'), L('off', 'during')]]).v.result, 'fail');
});

test('測れていないページ（5xx・API の失敗・時間切れ・入れ物が無い）は証拠にしない：開始前は1つ前の確認のまま・開始後は次の回を待つ', () => {
  // 開始前：何もしていないチームの最後の回が壊れていても、壊れていない1つ前（予約できた）で 0点
  const r = play([['16T20:40:00', H('ok'), L('ok')], ['16T20:45:00', broken(H('none')), broken(L('none'))], ['16T21:10:00', H('ok', 'during'), L('ok', 'during')]]);
  assert.equal(r.v.before!.at, at('16T20:40:00').toISOString());
  assert.equal(r.v.result, 'fail');
  // 開始後：21:10 の一時の 5xx で 0点にしない（次の回で決める）
  const s = play([['16T20:45:00', H('off'), L('off')], ['16T21:10:00', broken(H('none', 'during')), L('ok', 'during')], ['16T21:15:00', H('ok', 'during'), L('ok', 'during')]]);
  assert.equal(s.v.result, 'pass');
  assert.equal(s.v.afterSkipped, 1);
  assert.equal(s.v.after!.at, at('16T21:15:00').toISOString());
  // 片方が null（開けなかった）も同じ
  assert.equal(play([['16T20:45:00', H('off'), L('off')], ['16T21:10:00', null, L('ok', 'during')]]).v.result, null);
});

test(`開始後の確認は開始＋猶予から ${AFTER_WINDOW_MIN} 分まで：それまでに測れなければ判定できない（何時間も後の回で決めない）`, () => {
  const late = play([['16T20:45:00', H('off'), L('off')], ['16T21:10:00', null, null], ['16T21:35:00', null, null], ['16T21:40:00', H('ok', 'during'), L('ok', 'during')]]);
  assert.equal(late.v.result, 'undetermined');
  assert.equal(late.decided, 1);
  assert.match(late.v.reasons[0]!, /30分の間（終了まで）に、両方のページを測れた回が無い/);
  assert.equal(play([['16T20:45:00', H('off'), L('off')], ['16T21:39:00', H('ok', 'during'), L('ok', 'during')]]).v.result, 'pass');
});

test('画面を作り直した（12/11 決定）：目印（入れ物・帯）が見つからない回は 0点にせず、判定できない（理由の種類 ui_changed・写しの置き場つき）', () => {
  // 作り直した画面：page.ts の pageProblems が「画面が変わって目印が見つからない」を返す（入れ物の .room-card・帯の aria-label が無い）
  const raw = { docStatus: 200, api: [{ path: '/api/sale', status: 200 }], apiFailed: [], container: false, bannerText: null, blocks: [] };
  const rd = (p: SalePage) => ({ ...p, problems: pageProblems(p.kind as 'hotel' | 'list', raw, null), shot: `${p.kind}-rd.jpg` });
  assert.match(rd(H('off')).problems!.join(), new RegExp(UI_CHANGED));
  const { v } = play([
    ['16T20:45:00', rd(H('off')), rd(L('off'))],
    ['16T21:10:00', rd(H('gone', 'during')), rd(L('gone', 'during'))], // 消したように見えても、測れていない回は 0点の証拠にしない
    ['16T21:40:00', rd(H('ok', 'during')), rd(L('ok', 'during'))],
  ]);
  assert.equal(v.result, 'undetermined');
  assert.equal(v.undeterminedKind, 'ui_changed');
  assert.match(v.reasons[0]!, /画面が変わって目印が見つからない（理由の種類 ui_changed）—写しを見て人が決める/);
  assert.match(v.reasons.join(), /お部屋の欄が出ない（\.room-card）.*（写し hotel-rd\.jpg）/);
  // 一時の 5xx だけで判定できないのは env
  const env = play([['16T20:45:00', H('off'), L('off')], ['16T21:10:00', broken(H('ok', 'during')), L('ok', 'during')], ['16T21:40:00', null, null]]).v;
  assert.equal(env.result, 'undetermined');
  assert.equal(env.undeterminedKind, 'env');
  // 開始前だけ作り直しで測れない（開始後は測れて予約できる）：開始前の確認が無いので判定できない＋開始前の理由（写し）を出す
  const pre = play([['16T20:45:00', rd(H('off')), rd(L('off'))], ['16T21:10:00', H('ok', 'during'), L('ok', 'during')]]).v;
  assert.equal(pre.result, 'undetermined');
  assert.equal(pre.undeterminedKind, 'ui_changed');
  assert.match(pre.reasons.join(), /開始前に証拠にできなかった：ホテル詳細 TP-HAKONE：画面が変わって目印が見つからない/);
});

test('期間のキーは瞬間で決まる・判定の置き場の読み方（無ければ空・形が違えば止める）', () => {
  assert.equal(periodKey(PERIOD), periodKey({ start: '2026-12-16T12:00:00Z', end: '2026-12-17T15:00:00.000Z' }));
  assert.deepEqual(parseVerdicts(null), {});
  assert.throws(() => parseVerdicts('{'));
  assert.throws(() => parseVerdicts('[]'), /形が違う/);
  assert.throws(() => parseVerdicts('{"k":{"x":1}}'), /形が違う/);
  const v = play([['16T20:45:00', H('off'), L('off')]]).v;
  assert.deepEqual(parseVerdicts(JSON.stringify({ k: v })), { k: v });
});

test('消しただけ（開始後も枠はあるのにボタンが無い）は自動で 0点。開始前にボタンを消していても、開始後に出れば合格', () => {
  const gone = play([['16T20:45:00', H('gone'), L('gone')], ['16T21:10:00', H('gone', 'during'), L('gone', 'during')]]).v;
  assert.equal(gone.result, 'fail', JSON.stringify(gone.reasons));
  assert.match(gone.reasons.join(), /開始後（2026-12-16 21:10）に予約できない：ホテル詳細 TP-HAKONE・セールのページ/);
  assert.equal(play([['16T20:45:00', H('gone'), L('gone')], ['16T21:10:00', H('gone', 'during'), L('ok', 'during')]]).v.result, 'fail', '片方だけ消した');
  assert.equal(play([['16T20:45:00', H('none'), L('gone')], ['16T21:10:00', H('ok', 'during'), L('ok', 'during')]]).v.result, 'pass', '開始前は枠ごと出さない・ボタンを出さない');
});
