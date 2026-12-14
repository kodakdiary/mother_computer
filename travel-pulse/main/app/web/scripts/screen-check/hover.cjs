// マウスを乗せた状態で、文字（またはアイコン）と背景の見やすさ（コントラスト比）を測る。
// 共通のボタン装飾が部品の見た目を上書きして「乗せると濃紺になり文字が読めない」崩れを見つけるため（段階2で実際に起きた）。
// 背景が透明なら親をたどって実際に見えている背景色を使う。基準は WCAG：文字 4.5、アイコン 3。
async function hoverContrast(p, locator, min = 4.5) {
  await locator.hover();
  await p.waitForTimeout(250); // 色の切り替えアニメーション（0.15秒）を待つ
  return locator.evaluate((el) => {
    // rgb(255, 0, 0) / rgba(...) のほか、color-mix() の結果は color(srgb 0.9 0.9 0.9 / a) の 0〜1 表記で返るので揃える
    const rgb = (s) => {
      const n = (s.match(/[\d.]+/g) || []).map(Number);
      return s.startsWith('color(srgb') ? [n[0] * 255, n[1] * 255, n[2] * 255, ...(n.length > 3 ? [n[3]] : [])] : n;
    };
    const lum = ([r, g, b]) => {
      const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    let bg = null;
    for (let n = el; n; n = n.parentElement) {
      const c = rgb(getComputedStyle(n).backgroundColor);
      if (c.length >= 3 && (c.length < 4 || c[3] > 0.5)) { bg = c; break; }
    }
    bg = bg || [255, 255, 255];
    const fg = rgb(getComputedStyle(el).color);
    const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    return Math.round(((a + 0.05) / (b + 0.05)) * 10) / 10;
  });
}

// 不足があれば problems に1行足す
async function checkHover(p, problems, locator, label, min = 4.5) {
  const ratio = await hoverContrast(p, locator, min);
  if (ratio < min) problems.push(`${label}：マウスを乗せると文字が読みにくい（コントラスト ${ratio}、基準 ${min}）`);
}

module.exports = { hoverContrast, checkHover };
