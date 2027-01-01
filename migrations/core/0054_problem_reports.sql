-- Problems members report on titles they asked for.
CREATE TABLE problem_reports (
  id INTEGER PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id INTEGER REFERENCES requests(id) ON DELETE SET NULL,
  item_id INTEGER REFERENCES items(id) ON DELETE SET NULL,
  library TEXT NOT NULL,
  title TEXT NOT NULL,
  year INTEGER,
  detail TEXT NOT NULL DEFAULT '',
  picture TEXT,
  season_number INTEGER,
  episode_number INTEGER,
  reason TEXT NOT NULL CHECK (reason IN ('audio', 'subtitles', 'quality', 'wrong_title', 'other')),
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  closed_at TEXT,
  answer TEXT
);

-- One open report by a member for a title, season, or episode.
CREATE UNIQUE INDEX problem_reports_open_target
  ON problem_reports (user_id, item_id, COALESCE(season_number, -1), COALESCE(episode_number, -1))
  WHERE closed_at IS NULL AND item_id IS NOT NULL;

CREATE INDEX problem_reports_user ON problem_reports (user_id);
CREATE INDEX problem_reports_item ON problem_reports (item_id);
