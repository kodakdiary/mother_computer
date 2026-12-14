// ロゴ（記号＋文字）。画像ファイルを使わず SVG で描く（明暗どちらでも文字色に追従）
import { Link } from './router';

export function BrandMark({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" className="brand-mark">
      <rect x="1" y="1" width="30" height="30" rx="8" fill="var(--brand)" />
      {/* アーチ（宿の入口）と、旅の動きの線 */}
      <path d="M9 24V15a7 7 0 0 1 14 0v9" fill="none" stroke="var(--brand-ink)" strokeWidth="2" strokeLinecap="round" />
      <path d="M7 19h5l2-4 3 7 2-3h6" fill="none" stroke="var(--gold)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function Brand({ href, sub }: { href: string; sub?: string }) {
  return (
    <Link href={href} className="brand" aria-label="MothCom Travel.com トップへ">
      <BrandMark />
      <span className="brand-text">MothCom Travel.com</span>
      {sub && <span className="brand-sub">{sub}</span>}
    </Link>
  );
}
