CREATE TABLE artists (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  name TEXT NOT NULL,
  sort_name TEXT NOT NULL DEFAULT '',
  disambiguation TEXT NOT NULL DEFAULT '',
  aliases TEXT NOT NULL DEFAULT '[]',
  -- 'none', or 'new' to want the albums that appear from now on
  follow TEXT NOT NULL DEFAULT 'none',
  quality_profile_id INTEGER REFERENCES quality_profiles(id) ON DELETE SET NULL,
  root_folder_id INTEGER REFERENCES root_folders(id) ON DELETE SET NULL,
  refreshed_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(provider, provider_id)
);

-- Everything an artist released; an album becomes an item once it is wanted.
CREATE TABLE artist_releases (
  id INTEGER PRIMARY KEY,
  artist_id INTEGER NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL,
  title TEXT NOT NULL,
  disambiguation TEXT NOT NULL DEFAULT '',
  primary_type TEXT,
  secondary_types TEXT NOT NULL DEFAULT '[]',
  release_date TEXT,
  UNIQUE(artist_id, provider_id)
);

CREATE TABLE albums (
  item_id INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  artist_id INTEGER NOT NULL REFERENCES artists(id),
  artist_credit TEXT NOT NULL,
  artist_ids TEXT NOT NULL DEFAULT '[]',
  primary_type TEXT,
  secondary_types TEXT NOT NULL DEFAULT '[]',
  release_date TEXT,
  edition_id TEXT,
  edition_label TEXT NOT NULL DEFAULT '',
  edition_pinned INTEGER NOT NULL DEFAULT 0,
  edition_years TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX idx_albums_artist_id ON albums(artist_id);

-- The tracks of the chosen edition.
CREATE TABLE album_tracks (
  id INTEGER PRIMARY KEY,
  item_id INTEGER NOT NULL REFERENCES albums(item_id) ON DELETE CASCADE,
  disc INTEGER NOT NULL,
  position INTEGER NOT NULL,
  title TEXT NOT NULL,
  artist_credit TEXT NOT NULL DEFAULT '',
  length_ms INTEGER,
  recording_id TEXT NOT NULL,
  track_id TEXT NOT NULL,
  UNIQUE(item_id, disc, position)
);

CREATE TABLE track_files (
  media_file_id INTEGER NOT NULL REFERENCES media_files(id) ON DELETE CASCADE,
  track_id INTEGER NOT NULL REFERENCES album_tracks(id) ON DELETE CASCADE,
  PRIMARY KEY(media_file_id, track_id)
);

CREATE INDEX idx_track_files_track_id ON track_files(track_id);
