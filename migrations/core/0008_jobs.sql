CREATE TABLE job_runs (
  id INTEGER PRIMARY KEY,
  job_name TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  error TEXT,
  stats TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX idx_job_runs_job_name ON job_runs(job_name);
CREATE INDEX idx_job_runs_started_at ON job_runs(started_at);

CREATE TABLE seen_releases (
  id INTEGER PRIMARY KEY,
  indexer_id INTEGER NOT NULL REFERENCES indexers(id),
  guid TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  UNIQUE(indexer_id, guid)
);

CREATE INDEX idx_seen_releases_indexer_id ON seen_releases(indexer_id);
