-- Subtitle files Cevarr wrote, what it knows about each library file, and what
-- is still missing.
CREATE TABLE subtitle_files (
  id INTEGER PRIMARY KEY,
  media_file_id INTEGER REFERENCES media_files(id) ON DELETE SET NULL,
  video_path TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  language TEXT NOT NULL,
  variant TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_file_id TEXT NOT NULL,
  release_name TEXT NOT NULL,
  match TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX subtitle_files_video_path ON subtitle_files(video_path);
CREATE INDEX subtitle_files_media_file ON subtitle_files(media_file_id);

-- Valid only while the video's size and modification time match.
CREATE TABLE subtitle_probes (
  media_file_id INTEGER PRIMARY KEY REFERENCES media_files(id) ON DELETE CASCADE,
  size INTEGER NOT NULL,
  mtime_ms INTEGER NOT NULL,
  -- JSON list of embedded tracks; NULL when the container cannot be read.
  tracks TEXT,
  moviehash TEXT
);

-- One row per missing language of a file.
CREATE TABLE subtitle_searches (
  media_file_id INTEGER NOT NULL REFERENCES media_files(id) ON DELETE CASCADE,
  language TEXT NOT NULL,
  variant TEXT NOT NULL,
  first_missed_at TEXT,
  last_searched_at TEXT,
  PRIMARY KEY (media_file_id, language, variant)
);

-- When a run last tried a file, and until when runs leave it alone.
CREATE TABLE subtitle_attempts (
  media_file_id INTEGER PRIMARY KEY REFERENCES media_files(id) ON DELETE CASCADE,
  last_attempt_at TEXT NOT NULL,
  wait_until TEXT
);

CREATE TABLE subtitle_blocklist (
  provider TEXT NOT NULL,
  provider_file_id TEXT NOT NULL,
  release_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (provider, provider_file_id)
);

CREATE TABLE subtitle_exclusions (
  item_id INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE
);

CREATE TABLE subtitle_history (
  id INTEGER PRIMARY KEY,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  media_file_id INTEGER REFERENCES media_files(id) ON DELETE SET NULL,
  event TEXT NOT NULL,
  language TEXT NOT NULL,
  variant TEXT NOT NULL,
  release_name TEXT NOT NULL,
  provider_file_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX subtitle_history_item ON subtitle_history(item_id);
CREATE INDEX subtitle_history_media_file ON subtitle_history(media_file_id);
