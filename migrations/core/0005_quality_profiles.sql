CREATE TABLE quality_profiles (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  media_type TEXT NOT NULL CHECK (media_type IN ('movies', 'tv')),
  qualities TEXT NOT NULL DEFAULT '[]',
  codec_preference TEXT NOT NULL DEFAULT '[]',
  hdr_preference TEXT NOT NULL DEFAULT '[]',
  languages TEXT NOT NULL DEFAULT '[]',
  cutoff INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_quality_profiles_media_type ON quality_profiles(media_type);

CREATE TABLE blocklist (
  id INTEGER PRIMARY KEY,
  item_id INTEGER REFERENCES items(id),
  release_title TEXT NOT NULL,
  indexer_id INTEGER REFERENCES indexers(id),
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE INDEX idx_blocklist_item_id ON blocklist(item_id);
CREATE INDEX idx_blocklist_indexer_id ON blocklist(indexer_id);

ALTER TABLE items ADD COLUMN quality_profile_id INTEGER REFERENCES quality_profiles(id);

CREATE INDEX idx_items_quality_profile_id ON items(quality_profile_id);

-- Default profiles (seeded idempotently).
INSERT OR IGNORE INTO quality_profiles (id, name, media_type, qualities, codec_preference, hdr_preference, languages, cutoff, created_at)
VALUES (
  1,
  'TV Standard',
  'tv',
  '[{"resolution":"1080p","source":"BluRay"},{"resolution":"1080p","source":"WEB-DL"},{"resolution":"720p","source":"BluRay"},{"resolution":"720p","source":"WEB-DL"}]',
  '["HEVC","H.264"]',
  '["Dolby Vision","HDR10","HDR"]',
  '[]',
  1,
  datetime('now')
);

INSERT OR IGNORE INTO quality_profiles (id, name, media_type, qualities, codec_preference, hdr_preference, languages, cutoff, created_at)
VALUES (
  2,
  'Movie Standard',
  'movies',
  '[{"resolution":"2160p","source":"BluRay"},{"resolution":"2160p","source":"WEB-DL"},{"resolution":"1080p","source":"BluRay"},{"resolution":"1080p","source":"WEB-DL"}]',
  '["HEVC","H.264"]',
  '["Dolby Vision","HDR10+","HDR10","HDR"]',
  '[]',
  3,
  datetime('now')
);
