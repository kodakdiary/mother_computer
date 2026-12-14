import { useEffect, useState } from 'react';
import { api } from '../api';

export interface Hotel { code: string; name: string; city: string; roomTypes: { id: number; code: string; name: string; capacity: number }[] }

export interface AdminMe { role: 'hq' | 'partner'; operator: string | null; partnerPortal: boolean; hotels: string[] }

// 管理画面で触ってよいホテル（/api/admin/me）。本部は全部、事業者は自社の施設だけ（12/4 A 案）。
// 画面で絞るのは見やすさのため。触ってよいかは必ずサーバーが確かめる（他社のものは 404）
export function useAdminMe(): AdminMe | null | 'error' {
  const [me, setMe] = useState<AdminMe | null | 'error'>(null);
  useEffect(() => { api<AdminMe>('/api/admin/me', { admin: true }).then(setMe).catch(() => setMe('error')); }, []);
  return me;
}

// 読めなかったときは failed=true（黙って空のままにすると、画面が「読み込み中」のまま止まって見える）。
// 触ってよいホテルが読めないときも failed（絞らずに全ホテルを出さない）
export function useHotelsLoad(): { hotels: Hotel[]; failed: boolean } {
  const [state, setState] = useState<{ hotels: Hotel[]; failed: boolean }>({ hotels: [], failed: false });
  useEffect(() => {
    Promise.all([api<{ hotels: Hotel[] }>('/api/hotels'), api<AdminMe>('/api/admin/me', { admin: true })])
      .then(([r, me]) => { const ok = new Set(me.hotels); setState({ hotels: r.hotels.filter((h) => ok.has(h.code)), failed: false }); })
      .catch(() => setState({ hotels: [], failed: true }));
  }, []);
  return state;
}
export function useHotels(): Hotel[] {
  return useHotelsLoad().hotels;
}
