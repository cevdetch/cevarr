-- Movies and series seasons hidden from /watched until shown again.
CREATE TABLE kept_watched_titles (
  id INTEGER PRIMARY KEY,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  season_id INTEGER REFERENCES seasons(id) ON DELETE CASCADE,
  kept_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_kept_watched_target ON kept_watched_titles(item_id, COALESCE(season_id, 0));
CREATE INDEX idx_kept_watched_season ON kept_watched_titles(season_id);
