-- タイムセール（期間を決めて行う催し）。対象の部屋・価格・室数は campaigns に持ち、sale_id で催しにまとめる。
-- 足すだけ（前の版のアプリもそのまま動く）
CREATE TABLE time_sales (
  id         serial PRIMARY KEY,
  code       text NOT NULL UNIQUE,
  title      text NOT NULL,
  starts_at  timestamp NOT NULL,   -- 開始（日本時間）
  ends_at    timestamp NOT NULL,   -- 終了（日本時間。この時刻は含まない）
  CONSTRAINT time_sale_period CHECK (starts_at < ends_at)
);
ALTER TABLE campaigns ADD COLUMN sale_id integer REFERENCES time_sales(id);
CREATE INDEX campaigns_sale_id_idx ON campaigns (sale_id);
