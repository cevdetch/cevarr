-- The admin chose to take this release although a file on disk is better.
ALTER TABLE downloads ADD COLUMN replace_better INTEGER NOT NULL DEFAULT 0;
