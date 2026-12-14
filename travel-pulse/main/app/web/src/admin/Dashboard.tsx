// 経営ダッシュボード：指標カード → 日別の純売上（棒グラフ／表）→ 本日の到着予定 → タイムセールの販売状況
// 売上は予約日ベース、稼働率などは今後30日の宿泊日ベース。10秒ごとに自動更新
import { useEffect, useRef, useState } from 'react';
import { addDays, api, todayJst, yen, type Reservation } from '../api';
import { Icon } from '../components/ui';
import { Link } from '../router';
import { useHotelsLoad } from './hotels';
import { PageHeader, useAdminHotel } from './shared';

interface Daily { date: string; gross: number; refunds: number; net: number; bookings: number; cancels: number }
interface Dash {
  hotel: { code: string; name: string };
  range: { from: string; to: string; stayFrom: string; stayTo: string };
  kpi: { netSales: number; bookings: number; occupancy: number; averageDailyRate: number; revPar: number; cancelRate: number };
  dailySales: Daily[];
  campaigns: { code: string; title: string; quota: number; sold: number; hotelName: string }[];
  pipeline: { pendingEvents: number; oldestPendingSeconds: number | null; lastProcessedAt: string | null; delayed: boolean };
}

const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const PERIODS = [7, 14, 30] as const;

