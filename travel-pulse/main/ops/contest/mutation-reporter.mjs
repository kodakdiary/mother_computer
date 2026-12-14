// 変異試験（mutation.sh）用の node --test の報告：表示の文ではなく、検査のイベントから落ちた項目の名前と落ち方を出す（12/8 GPT の再レビュー⑥）。
// 1行1件：FAIL<TAB>落ち方<TAB>入れ子の深さ<TAB>名前。最後に COUNTS<TAB>項目数<TAB>落ちた数<TAB>取り消された数
// 落ち方は node の failureType（testCodeFailure＝検査の中の失敗・testTimeoutFailure＝時間切れ・subtestsFailed＝中の項目が落ちた 等）
export default async function* report(source) {
  let counts;
  for await (const ev of source) {
    if (ev.type === 'test:fail') {
      const err = ev.data.details?.error;
      const kind = err?.failureType ?? 'unknown';
      const cause = err?.cause;
      const why = [cause?.name, cause?.code, err?.code].filter(Boolean).join(' ');
      yield `FAIL\t${kind}\t${ev.data.nesting}\t${String(ev.data.name).replace(/[\t\n]/g, ' ')}\t${why}\n`;
    } else if (ev.type === 'test:summary' && ev.data.counts) {
      counts = ev.data.counts; // ファイルごと・全体の順に来る。最後（全体）を使う
    }
  }
  if (counts) yield `COUNTS\t${counts.tests}\t${counts.failed}\t${counts.cancelled}\n`;
}
