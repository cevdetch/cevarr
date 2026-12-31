-- TMDB numbers movies and series apart, so the same (provider, provider_id) can exist
-- once per item type. Rebuild items without renaming the old table so child foreign keys
-- stay pointed at items under both legacy_alter_table = 0 and 1.
-- Callers (runMigrations) turn foreign_keys off outside the transaction and run
-- PRAGMA foreign_key_check before committing.
CREATE TABLE items_next (
  id INTEGER PRIMARY KEY,
  module TEXT NOT NULL,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  sort_title TEXT NOT NULL DEFAULT '',
  year INTEGER,
  overview TEXT NOT NULL DEFAULT '',
  poster_path TEXT NOT NULL DEFAULT '',
  provider TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  monitor INTEGER NOT NULL DEFAULT 1,
  root_folder_id INTEGER REFERENCES root_folders(id),
  folder_path TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'missing',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  quality_profile_id INTEGER REFERENCES quality_profiles(id),
  original_language TEXT,
  UNIQUE(provider, provider_id, type)
);

INSERT INTO items_next (
  id,
  module,
  type,
  title,
  sort_title,
  year,
  overview,
  poster_path,
  provider,
  provider_id,
  monitor,
  root_folder_id,
  folder_path,
  status,
  created_at,
  updated_at,
  quality_profile_id,
  original_language
)
SELECT
  id,
  module,
  type,
  title,
  sort_title,
  year,
  overview,
  poster_path,
  provider,
  provider_id,
  monitor,
  root_folder_id,
  folder_path,
  status,
  created_at,
  updated_at,
  quality_profile_id,
  original_language
FROM items;

DROP TABLE items;

ALTER TABLE items_next RENAME TO items;

CREATE INDEX idx_items_module_type ON items(module, type);
CREATE INDEX idx_items_status ON items(status);
CREATE INDEX idx_items_provider ON items(provider, provider_id);
CREATE INDEX idx_items_quality_profile_id ON items(quality_profile_id);
