-- Another library brings its own media type. SQLite cannot drop a CHECK, and
-- a table that rows refer to cannot be dropped, so those rows are kept aside.
CREATE TEMP TABLE kept_profile_formats AS SELECT * FROM quality_profile_formats;
CREATE TEMP TABLE kept_item_profiles AS
  SELECT id, quality_profile_id FROM items WHERE quality_profile_id IS NOT NULL;
DELETE FROM quality_profile_formats;
UPDATE items SET quality_profile_id = NULL;

CREATE TABLE quality_profiles_next (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  media_type TEXT NOT NULL,
  qualities TEXT NOT NULL DEFAULT '[]',
  codec_preference TEXT NOT NULL DEFAULT '[]',
  hdr_preference TEXT NOT NULL DEFAULT '[]',
  languages TEXT NOT NULL DEFAULT '[]',
  cutoff INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  quality_delays TEXT NOT NULL DEFAULT '[]'
);

INSERT INTO quality_profiles_next
  (id, name, media_type, qualities, codec_preference, hdr_preference, languages, cutoff, created_at, quality_delays)
SELECT id, name, media_type, qualities, codec_preference, hdr_preference, languages, cutoff, created_at, quality_delays
FROM quality_profiles;

DROP TABLE quality_profiles;
ALTER TABLE quality_profiles_next RENAME TO quality_profiles;
CREATE INDEX idx_quality_profiles_media_type ON quality_profiles(media_type);

INSERT INTO quality_profile_formats SELECT * FROM kept_profile_formats;
UPDATE items SET quality_profile_id = kept.quality_profile_id
FROM kept_item_profiles AS kept WHERE kept.id = items.id;
DROP TABLE kept_profile_formats;
DROP TABLE kept_item_profiles;

INSERT INTO quality_profiles (name, media_type, qualities, cutoff, quality_delays, created_at) VALUES
  ('Lossless, MP3 meanwhile', 'music', '[{"resolution":"FLAC","source":"16bit"},{"resolution":"FLAC","source":"24bit"},{"resolution":"MP3","source":"320"},{"resolution":"MP3","source":"V0"}]', 1, '[0,0,1440,1440]', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('Lossless', 'music', '[{"resolution":"FLAC","source":"16bit"},{"resolution":"FLAC","source":"24bit"}]', 1, '[0,0]', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('Hi-Res', 'music', '[{"resolution":"FLAC","source":"24bit"},{"resolution":"FLAC","source":"16bit"}]', 0, '[0,1440]', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('MP3', 'music', '[{"resolution":"MP3","source":"320"},{"resolution":"MP3","source":"V0"},{"resolution":"MP3","source":"256"}]', 2, '[0,0,0]', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
