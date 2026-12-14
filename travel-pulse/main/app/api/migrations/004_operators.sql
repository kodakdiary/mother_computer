-- 予約プラットフォーム化（12/4）：宿泊事業者（掲載ホテルの運営会社）と、ホテルの持ち主。
-- 足すだけ（前の版のアプリもそのまま動く）。事業者の数はデータで持ち、コードに書かない
CREATE TABLE operators (
  id               serial PRIMARY KEY,
  code             text NOT NULL UNIQUE,
  name             text NOT NULL,          -- 運営会社名（架空）
  brand            text NOT NULL,          -- ブランド名
  segment          text NOT NULL,          -- 事業の種類（大手ビジネスホテル等）
  commission_rate  numeric(5,4) NOT NULL CHECK (commission_rate >= 0 AND commission_rate < 1), -- 予約手数料率（運営会社の取り分）
  profile          text NOT NULL DEFAULT '', -- 事業の特徴（1行）
  created_at       timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE hotels ADD COLUMN operator_id integer REFERENCES operators(id);
CREATE INDEX hotels_operator_id_idx ON hotels (operator_id);
