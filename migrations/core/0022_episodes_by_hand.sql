-- Set once the episodes of a file are saved by hand: only its links then say what it holds.
ALTER TABLE media_files ADD COLUMN episodes_by_hand INTEGER NOT NULL DEFAULT 0;
