CREATE TABLE download_clients (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('qbittorrent')),
  base_url TEXT NOT NULL,
  username TEXT NOT NULL DEFAULT '',
  password TEXT NOT NULL DEFAULT '',
  category_map TEXT NOT NULL DEFAULT '{}',
  path_mapping TEXT NOT NULL DEFAULT '[]',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE downloads (
  id INTEGER PRIMARY KEY,
  item_id INTEGER REFERENCES items(id),
  episode_id INTEGER REFERENCES episodes(id),
  indexer_id INTEGER REFERENCES indexers(id),
  download_client_id INTEGER NOT NULL REFERENCES download_clients(id),
  release_title TEXT NOT NULL,
  client_id TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'grabbed',
  size INTEGER NOT NULL DEFAULT 0,
  progress INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  grabbed_at TEXT NOT NULL,
  completed_at TEXT,
  imported_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_downloads_status ON downloads(status);
CREATE INDEX idx_downloads_item_id ON downloads(item_id);
CREATE INDEX idx_downloads_client_id ON downloads(download_client_id);

CREATE TABLE history (
  id INTEGER PRIMARY KEY,
  item_id INTEGER REFERENCES items(id),
  episode_id INTEGER REFERENCES episodes(id),
  event_type TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX idx_history_item_id ON history(item_id, created_at);
CREATE INDEX idx_history_created_at ON history(created_at);
