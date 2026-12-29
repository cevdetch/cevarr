-- How far a running torrent was when it was last seen, and how long it has made no progress.
ALTER TABLE downloads ADD COLUMN seen_progress REAL;
ALTER TABLE downloads ADD COLUMN idle_ms INTEGER NOT NULL DEFAULT 0;
