-- Whether the titles a scan adds are monitored, and how many of the titles it
-- found the library has already.
ALTER TABLE scan_sessions ADD COLUMN monitor INTEGER NOT NULL DEFAULT 1;
ALTER TABLE scan_sessions ADD COLUMN known_titles INTEGER NOT NULL DEFAULT 0;
-- A scan looks every file up by its path.
CREATE INDEX idx_media_files_path ON media_files(path);
