-- Resumable multipart uploads for large app media (#716).
--
-- One row per write, keyed by the client's own write id so a retry after a lost
-- response finds the same upload instead of making a second one. Rows are scoped
-- (app, user): another user's write id is simply not found.
--
-- counts_quota = 1 while the upload reserves one of the caller's 1,000 file slots
-- (a NEW key in a counted namespace). The reservation is a conditional INSERT, so
-- two uploads racing for the last slot cannot both take it. It ends when the upload
-- completes (the object then counts in R2), is aborted, or expires.
CREATE TABLE IF NOT EXISTS storage_multipart_uploads (
  app_id       TEXT    NOT NULL,
  user_id      TEXT    NOT NULL,
  write_id     TEXT    NOT NULL,
  scope        TEXT    NOT NULL,             -- 'private' | 'userpub' | 'public'
  storage_key  TEXT    NOT NULL,
  returned_key TEXT    NOT NULL,
  quota_prefix TEXT,
  counts_quota INTEGER NOT NULL DEFAULT 0,
  r2_upload_id TEXT    NOT NULL,
  content_type TEXT    NOT NULL,
  size         INTEGER NOT NULL,
  part_size    INTEGER NOT NULL,
  state        TEXT    NOT NULL DEFAULT 'open',  -- 'open' | 'completed' | 'aborted'
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  completed_at INTEGER,
  PRIMARY KEY (app_id, user_id, write_id)
);
CREATE INDEX IF NOT EXISTS idx_storage_multipart_quota ON storage_multipart_uploads (quota_prefix, state, counts_quota, expires_at);
CREATE INDEX IF NOT EXISTS idx_storage_multipart_expiry ON storage_multipart_uploads (state, expires_at);

CREATE TABLE IF NOT EXISTS storage_multipart_parts (
  app_id      TEXT    NOT NULL,
  user_id     TEXT    NOT NULL,
  write_id    TEXT    NOT NULL,
  part_number INTEGER NOT NULL,
  etag        TEXT    NOT NULL,
  size        INTEGER NOT NULL,
  PRIMARY KEY (app_id, user_id, write_id, part_number)
);
