// タイムセール（催し）：全ページ上の帯・「セール予告／セール中」の印・期間の見せ方。
// 期間と状態はサーバー（/api/sale）が決める。ページをまたいで1つの読み込みを使い回す
import { useEffect, useState } from 'react';
import { api } from '../api';
import { Link } from '../router';
import { Icon } from './ui';

export type SaleState = 'before' | 'during' | 'after';
export interface SaleItem {
  code: string; title: string; hotelCode: string; hotelName: string; roomTypeId: number; roomTypeCode: string; roomTypeName: string;
  stayDate: string; price: number; quota: number; remaining: number;
}
export interface Sale {
  code: string; title: string; startsAt: string; endsAt: string;
  period: { start: string; end: string };
  state: SaleState;
  items: SaleItem[];
}

const POLL_MS = 60_000;
let current: Sale | null = null;
let loaded = false;
let inflight: Promise<void> | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let late = 0; // 開始・終了の時刻を過ぎてから読み直した回数
const listeners = new Set<() => void>();

function notify() { for (const f of listeners) f(); }

// 次に読み直す時刻：ふだんは1分ごと。開始・終了の時刻が先に来るなら、その直後
function schedule() {
  clearTimeout(timer);
  if (!listeners.size) return;
  let wait = POLL_MS;
  if (current) {
    const edge = current.state === 'before' ? Date.parse(current.startsAt) : current.state === 'during' ? Date.parse(current.endsAt) : NaN;
    const left = edge - Date.now();
    if (!Number.isFinite(edge)) late = 0;
    else if (left > 0) { late = 0; wait = Math.min(wait, left + 1000); }
    // 時刻を過ぎても状態が変わらない（この端末の時計が進んでいる等）：数回だけ早めに読み直し、あとはふだんの間隔
    else if (++late <= 3) wait = 5000;
  }
  timer = setTimeout(() => { void refreshSale(); }, wait);
}

export function refreshSale(): Promise<void> {
  inflight ??= api<{ sale: Sale | null }>('/api/sale')
    .then((r) => { current = r.sale; loaded = true; notify(); })
    .catch(() => { /* 帯と印は出せなくても、ページの表示は続ける */ })
    .finally(() => { inflight = null; schedule(); });
  return inflight;
}

export function useSale(): { sale: Sale | null; loaded: boolean } {
  const [, setTick] = useState(0);
  useEffect(() => {
    const on = () => setTick((n) => n + 1);
    listeners.add(on);
    if (!loaded && !inflight) void refreshSale();
    else schedule();
    return () => { listeners.delete(on); if (!listeners.size) clearTimeout(timer); };
  }, []);
  return { sale: current, loaded };
}

// 2026-12-16 21:00 → 12/16(水) 21:00（weekday なしは 12/16 21:00）
export function saleTime(text: string, weekday = true): string {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}:\d{2})$/.exec(text);
  if (!m) return text;
  const wd = '日月火水木金土'[new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay()];
  return `${Number(m[2])}/${Number(m[3])}${weekday ? `(${wd})` : ''} ${m[4]}`;
}

export function salePeriod(s: Sale): string {
  return `${saleTime(s.period.start)}〜${saleTime(s.period.end)}`;
}

export function SaleBadge({ state, className = '' }: { state: SaleState | undefined; className?: string }) {
  if (state === 'before') return <span className={`badge sale-flag sale-flag--soon ${className}`}>セール予告</span>;
  if (state === 'during') return <span className={`badge sale-flag sale-flag--live ${className}`}>セール中</span>;
  return null;
}

// 公開ページの一番上の赤い帯
export function SaleTopBanner({ path }: { path: string }) {
  const { sale } = useSale();
  if (!sale) return null;
  const onSalePage = path === '/sale';
  const text = sale.state === 'before' ? `タイムセール ${salePeriod(sale)}`
    : sale.state === 'during' ? `タイムセール開催中 〜${saleTime(sale.period.end, false)}`
    : 'タイムセールは終了しました';
  const sub = sale.state === 'before' ? '開催予告・対象のお部屋を先にチェック' : sale.state === 'during' ? '対象のお部屋がセール価格で予約できます' : 'たくさんのご利用ありがとうございました';
  return (
    <div className={`sale-top sale-top--${sale.state}`} role="region" aria-label="タイムセールのお知らせ">
      <div className="container sale-top__inner">
        <Icon name="flame" size={22} className="sale-top__icon" />
        <p className="sale-top__text"><strong>{text}</strong><span>{sub}</span></p>
        {!onSalePage && <Link href="/sale" className="sale-top__btn">{sale.state === 'after' ? 'セールのページへ' : 'セール会場へ'}<Icon name="arrow" size={16} /></Link>}
      </div>
    </div>
  );
}
