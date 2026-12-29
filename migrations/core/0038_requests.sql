-- What members asked for. The type is that of the library item, so that one title is
-- asked for once, also when two libraries could hold it.
CREATE TABLE requests (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  library TEXT NOT NULL,
  type TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  title TEXT NOT NULL,
  year INTEGER,
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX requests_title ON requests (type, provider_id);
CREATE INDEX requests_user ON requests (user_id);
