CREATE TABLE scan_sessions (
  id INTEGER PRIMARY KEY,
  root_folder TEXT NOT NULL,
  module TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'in_progress',
  created_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE TABLE scan_results (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES scan_sessions(id),
  file_path TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  item_id INTEGER REFERENCES items(id),
  matched_title TEXT NOT NULL DEFAULT '',
  matched_year INTEGER,
  matched_type TEXT NOT NULL DEFAULT '',
  matched_provider_id TEXT NOT NULL DEFAULT '',
  confidence INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL
);

CREATE TABLE scan_result_files (
  id INTEGER PRIMARY KEY,
  result_id INTEGER NOT NULL REFERENCES scan_results(id),
  file_path TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  season_number INTEGER,
  episode_number INTEGER,
  parsed_title TEXT NOT NULL DEFAULT ''
);

CREATE INDEX idx_scan_results_session ON scan_results(session_id);
CREATE INDEX idx_scan_results_status ON scan_results(status);
CREATE INDEX idx_scan_result_files_result ON scan_result_files(result_id);
