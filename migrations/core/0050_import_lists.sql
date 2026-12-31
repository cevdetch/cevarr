CREATE TABLE IF NOT EXISTS import_lists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('tmdb_list', 'tmdb_collection')),
  external_id TEXT NOT NULL,
  module TEXT NOT NULL,
  root_folder_id INTEGER REFERENCES root_folders(id) ON DELETE SET NULL,
  quality_profile_id INTEGER REFERENCES quality_profiles(id) ON DELETE SET NULL,
  monitored INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  previewed_ids_json TEXT,
  previewed_at TEXT,
  last_synced_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(source, external_id, module)
);

CREATE INDEX IF NOT EXISTS idx_import_lists_module ON import_lists(module);
