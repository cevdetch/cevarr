-- Unused downloads hidden from /queue/unused until shown again.
CREATE TABLE kept_unused_downloads (
  entry_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('client', 'leftover')),
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  client_id INTEGER REFERENCES download_clients(id) ON DELETE CASCADE,
  external_id TEXT,
  kept_at TEXT NOT NULL
);
