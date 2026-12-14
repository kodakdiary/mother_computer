CREATE TABLE IF NOT EXISTS presentation_team_chunks (
  show_id TEXT NOT NULL,
  chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
  teams_json_part TEXT NOT NULL,
  PRIMARY KEY (show_id, chunk_index)
);
