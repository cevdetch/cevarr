-- The files each import took, as a JSON list of paths; empty for imports from before.
ALTER TABLE downloads ADD COLUMN imported_from TEXT NOT NULL DEFAULT '[]';
