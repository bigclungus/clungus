export const dreamSchema = `
CREATE TABLE IF NOT EXISTS clungus_dream_reviews (
  room_id text NOT NULL REFERENCES clungus_rooms,
  window_end timestamptz NOT NULL,
  through_seq integer NOT NULL,
  result jsonb NOT NULL,
  PRIMARY KEY (room_id, window_end)
);
CREATE INDEX IF NOT EXISTS clungus_events_room_time ON clungus_events(room_id,created_at,seq);
CREATE TABLE IF NOT EXISTS clungus_dreams (
  room_id text NOT NULL REFERENCES clungus_rooms,
  window_end timestamptz NOT NULL,
  kind text NOT NULL CHECK (kind IN ('memory','persona','follow_up','research','fix')),
  anchor_seq integer NOT NULL,
  citations integer[] NOT NULL,
  body text NOT NULL,
  anchor_quote text,
  retired_at timestamptz,
  PRIMARY KEY (room_id, kind, anchor_seq),
  FOREIGN KEY (room_id,anchor_seq) REFERENCES clungus_events(room_id,seq)
);
ALTER TABLE clungus_dreams ADD COLUMN IF NOT EXISTS retired_at timestamptz;
ALTER TABLE clungus_dreams ADD COLUMN IF NOT EXISTS anchor_quote text;
CREATE INDEX IF NOT EXISTS clungus_dreams_recent ON clungus_dreams(room_id, window_end DESC);
CREATE UNIQUE INDEX IF NOT EXISTS clungus_dream_action ON clungus_dreams(room_id,anchor_seq)
  WHERE kind IN ('follow_up','research','fix');
`
