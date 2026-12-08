CREATE TABLE metadata_cache (
  key TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);

CREATE INDEX idx_metadata_cache_fetched_at ON metadata_cache(fetched_at);

CREATE TABLE root_folders (
  id INTEGER PRIMARY KEY,
  module TEXT NOT NULL,
  path TEXT UNIQUE NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE items (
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
  UNIQUE(provider, provider_id)
);

CREATE TABLE movies (
  item_id INTEGER PRIMARY KEY REFERENCES items(id),
  runtime INTEGER,
  release_date TEXT,
  studio TEXT NOT NULL DEFAULT '',
  certification TEXT NOT NULL DEFAULT ''
);

CREATE TABLE series (
  item_id INTEGER PRIMARY KEY REFERENCES items(id),
  network TEXT NOT NULL DEFAULT '',
  first_air_date TEXT,
  status TEXT NOT NULL DEFAULT ''
);

CREATE TABLE seasons (
  id INTEGER PRIMARY KEY,
  series_id INTEGER NOT NULL REFERENCES series(item_id),
  season_number INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  overview TEXT NOT NULL DEFAULT '',
  poster_path TEXT NOT NULL DEFAULT '',
  monitored INTEGER NOT NULL DEFAULT 1,
  UNIQUE(series_id, season_number)
);

CREATE TABLE episodes (
  id INTEGER PRIMARY KEY,
  series_id INTEGER NOT NULL REFERENCES series(item_id),
  season_id INTEGER NOT NULL REFERENCES seasons(id),
  episode_number INTEGER NOT NULL,
  absolute_number INTEGER,
  title TEXT NOT NULL DEFAULT '',
  air_date TEXT,
  overview TEXT NOT NULL DEFAULT '',
  still_path TEXT NOT NULL DEFAULT '',
  monitored INTEGER NOT NULL DEFAULT 1,
  UNIQUE(season_id, episode_number)
);

CREATE INDEX idx_items_module_type ON items(module, type);
CREATE INDEX idx_items_status ON items(status);
CREATE INDEX idx_items_provider ON items(provider, provider_id);
CREATE INDEX idx_seasons_series_id ON seasons(series_id);
CREATE INDEX idx_episodes_series_id ON episodes(series_id);
CREATE INDEX idx_episodes_air_date ON episodes(air_date);
