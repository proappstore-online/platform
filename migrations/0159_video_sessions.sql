-- Platform video (#712): Cloudflare Realtime SFU behind the rooms gate.
--
-- app_room_rules.publish: the optional `publish` action of a `rooms` rule. A user
-- may publish video into a room under the rule only when this registered query
-- returns a row for them; NULL means nobody may publish.
ALTER TABLE app_room_rules ADD COLUMN publish TEXT;

-- app_video_sessions: every SFU session the platform created, bound to the
-- (app, room, user) it was admitted for. The SFU's session id is the only handle
-- a client holds, so every proxied call checks it against this row. `role` is
-- 'publish' or 'subscribe'; `closed_at` is set on leave.
CREATE TABLE IF NOT EXISTS app_video_sessions (
  session_id TEXT    PRIMARY KEY,
  app_id     TEXT    NOT NULL,
  room_id    TEXT    NOT NULL,
  user_id    TEXT    NOT NULL,
  role       TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  closed_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_app_video_sessions_room ON app_video_sessions (app_id, room_id, role, closed_at);
