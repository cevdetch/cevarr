CREATE TABLE indexers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  api_key TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 0,
  media_scope TEXT NOT NULL DEFAULT 'both',
  rate_limit_ms INTEGER NOT NULL DEFAULT 1000,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_tested_at TEXT,
  last_test_ok INTEGER,
  categories TEXT NOT NULL DEFAULT '[]',
  search_modes TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_indexers_enabled ON indexers(enabled);
CREATE INDEX idx_indexers_media_scope ON indexers(media_scope);
