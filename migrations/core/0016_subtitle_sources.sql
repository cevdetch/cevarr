-- The ids a title is looked up by. A row with NULL ids records that none are known.
CREATE TABLE subtitle_title_ids (
  item_id INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  imdb_id TEXT,
  tvdb_id INTEGER,
  fetched_at TEXT NOT NULL
);

ALTER TABLE subtitle_history ADD COLUMN provider TEXT NOT NULL DEFAULT 'opensubtitles';
