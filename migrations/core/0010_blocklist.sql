ALTER TABLE downloads ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_downloads_attempts ON downloads(attempts);
