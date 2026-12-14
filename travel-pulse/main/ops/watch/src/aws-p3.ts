// 運営の見張り（watch）：P3 の本物の読み方（CloudWatch の数値・Logs Insights）と置き方（運営の S3）。運営専用。docs/watch.md 12.
// 権限は見張りのタスクの役割（infra/modules/app-env/watch.tf の Sid "AppLogsQuery"・"AppLogsRetention"）：チームのアプリの3つのロググループへの StartQuery と、結果の読み出し・止める・保存期間を読むだけ
import { CloudWatchClient, GetMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { CloudWatchLogsClient, DescribeLogGroupsCommand, GetQueryResultsCommand, StartQueryCommand, StopQueryCommand } from '@aws-sdk/client-cloudwatch-logs';
import type { Config } from './config.ts';
import * as aws from './aws.ts';
import { volumeFromMetrics, type P3Io, type QueryCount } from './p3.ts';

const REGION = process.env.AWS_REGION || 'ap-northeast-1';
const cw = new CloudWatchClient({ region: REGION });
const logs = new CloudWatchLogsClient({ region: REGION });
const QUERY_BUDGET_MS = 90_000;

export function p3Io(cfg: Config, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): P3Io {
  return {
    exists: async (key) => (await aws.getObject(cfg, key)) !== null,
    // 1時間の IncomingBytes・IncomingLogEvents（ロググループごと。期間を1つの区切りで読む）
    volume: async (groups, start, end) => {
      const r = await cw.send(new GetMetricDataCommand({
        StartTime: start, EndTime: end,
        MetricDataQueries: groups.flatMap((g, i) => (['IncomingBytes', 'IncomingLogEvents'] as const).map((m) => ({
          Id: `${m === 'IncomingBytes' ? 'b' : 'e'}${i}`, ReturnData: true,
          MetricStat: { Metric: { Namespace: 'AWS/Logs', MetricName: m, Dimensions: [{ Name: 'LogGroupName', Value: g }] }, Period: 3600, Stat: 'Sum' },
        }))),
      }));
      // 欠けた・部分的な結果は 0 として足さない（missing を付けて返す。p3.ts が置かずに読み直すか、欠測として置く。GPT 3回目③）
      return volumeFromMetrics(groups, r.MetricDataResults, { nextToken: r.NextToken, messages: r.Messages });
    },
    // Logs Insights：件数の1行だけを読む（本文は返らない検索の文だけを使う＝p3.ts の piiQueries）
    count: async (groups, start, end, queryString): Promise<QueryCount> => {
      const q = await logs.send(new StartQueryCommand({
        logGroupNames: groups, startTime: Math.floor(start.getTime() / 1000), endTime: Math.floor(end.getTime() / 1000) - 1, queryString, limit: 1,
      }));
      const id = q.queryId!;
      const until = Date.now() + QUERY_BUDGET_MS;
      for (let wait = 1000; ; wait = Math.min(wait * 1.5, 5000)) {
        await sleep(wait);
        const r = await logs.send(new GetQueryResultsCommand({ queryId: id }));
        if (r.status === 'Complete') {
          const n = Number(r.results?.[0]?.find((f) => f.field === 'n')?.value ?? 0);
          if (!Number.isFinite(n)) throw new Error('Logs Insights の件数が数でない');
          return { n, bytesScanned: r.statistics?.bytesScanned ?? 0, recordsScanned: r.statistics?.recordsScanned ?? 0 };
        }
        if (r.status !== 'Running' && r.status !== 'Scheduled') throw new Error(`Logs Insights が ${r.status}`);
        if (Date.now() > until) {
          await logs.send(new StopQueryCommand({ queryId: id })).catch(() => {});
          throw new Error(`Logs Insights が ${QUERY_BUDGET_MS / 1000}秒で終わらない（止めた。次の回に数え直す）`);
        }
      }
    },
    // まだ無いときだけ置く（If-None-Match: *）。すでにあれば false
    // ロググループの保存期間（日）の一番短いもの（設定の無い＝消さないロググループは数えない。全部無ければ null）。
    // ロググループが無い（消された）ときは投げる＝その回は置かない（失敗として通知に出る）
    retentionDays: async (groups) => {
      const days: number[] = [];
      for (const g of groups) {
        const r = await logs.send(new DescribeLogGroupsCommand({ logGroupNamePrefix: g, limit: 5 }));
        const lg = (r.logGroups ?? []).find((x) => x.logGroupName === g);
        if (!lg) throw new Error(`ロググループが無い: ${g}`);
        if (typeof lg.retentionInDays === 'number') days.push(lg.retentionInDays);
      }
      return days.length ? Math.min(...days) : null;
    },
    create: async (key, body) => (await aws.casObject(cfg, key).put(body, { ifNoneMatch: '*' })).ok,
  };
}
