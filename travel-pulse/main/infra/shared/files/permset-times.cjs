// 参加者の許可セットの開始前・夜間・最終締め切りの拒否を読む。本番の正本は ops/contest/schedule.json。
// ここが唯一の決まり（12/12 GPT ⑯）：ops/lib/freeze.cjs（人の道具・CI の freeze-test）と、合図の Lambda（contest-signals.mjs。zip に同梱）が同じものを使う。
// 形が違えば理由つきの例外（PolicyTimeError）。黙って別の意味の文を通さない。外部の依存なし。
'use strict';

const SID = 'DenyAllAfterContestEnd';
const KEY = 'aws:CurrentTime';
const OP = 'DateGreaterThanEquals';    // 締め切りの時刻ちょうどから拒否
const START_SID = 'DenyAllBeforeContestStart';
const NIGHT_PREFIX = 'DenyAllDuringNight';
const START_OP = 'DateLessThan';       // 始められる時刻ちょうどからは通す（その時刻より前だけ拒否）
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

class PolicyTimeError extends Error {}
PolicyTimeError.prototype.name = 'PolicyTimeError';
function fail(m) { throw new PolicyTimeError(m); }

// 実在する日時か（2026-02-30 などを通さない）
function validIso(v) { return typeof v === 'string' && ISO.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v.replace('Z', '.000Z'); }

// 時刻つきの全部の拒否の文を1つ確かめて時刻を返す
function checkStmt(s, sid, op) {
  const keys = Object.keys(s).sort().join(',');
  if (keys !== 'Action,Condition,Effect,Resource,Sid') fail(`${sid} の項目が想定と違う: ${keys}（NotAction・NotResource・Principal は使わない）`);
  if (s.Effect !== 'Deny') fail(`${sid} が Deny でない`);
  if (s.Action !== '*') fail(`${sid} の Action が "*" でない（全部を止める）`);
  if (s.Resource !== '*') fail(`${sid} の Resource が "*" でない`);
  const c = s.Condition;
  if (!c || typeof c !== 'object' || Object.keys(c).length !== 1 || !c[op] || typeof c[op] !== 'object') fail(`${sid} の条件は ${op} 1つだけ`);
  if (Object.keys(c[op]).length !== 1 || !(KEY in c[op])) fail(`${sid} の条件のキーは ${KEY} 1つだけ`);
  const v = c[op][KEY];
  if (!validIso(v)) fail(`${sid} の時刻が「YYYY-MM-DDTHH:MM:SSZ」の実在する UTC でない: ${JSON.stringify(v)}`);
  return v;
}

// 各拒否の形と順序を確かめる。開始前の拒否が無ければ null を返す。
function policyTimes(pol) {
  if (!pol || !Array.isArray(pol.Statement)) fail('Statement が無い');
  const hits = pol.Statement.filter((s) => s && s.Sid === SID);
  if (hits.length !== 1) fail(`${SID} の文が ${hits.length} 個（1つのはず）`);
  const end = checkStmt(hits[0], SID, OP);
  const starts = pol.Statement.filter((s) => s && s.Sid === START_SID);
  if (starts.length > 1) fail(`${START_SID} の文が ${starts.length} 個（多くて1つ）`);
  const start = starts.length ? checkStmt(starts[0], START_SID, START_OP) : null;
  if (start !== null && Date.parse(start) >= Date.parse(end)) fail(`${START_SID} の時刻 ${start} が ${SID} の時刻 ${end} より前でない（大会中ずっと止まる）`);
  const nightLocks = pol.Statement.filter((s) => typeof s?.Sid === 'string' && s.Sid.startsWith(NIGHT_PREFIX))
    .sort((a, b) => a.Sid.localeCompare(b.Sid)).map((s, index) => {
      const sid = NIGHT_PREFIX + (index + 1);
      if (s.Sid !== sid || index >= 3) fail(`${s.Sid} の順序・件数が違う`);
      const params = s.Condition || {};
      if (Object.keys(params).length !== 2) fail(`${sid} は開始と解除の両方が必要`);
      const from = checkStmt({ ...s, Condition: { [OP]: params[OP] } }, sid, OP);
      const to = checkStmt({ ...s, Condition: { [START_OP]: params[START_OP] } }, sid, START_OP);
      if ((start !== null && start >= from) || !(from < to && to < end)) fail(`${sid} の時間帯が競技操作期間と一致しない`);
      return { sid, start: from, end: to };
    });
  if (nightLocks.some((night, index) => index > 0 && nightLocks[index - 1].end >= night.start)) fail('夜間拒否の時刻が重複している');
  const nightIds = new Set(nightLocks.map((night) => night.sid));
  // 定義された拒否以外へ時刻条件を足さない。
  for (const o of pol.Statement) {
    if (o === hits[0] || o === starts[0] || nightIds.has(o?.Sid)) continue;
    const t = JSON.stringify((o && o.Condition) || {});
    if (/aws:CurrentTime|aws:EpochTime/i.test(t)) fail(`${(o && o.Sid) || '(Sid なし)'} も時刻の条件を使っている（時刻は ${SID}・${START_SID} と夜間拒否だけ）`);
  }
  return { end, start, nightLocks };
}

function utcJst(value) {
  const millis = Date.parse(value);
  if (typeof value !== 'string' || !Number.isFinite(millis) ||
      new Date(millis + 9 * 3600000).toISOString().replace('.000Z', '+09:00') !== value) {
    fail('競技日程は実在する ISO 8601 の日本時刻が必要');
  }
  return new Date(millis).toISOString().replace('.000Z', 'Z');
}

// 参加者操作の窓を運営の正本から組み立てる。最後の夜は全面締め切りに含める。
function scheduleTimes(schedule) {
  if (schedule?.deliveryWindowStatus !== 'confirmed' || !Array.isArray(schedule.nights) || schedule.nights.length !== 4 ||
      schedule.window?.from !== '00:00' || schedule.window?.to !== '03:00') {
    fail('競技日程は決定済み4夜の 00:00〜03:00 JST が必要');
  }
  const start = utcJst(schedule.participantStart);
  const end = utcJst(schedule.participantEnd);
  const contestEnd = utcJst(schedule.contestEnd);
  const nights = schedule.nights.map((night, index) => ({ sid: NIGHT_PREFIX + (index + 1),
    start: utcJst(`${night}T${schedule.window.from}:00+09:00`),
    end: utcJst(`${night}T${schedule.window.to}:00+09:00`),
  }));
  if (!(start < nights[0].start && end === nights[3].start && contestEnd === nights[3].end) ||
      nights.some((night, index) => index > 0 && Date.parse(night.start) - Date.parse(nights[index - 1].start) !== 86400000)) {
    fail('競技日程の開始・4夜・参加者操作終了・競技終了が一致しない');
  }
  return { start, end, contestEnd, nightLocks: nights.slice(0, -1) };
}

function verifySchedule(pol, schedule) {
  const time = policyTimes(pol);
  const expected = scheduleTimes(schedule);
  if (time.start !== expected.start || time.end !== expected.end ||
      JSON.stringify(time.nightLocks) !== JSON.stringify(expected.nightLocks)) {
    fail('本番の時刻条件が ops/contest/schedule.json と一致しない');
  }
  return time;
}

module.exports = { SID, KEY, OP, START_SID, START_OP, NIGHT_PREFIX, PolicyTimeError, validIso, policyTimes, verifySchedule, scheduleTimes };
