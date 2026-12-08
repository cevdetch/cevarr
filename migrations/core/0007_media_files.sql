CREATE TABLE media_files (
  id INTEGER PRIMARY KEY,
  item_id INTEGER NOT NULL REFERENCES items(id),
  path TEXT UNIQUE NOT NULL,
  relative_path TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  quality TEXT,
  codec TEXT,
  hdr TEXT,
  language TEXT,
  release_group TEXT,
  source_download_id INTEGER REFERENCES downloads(id),
  imported_at TEXT NOT NULL
);

CREATE INDEX idx_media_files_item_id ON media_files(item_id);
CREATE INDEX idx_media_files_source_download ON media_files(source_download_id);

CREATE TABLE episode_files (
  media_file_id INTEGER NOT NULL REFERENCES media_files(id),
  episode_id INTEGER NOT NULL REFERENCES episodes(id),
  PRIMARY KEY(media_file_id, episode_id)
);

CREATE INDEX idx_episode_files_episode_id ON episode_files(episode_id);
