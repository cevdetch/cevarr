-- Expand import_lists.source CHECK to include public Trakt lists and watchlists.

CREATE TABLE import_lists_next (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('tmdb_list', 'tmdb_collection', 'trakt_list', 'trakt_watchlist')),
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

INSERT INTO import_lists_next (
  id, name, source, external_id, module, root_folder_id, quality_profile_id,
  monitored, enabled, previewed_ids_json, previewed_at, last_synced_at, created_at, updated_at
)
SELECT
  id, name, source, external_id, module, root_folder_id, quality_profile_id,
  monitored, enabled, previewed_ids_json, previewed_at, last_synced_at, created_at, updated_at
FROM import_lists;

DROP TABLE import_lists;
ALTER TABLE import_lists_next RENAME TO import_lists;
CREATE INDEX idx_import_lists_module ON import_lists(module);
