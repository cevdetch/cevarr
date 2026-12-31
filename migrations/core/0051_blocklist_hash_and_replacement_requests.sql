ALTER TABLE blocklist ADD COLUMN info_hash TEXT NOT NULL DEFAULT '';
CREATE INDEX idx_blocklist_info_hash ON blocklist(info_hash);

CREATE TABLE replacement_requests (
  id INTEGER PRIMARY KEY,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  episode_id INTEGER REFERENCES episodes(id) ON DELETE CASCADE,
  version_id INTEGER REFERENCES item_versions(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_replacement_requests_item_id ON replacement_requests(item_id);
CREATE INDEX idx_replacement_requests_episode_id ON replacement_requests(episode_id);
CREATE INDEX idx_replacement_requests_version_id ON replacement_requests(version_id);
