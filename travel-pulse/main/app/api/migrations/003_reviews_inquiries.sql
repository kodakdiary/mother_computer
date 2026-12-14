-- 段階2（2026-11-28）：口コミの投稿・お問い合わせ。新しい表を足すだけで、既存の表は変えない

-- 口コミ。1つの予約につき1件（UNIQUE）。チェックイン済みの予約だけが書ける（アプリ側で確認）
CREATE TABLE reviews (
  id              bigserial PRIMARY KEY,
  hotel_id        int    NOT NULL REFERENCES hotels(id),
  reservation_id  bigint NOT NULL UNIQUE REFERENCES reservations(id),
  score           int    NOT NULL CHECK (score BETWEEN 1 AND 10),
  -- 項目別（清潔さ・立地・スタッフ・設備・快適さ・コスパ）。それぞれ 1〜10
  cleanliness     int    NOT NULL CHECK (cleanliness BETWEEN 1 AND 10),
  location        int    NOT NULL CHECK (location BETWEEN 1 AND 10),
  staff           int    NOT NULL CHECK (staff BETWEEN 1 AND 10),
  facilities      int    NOT NULL CHECK (facilities BETWEEN 1 AND 10),
  comfort         int    NOT NULL CHECK (comfort BETWEEN 1 AND 10),
  value           int    NOT NULL CHECK (value BETWEEN 1 AND 10),
  traveler_type   text   NOT NULL CHECK (traveler_type IN ('solo', 'couple', 'family', 'friends', 'business')),
  title           text   NOT NULL CHECK (char_length(title) BETWEEN 1 AND 60),
  good            text   NOT NULL CHECK (char_length(good) BETWEEN 1 AND 1000),
  bad             text   CHECK (bad IS NULL OR char_length(bad) BETWEEN 1 AND 1000),
  -- 表示名はイニシャルだけ（氏名をそのまま出さない）
  display_name    text   NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 20),
  hidden          boolean NOT NULL DEFAULT false,
  hidden_at       timestamptz,
  reply           text   CHECK (reply IS NULL OR char_length(reply) BETWEEN 1 AND 1000),
  replied_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX reviews_hotel_created ON reviews (hotel_id, created_at DESC);

-- お問い合わせ。受付番号（code）をお客様に表示する。メールは送らない
CREATE TABLE inquiries (
  id                bigserial PRIMARY KEY,
  code              text NOT NULL UNIQUE,
  category          text NOT NULL CHECK (category IN ('reservation', 'cancel', 'facility', 'payment', 'other')),
  name              text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  email             text NOT NULL CHECK (char_length(email) BETWEEN 3 AND 200),
  reservation_code  text CHECK (reservation_code IS NULL OR char_length(reservation_code) BETWEEN 1 AND 20),
  hotel_id          int REFERENCES hotels(id),
  body              text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  status            text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  note              text CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 1000),
  closed_at         timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX inquiries_status_created ON inquiries (status, created_at DESC);
