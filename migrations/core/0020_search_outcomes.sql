-- The latest search outcome per item, and per episode where episodes were searched for.
CREATE TABLE search_outcomes (
    id INTEGER PRIMARY KEY,
    item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    episode_id INTEGER REFERENCES episodes(id) ON DELETE CASCADE,
    searched_at TEXT NOT NULL,
    source TEXT NOT NULL,
    found INTEGER NOT NULL,
    rejected INTEGER NOT NULL,
    reason TEXT,
    grabbed_title TEXT,
    delay_minutes INTEGER,
    failed INTEGER NOT NULL DEFAULT 0,
    failed_indexers TEXT NOT NULL DEFAULT '[]'
);

CREATE UNIQUE INDEX search_outcomes_target ON search_outcomes (item_id, COALESCE(episode_id, 0));
