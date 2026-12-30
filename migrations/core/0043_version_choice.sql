-- What tells a version apart besides its quality profile: words the name of a
-- release needs one of, and words it may not have. A version that is not
-- monitored keeps its files and is not searched for.
ALTER TABLE item_versions ADD COLUMN must_have TEXT NOT NULL DEFAULT '[]';
ALTER TABLE item_versions ADD COLUMN must_not_have TEXT NOT NULL DEFAULT '[]';
ALTER TABLE item_versions ADD COLUMN monitor INTEGER NOT NULL DEFAULT 1;
