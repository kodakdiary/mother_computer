-- 敵対的レビュー（2026-11-26）の指摘対応

-- 同じ Idempotency-Key で中身が違う申し込みを見分ける（他人の予約が返る事故を防ぐ）
ALTER TABLE reservations ADD COLUMN idempotency_hash text;

-- outbox の送信は「確保してコミット → 送信 → 記録」に分ける。確保の期限が切れたら別の送信者が拾う
ALTER TABLE outbox ADD COLUMN claimed_until timestamptz;
