-- Further versions of a title, each kept beside the others. The item itself is
-- the first one: files and downloads without a version belong to it.
CREATE TABLE item_versions (
  id INTEGER PRIMARY KEY,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  name TEXT NOT NULL COLLATE NOCASE,
  quality_profile_id INTEGER REFERENCES quality_profiles(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  UNIQUE (item_id, name)
);

ALTER TABLE media_files ADD COLUMN version_id INTEGER REFERENCES item_versions(id);
ALTER TABLE downloads ADD COLUMN version_id INTEGER REFERENCES item_versions(id);

CREATE INDEX idx_media_files_version_id ON media_files(version_id);
CREATE INDEX idx_downloads_version_id ON downloads(version_id);
