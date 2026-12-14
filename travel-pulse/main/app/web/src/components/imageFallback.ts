// 写真が読み込めなかったとき（ファイルが無い・通信が切れた）に、壊れた画像の印ではなく代わりの絵を出す。
// 写真を出す部品は複数あるので、部品ごとに onError を付けず、ページ全体で1か所だけ受ける（読み込み失敗の error は
// 泡立たないので捕捉フェーズで受ける）。alt はそのまま残るので、読み上げは変わらない。
const PLACEHOLDER = `data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300">' +
    '<rect width="400" height="300" fill="#d9d6ce"/>' +
    '<path d="M110 220l70-90 50 60 35-40 65 70z" fill="#b9b5ab"/>' +
    '<circle cx="270" cy="105" r="22" fill="#b9b5ab"/>' +
    '</svg>',
)}`;

export function installImageFallback() {
  document.addEventListener('error', (e) => {
    const img = e.target;
    // 代わりの絵そのものが失敗したときだけ止める（繰り返さない）。印（data-fallback）で止めると、同じ img の src だけを
    // 替える写真ビューアで2枚目以降の失敗が素通りする（④敵対的レビュー）
    if (!(img instanceof HTMLImageElement) || img.getAttribute('src') === PLACEHOLDER) return;
    img.dataset.fallback = '1'; // 点検で数える印
    img.removeAttribute('srcset');
    img.src = PLACEHOLDER;
  }, true);
  // 同じ img で次の写真が正常に読めたら印を外す（写真ビューアで1枚失敗した後も印が残り、点検の数がずれた＝⑤敵対的レビュー）
  document.addEventListener('load', (e) => {
    const img = e.target;
    if (img instanceof HTMLImageElement && img.dataset.fallback && img.getAttribute('src') !== PLACEHOLDER) delete img.dataset.fallback;
  }, true);
}
