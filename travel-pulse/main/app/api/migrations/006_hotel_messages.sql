-- 掲載施設から予約サイト（本部）への連絡（12/10）。表を足すだけで、既存の表は変えない。
-- 施設（事業者）は管理画面から自社の施設として送り、本部は受信箱で読んで対応済みにする。メールは送らない
CREATE TABLE hotel_messages (
  id          bigserial PRIMARY KEY,
  hotel_id    int  NOT NULL REFERENCES hotels(id),
  sender      text NOT NULL CHECK (char_length(sender) BETWEEN 1 AND 60),   -- 送った人・部署（例：フロント 山田）
  subject     text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 100),
  body        text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  note        text CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 1000), -- 本部の対応メモ（施設にも見える）
  closed_at   timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX hotel_messages_status_created ON hotel_messages (status, created_at DESC);
CREATE INDEX hotel_messages_hotel ON hotel_messages (hotel_id);
