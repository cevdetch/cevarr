-- A profile can refuse the releases that match a custom format, whatever its score.
ALTER TABLE quality_profile_formats ADD COLUMN refuses INTEGER NOT NULL DEFAULT 0 CHECK (refuses IN (0, 1));
