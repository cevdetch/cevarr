CREATE TABLE IF NOT EXISTS list_exclusions (
  provider TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  excluded_at TEXT NOT NULL,
  PRIMARY KEY (provider, provider_id, type)
);

CREATE TABLE IF NOT EXISTS list_additions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  list_id INTEGER REFERENCES import_lists(id) ON DELETE SET NULL,
  provider_id TEXT NOT NULL,
  is_first_run INTEGER NOT NULL DEFAULT 0,
  added_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_list_additions_added_at ON list_additions(added_at);
