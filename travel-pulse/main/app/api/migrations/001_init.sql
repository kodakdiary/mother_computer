-- TRAVEL-PULSE 初期スキーマ
-- 不変条件は可能な限り DB の制約でも守る（アプリのバグがあっても数字が嘘にならないように）

CREATE TABLE hotels (
  id          serial PRIMARY KEY,
  code        text NOT NULL UNIQUE,
  name        text NOT NULL,
  city        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE room_types (
  id             serial PRIMARY KEY,
  hotel_id       int  NOT NULL REFERENCES hotels(id),
  code           text NOT NULL,
  name           text NOT NULL,
  capacity       int  NOT NULL CHECK (capacity > 0),
  base_price     int  NOT NULL CHECK (base_price >= 0),
  weekend_price  int  NOT NULL CHECK (weekend_price >= 0),
  default_rooms  int  NOT NULL CHECK (default_rooms >= 0),
  UNIQUE (hotel_id, code)
);

-- 部屋タイプ×宿泊日の在庫と料金。booked <= total を DB が保証する（不変条件1）
CREATE TABLE inventory (
  room_type_id  int  NOT NULL REFERENCES room_types(id),
  stay_date     date NOT NULL,
  total         int  NOT NULL CHECK (total >= 0),
  booked        int  NOT NULL DEFAULT 0 CHECK (booked >= 0),
  price         int  NOT NULL CHECK (price >= 0),
  PRIMARY KEY (room_type_id, stay_date),
  CONSTRAINT inventory_not_overbooked CHECK (booked <= total)
);

-- タイムセール（1泊限定・上限 quota）。sold <= quota を DB が保証する（不変条件2）
CREATE TABLE campaigns (
  id            serial PRIMARY KEY,
  code          text NOT NULL UNIQUE,
  title         text NOT NULL,
  room_type_id  int  NOT NULL REFERENCES room_types(id),
  stay_date     date NOT NULL,
  price         int  NOT NULL CHECK (price >= 0),
  quota         int  NOT NULL CHECK (quota > 0),
  sold          int  NOT NULL DEFAULT 0 CHECK (sold >= 0),
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  CONSTRAINT campaign_not_oversold CHECK (sold <= quota),
  CONSTRAINT campaign_period CHECK (starts_at < ends_at)
);

CREATE TABLE reservations (
  id               bigserial PRIMARY KEY,
  code             text NOT NULL UNIQUE,
  hotel_id         int  NOT NULL REFERENCES hotels(id),
  room_type_id     int  NOT NULL REFERENCES room_types(id),
  campaign_id      int  REFERENCES campaigns(id),
  check_in         date NOT NULL,
  check_out        date NOT NULL,
  nights           int  NOT NULL CHECK (nights > 0),
  guests           int  NOT NULL CHECK (guests > 0),
  guest_name       text NOT NULL,
  email            text NOT NULL,
  phone            text NOT NULL,
  total_amount     int  NOT NULL CHECK (total_amount >= 0),
  status           text NOT NULL CHECK (status IN ('confirmed', 'checked_in', 'cancelled')),
  idempotency_key  text UNIQUE,
  created_at       timestamptz NOT NULL DEFAULT now(),
  cancelled_at     timestamptz,
  CONSTRAINT stay_range CHECK (check_out > check_in)
);
CREATE INDEX reservations_hotel_checkin ON reservations (hotel_id, check_in);
CREATE INDEX reservations_created ON reservations (created_at);

-- 疑似決済。売上＝charge − refund（不変条件3）
CREATE TABLE payments (
  id              bigserial PRIMARY KEY,
  reservation_id  bigint NOT NULL REFERENCES reservations(id),
  kind            text   NOT NULL CHECK (kind IN ('charge', 'refund')),
  amount          int    NOT NULL CHECK (amount >= 0),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payments_created ON payments (created_at);
-- 1予約につき返金は1回まで
CREATE UNIQUE INDEX payments_one_refund ON payments (reservation_id) WHERE kind = 'refund';

-- 予約イベントを同じトランザクションで記録し、コミット後にキューへ送る（送れなくても消えない）
CREATE TABLE outbox (
  id          bigserial PRIMARY KEY,
  type        text  NOT NULL,
  payload     jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  sent_at     timestamptz
);
CREATE INDEX outbox_unsent ON outbox (id) WHERE sent_at IS NULL;

-- worker が集計する日次売上（ダッシュボード用）。決済表から再計算できる派生データ
CREATE TABLE daily_sales (
  hotel_id     int  NOT NULL REFERENCES hotels(id),
  sales_date   date NOT NULL,
  gross        bigint NOT NULL DEFAULT 0,
  refunds      bigint NOT NULL DEFAULT 0,
  bookings     int  NOT NULL DEFAULT 0,
  cancels      int  NOT NULL DEFAULT 0,
  PRIMARY KEY (hotel_id, sales_date)
);

-- worker の二重処理防止（SQS は同じメッセージを2回届けることがある）
CREATE TABLE processed_events (
  outbox_id     bigint PRIMARY KEY,
  processed_at  timestamptz NOT NULL DEFAULT now()
);
