// 運営の見張り（watch）：仕掛け waste の資源が今あるかの本物の読み方（EC2 の Describe だけ）と、記録の置き方（運営の S3）。運営専用。docs/watch.md 15.
// 権限は見張りのタスクの役割（infra/modules/app-env/watch.tf の Sid "WasteCheck"）：ec2:DescribeAddresses・DescribeVolumes・DescribeSnapshots（読むだけ）
import { DescribeAddressesCommand, DescribeSnapshotsCommand, DescribeVolumesCommand, EC2Client, type Filter } from '@aws-sdk/client-ec2';
import type { Config } from './config.ts';
import * as aws from './aws.ts';
import type { WasteIo, WasteKind } from './waste.ts';

const REGION = process.env.AWS_REGION || 'ap-northeast-1';
const ec2 = new EC2Client({ region: REGION });

// 1つの条件で探して番号を返す（名前の札で1回、覚えている番号で1回。番号の条件は「無い」でも失敗しない＝フィルタで渡す）
async function ids(kind: WasteKind, filter: Filter): Promise<string[]> {
  if (kind === 'eip') {
    const r = await ec2.send(new DescribeAddressesCommand({ Filters: [filter] }));
    return (r.Addresses ?? []).map((a) => a.AllocationId ?? a.PublicIp ?? '').filter(Boolean);
  }
  if (kind === 'volume') {
    const out: string[] = [];
    let token: string | undefined;
    do {
      const r = await ec2.send(new DescribeVolumesCommand({ Filters: [filter], NextToken: token }));
      out.push(...(r.Volumes ?? []).map((v) => v.VolumeId ?? '').filter(Boolean));
      token = r.NextToken;
    } while (token);
    return out;
  }
  const out: string[] = [];
  let token: string | undefined;
  do {
    const r = await ec2.send(new DescribeSnapshotsCommand({ OwnerIds: ['self'], Filters: [filter], NextToken: token }));
    out.push(...(r.Snapshots ?? []).map((s) => s.SnapshotId ?? '').filter(Boolean));
    token = r.NextToken;
  } while (token);
  return out;
}

const ID_FILTER: Record<WasteKind, string> = { eip: 'allocation-id', volume: 'volume-id', snapshot: 'snapshot-id' };

export function wasteIo(cfg: Config): WasteIo {
  return {
    get: (key) => aws.getObject(cfg, key),
    put: (key, body) => aws.putObject(cfg, key, body, 'application/json'),
    find: async (kind, name, known) => {
      const [byName, byId] = await Promise.all([
        ids(kind, { Name: 'tag:Name', Values: [name] }),
        known.length ? ids(kind, { Name: ID_FILTER[kind], Values: known }) : Promise.resolve([]),
      ]);
      return [...new Set([...byName, ...byId])].sort();
    },
  };
}
