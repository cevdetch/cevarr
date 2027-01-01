-- Group recycled batches created together so they can be put back together,
-- and record daily automatic/bulk-replacement search usage across partial searches.
ALTER TABLE recycled ADD COLUMN batch_group TEXT;

CREATE INDEX recycled_batch_group ON recycled(batch_group) WHERE batch_group IS NOT NULL;

CREATE TABLE daily_search_usage (
  id INTEGER PRIMARY KEY,
  module TEXT NOT NULL,
  item_id INTEGER NOT NULL,
  grabs INTEGER NOT NULL DEFAULT 0,
  searched_at TEXT NOT NULL
);

CREATE INDEX daily_search_usage_module_at ON daily_search_usage(module, searched_at);
