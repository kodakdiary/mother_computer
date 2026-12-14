// お気に入り（ブラウザに保存。会員機能は段階3なので、サーバーには送らない）。
// 保存できない環境（プライベートモード等）でも画面は動くようにする
import { useEffect, useState } from 'react';

const KEY = 'tp-favorites';
const EVENT = 'tp-favorites-change';
export const FAV_MAX = 100;

function read(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, FAV_MAX) : [];
  } catch {
    return [];
  }
}
function write(list: string[]) {
  try { localStorage.setItem(KEY, JSON.stringify(list)); } catch { /* 保存できなくても画面は続ける */ }
  dispatchEvent(new Event(EVENT));
}

export function useFavorites() {
  const [list, setList] = useState<string[]>(read);
  useEffect(() => {
    const on = () => setList(read());
    addEventListener(EVENT, on);
    addEventListener('storage', on); // 別のタブで変えたときも合わせる
    return () => { removeEventListener(EVENT, on); removeEventListener('storage', on); };
  }, []);
  return {
    list,
    has: (code: string) => list.includes(code),
    // 描画時点の list ではなく保存済みの最新から計算する（続けて押しても前の操作を打ち消さない）。
    // 上限を超える追加はしない（黙って古いものを消さない）。追加できなかったら false
    toggle: (code: string): boolean => {
      const cur = read();
      if (cur.includes(code)) { write(cur.filter((c) => c !== code)); return true; }
      if (cur.length >= FAV_MAX) return false;
      write([code, ...cur]);
      return true;
    },
  };
}
