-- Release groups a profile prefers, best first, and whether it prefers releases
-- with more than one audio language. Both only decide between equal releases.
ALTER TABLE quality_profiles ADD COLUMN preferred_groups TEXT NOT NULL DEFAULT '[]';
ALTER TABLE quality_profiles ADD COLUMN prefer_dual_audio INTEGER NOT NULL DEFAULT 0;
