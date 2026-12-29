-- Who made what a scan found: the artist of an album or the authors of a book.
ALTER TABLE scan_results ADD COLUMN matched_by TEXT NOT NULL DEFAULT '';