export function Dashboard({ onAuthError }: { onAuthError: (e: unknown) => void }) {
  const { hotel } = useAdminHotel();
  const { hotels } = useHotelsLoad();
  const [days, setDays] = useState<number>(14);
  const [data, setData] = useState<Dash | null>(null);
  const [arrivals, setArrivals] = useState<Reservation[] | null>(null);
  const [error, setError] = useState('');
  const [asTable, setAsTable] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const seq = useRef(0);

  const today = todayJst();
  const to = addDays(today, 1);
  const from = addDays(to, -days);
  const stayTo = addDays(today, 30);

  async function load() {
    const my = ++seq.current;
    try {
      const [d, r] = await Promise.all([
        api<Dash>(`/api/admin/dashboard?${new URLSearchParams({ hotel, from, to, stayFrom: today, stayTo })}`, { admin: true }),
        // 今夜泊まる予約のうち、今日チェックインするもの＝本日の到着予定
        api<{ reservations: Reservation[] }>(`/api/admin/reservations?${new URLSearchParams({ hotel, date: today, limit: '500' })}`, { admin: true }),
      ]);
      if (my !== seq.current) return;
      setData(d);
      setArrivals(r.reservations.filter((x) => x.checkIn === today && x.status !== 'cancelled'));
      setError('');
      setUpdatedAt(new Date());
    } catch (e) {
      if (my !== seq.current) return;
      onAuthError(e);
      setError((e as Error).message);
    }
  }
  // 日付が変わったら（開いたまま0時を越えたら）「今日」を新しくして読み直す
  useEffect(() => {
    setData(null);
    setArrivals(null);
    load();
  }, [hotel, days, today]); // eslint-disable-line react-hooks/exhaustive-deps
  // 10秒ごとに読み直す
  useEffect(() => {
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const title = data ? hotels.find((h) => h.code === hotel)?.name ?? data.hotel.name : null;
  // 売上が無い日も並べる（抜けた日を詰めない）
  const series: Daily[] = [];
  for (let d = from; d < to; d = addDays(d, 1)) {
    const prev = series[series.length - 1];
    series.push(data?.dailySales.find((x) => x.date === d) ?? (prev ? { ...prev, date: d } : { date: d, gross: 0, refunds: 0, net: 0, bookings: 0, cancels: 0 }));
  }
  const waiting = arrivals?.filter((a) => a.status === 'confirmed').length ?? 0;

  return (
    <>
      <PageHeader title="経営ダッシュボード" sub={title ? `${title}・${from.replace(/-/g, '/')} 〜 ${today.replace(/-/g, '/')}` : '読み込み中…'}>
        <div className="segmented" role="group" aria-label="期間">
          {PERIODS.map((p) => <button key={p} className={days === p ? 'is-on' : ''} aria-pressed={days === p} onClick={() => setDays(p)}>{p}日</button>)}
        </div>
        <span className={`live ${!data ? 'live--idle' : error || data.pipeline.delayed ? 'live--warn' : ''}`} title="10秒ごとに自動更新">
          <span className="live__dot" />{!data ? '読み込み中' : error ? '更新できていません' : data.pipeline.delayed ? '集計が遅れています' : '集計は最新'}
          {updatedAt && <span className="muted">（{updatedAt.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', second: '2-digit' })} 更新）</span>}
        </span>
      </PageHeader>

      {error && <p className="error" role="alert">{error}</p>}
      {data?.pipeline.delayed && (
        <p className="error" role="status">
          売上の集計が遅れています（未集計 {data!.pipeline.pendingEvents} 件・最も古いもので {data!.pipeline.oldestPendingSeconds} 秒前）。下の売上は最新ではありません。
        </p>
      )}

      <div className="kpis">
        <Kpi icon="card" label="純売上" value={data && yen(data.kpi.netSales)} note={`直近${days}日・予約 − 取消`} />
        <Kpi icon="calendar" label="予約件数" value={data && data.kpi.bookings.toLocaleString('ja-JP')} note={`直近${days}日・予約日ベース`} />
        <Kpi icon="bed" label="稼働率" value={data && pct(data.kpi.occupancy)} note="今後30日・予約済み ÷ 全室" />
        <Kpi icon="size" label="平均単価（ADR）" value={data && yen(data.kpi.averageDailyRate)} note="今後30日・1室1泊" />
        <Kpi icon="view" label="RevPAR" value={data && yen(data.kpi.revPar)} note="今後30日・ADR × 稼働率" />
        <Kpi icon="back" label="キャンセル率" value={data && pct(data.kpi.cancelRate)} note={`直近${days}日の予約のうち`} />
      </div>

      <section className="panel">
        <div className="panel__head">
          <h2>日別の純売上</h2>
          <div className="segmented" role="group" aria-label="表示方法">
            <button className={!asTable ? 'is-on' : ''} aria-pressed={!asTable} onClick={() => setAsTable(false)}>グラフ</button>
            <button className={asTable ? 'is-on' : ''} aria-pressed={asTable} onClick={() => setAsTable(true)}>表</button>
          </div>
        </div>
        {!data ? <div className="chart-skeleton" /> : asTable ? <SalesTable rows={series} /> : <SalesChart rows={series} />}
      </section>

      <div className="panel-grid">
        <section className="panel">
          <div className="panel__head">
            <h2>本日の到着予定</h2>
            <Link href="/admin/reservations" className="panel__link">予約一覧へ<Icon name="arrow" size={14} /></Link>
          </div>
          {arrivals === null ? <div className="chart-skeleton chart-skeleton--short" /> : arrivals.length === 0 ? (
            <p className="muted">本日チェックインのご予約はありません。</p>
          ) : (
            <>
              <p className="panel__stat"><strong>{arrivals.length}</strong> 件（未チェックイン {waiting} 件）</p>
              <ul className="arrivals">
                {arrivals.slice(0, 6).map((a) => (
                  <li key={a.code}>
                    <span className="arrivals__name">{a.guestName} 様</span>
                    <span className="muted">{a.roomTypeName}・{a.nights}泊・{a.guests}名</span>
                    <span className={`badge ${a.status}`}>{a.status === 'checked_in' ? 'チェックイン済み' : '到着待ち'}</span>
                  </li>
                ))}
              </ul>
              {arrivals.length > 6 && <p className="muted">ほか {arrivals.length - 6} 件</p>}
            </>
          )}
        </section>

        <section className="panel">
          <div className="panel__head"><h2>タイムセールの販売状況</h2></div>
          {!data ? <div className="chart-skeleton chart-skeleton--short" /> : data.campaigns.length === 0 ? (
            <p className="muted">このホテルのタイムセールはありません。</p>
          ) : (
            <ul className="campaigns">
              {data.campaigns.map((c) => {
                const rate = c.quota ? c.sold / c.quota : 0;
                return (
                  <li key={c.code}>
                    <div className="campaigns__row"><span>{c.title}</span><span className="num"><strong>{c.sold}</strong> / {c.quota} 室</span></div>
                    <div className="meter" role="meter" aria-valuemin={0} aria-valuemax={c.quota} aria-valuenow={c.sold} aria-label={`${c.title} の販売数`}>
                      <div className="meter__bar" style={{ width: `${Math.min(100, rate * 100)}%` }} />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </>
  );
}

function Kpi({ icon, label, value, note }: { icon: Parameters<typeof Icon>[0]['name']; label: string; value: string | null | undefined; note: string }) {
  return (
    <div className="kpi">
      <div className="kpi__label"><Icon name={icon} size={16} />{label}</div>
      <div className="kpi__value">{value ?? <span className="kpi__skeleton" />}</div>
      <div className="kpi__note">{note}</div>
    </div>
  );
}

function SalesTable({ rows }: { rows: Daily[] }) {
  return (
    <div className="scroll">
      <table>
        <thead><tr><th>日付</th><th className="num">予約</th><th className="num">取消</th><th className="num">純売上</th><th className="num">予約件数</th><th className="num">取消件数</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.date}><td>{r.date.replace(/-/g, '/')}</td><td className="num">{yen(r.gross)}</td><td className="num">{yen(r.refunds)}</td><td className="num">{yen(r.net)}</td><td className="num">{r.bookings}</td><td className="num">{r.cancels}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// 1系列の棒グラフ（凡例なし＝見出しが系列名）。細い棒・先端だけ角丸・基線から伸ばす・目盛は控えめ・棒ごとにホバー
function SalesChart({ rows }: { rows: Daily[] }) {
  const [hover, setHover] = useState<number | null>(null);
  // 描く幅を実際の表示幅に合わせる（縮小表示にすると、スマホで目盛の文字が読めないほど小さくなる）
  const box = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(960);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setW(Math.max(280, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const H = W < 600 ? 220 : 260, L = 64, R = 12, T = 16, B = 28;
  const labelEvery = Math.ceil(rows.length / Math.max(2, Math.floor((W - L - R) / 64)));
  const max = Math.max(0, ...rows.map((r) => r.net));
  const min = Math.min(0, ...rows.map((r) => r.net));
  const step = niceStep((max - min) / 4 || 10000);
  const top = Math.ceil(max / step) * step || step;
  const bottom = Math.floor(min / step) * step;
  const y = (v: number) => T + ((top - v) / (top - bottom)) * (H - T - B);
  const slot = (W - L - R) / rows.length;
  const bw = Math.max(4, Math.min(24, slot - 4)); // 隣の棒と2px以上あける
  const ticks: number[] = [];
  for (let v = bottom; v <= top + 1e-9; v += step) ticks.push(v);
  const h = hover !== null ? rows[hover] : null;
  const tipX = hover !== null ? ((L + hover * slot + slot / 2) / W) * 100 : 0;

  return (
    <div className="chart" ref={box}>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label="日別の純売上の棒グラフ" onMouseLeave={() => setHover(null)}>
        {ticks.map((v) => (
          <g key={v}>
            <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke="var(--grid)" strokeWidth={1} />
            <text x={L - 10} y={y(v)} textAnchor="end" dominantBaseline="middle" fontSize={12} fill="var(--text-3)">{compactYen(v)}</text>
          </g>
        ))}
        {rows.map((r, i) => {
          const x = L + i * slot + (slot - bw) / 2;
          const y0 = y(0), y1 = y(r.net);
          const hgt = Math.abs(y0 - y1);
          return (
            <g key={r.date} onMouseEnter={() => setHover(i)}>
              <rect x={L + i * slot} y={T} width={slot} height={H - T - B} fill={hover === i ? 'var(--surface-2)' : 'transparent'} />
              {hgt > 0 && <path d={barPath(x, Math.min(y0, y1), bw, hgt, r.net >= 0)} fill="var(--series-1)" opacity={hover === null || hover === i ? 1 : 0.5} />}
              {(i % labelEvery === 0 || (i === rows.length - 1 && i % labelEvery >= labelEvery / 2)) && (
                <text x={L + i * slot + slot / 2} y={H - 8} textAnchor="middle" fontSize={12} fill="var(--text-3)">{r.date.slice(5).replace('-', '/')}</text>
              )}
            </g>
          );
        })}
        <line x1={L} x2={W - R} y1={y(0)} y2={y(0)} stroke="var(--text-3)" strokeWidth={1} />
      </svg>
      {h && (
        <div className="chart__tip" style={{ left: `${tipX}%` }}>
          <strong>{h.date.replace(/-/g, '/')}</strong>
          <span>純売上 {yen(h.net)}</span>
          <span className="muted">予約 {yen(h.gross)}・取消 {yen(h.refunds)}</span>
          <span className="muted">{h.bookings}件の予約・{h.cancels}件の取消</span>
        </div>
      )}
    </div>
  );
}

// 基線側は角を立て、先端側だけ4pxの角丸
function barPath(x: number, yTop: number, w: number, h: number, up: boolean): string {
  const r = Math.min(4, w / 2, h);
  if (up) {
    return `M${x},${yTop + h} V${yTop + r} Q${x},${yTop} ${x + r},${yTop} H${x + w - r} Q${x + w},${yTop} ${x + w},${yTop + r} V${yTop + h} Z`;
  }
  return `M${x},${yTop} V${yTop + h - r} Q${x},${yTop + h} ${x + r},${yTop + h} H${x + w - r} Q${x + w},${yTop + h} ${x + w},${yTop + h - r} V${yTop} Z`;
}

function niceStep(raw: number): number {
  const p = 10 ** Math.floor(Math.log10(raw));
  const n = raw / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
}

function compactYen(v: number): string {
  if (Math.abs(v) >= 10_000) return `${(v / 10_000).toLocaleString('ja-JP', { maximumFractionDigits: 1 })}万`;
  return v.toLocaleString('ja-JP');
}
