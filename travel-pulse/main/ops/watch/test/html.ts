// 試験だけの道具：整った HTML（react-dom/server の出力や手書き）を、見張りが DOM から作るのと同じ簡単な木（src/page.ts の DomNode）にする。
// ブラウザの snapshotDom と同じく、script・style と、hidden・style の display:none の要素は入れない。運営専用
import type { DomNode } from '../src/page.ts';

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const decode = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, '&');

export function parseHtml(html: string): DomNode {
  const root: DomNode = { tag: 'body', cls: '', label: '', role: '', disabled: false, ariaDisabled: false, own: '', kids: [] };
  const stack: { n: DomNode; drop: boolean; count?: number }[] = [{ n: root, drop: false }];
  const re = /<!--[\s\S]*?-->|<!doctype[^>]*>|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)((?:\s+[^\s=>\/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/gi;
  for (const m of html.matchAll(re)) {
    const top = stack[stack.length - 1]!;
    if (m[5] !== undefined) { if (!top.drop) top.n.own += decode(m[5]); continue; }
    if (m[1] !== undefined) {
      const t = m[1].toLowerCase();
      for (let i = stack.length - 1; i > 0; i--) if (stack[i]!.n.tag === t) { stack.length = i; break; }
      continue;
    }
    if (m[2] === undefined) continue;
    const tag = m[2].toLowerCase();
    const attrs = new Map<string, string>();
    for (const a of (m[3] ?? '').matchAll(/([^\s=>\/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) attrs.set(a[1]!.toLowerCase(), decode(a[2] ?? a[3] ?? a[4] ?? ''));
    const n: DomNode = {
      tag, cls: attrs.get('class') ?? '', label: attrs.get('aria-label') ?? '', role: attrs.get('role') ?? '',
      disabled: attrs.has('disabled'), ariaDisabled: attrs.get('aria-disabled') === 'true', own: '', kids: [],
      ...(tag === 'a' && attrs.has('href') ? { href: attrs.get('href')! } : {}),
    };
    // 親の子の要素の中の番号（隠れた要素も数える＝ブラウザの children と同じ）
    const at = top.count = (top.count ?? -1) + 1;
    n.at = at;
    const drop = top.drop || ['script', 'style', 'svg'].includes(tag) || attrs.has('hidden') || /display\s*:\s*none/.test(attrs.get('style') ?? '');
    if (!drop) top.n.kids.push(n);
    if (!VOID.has(tag) && !m[4]) stack.push({ n, drop });
  }
  return root;
}
