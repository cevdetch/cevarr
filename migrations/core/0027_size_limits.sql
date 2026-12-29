-- Length of an episode in minutes; null until the metadata names one.
ALTER TABLE episodes ADD COLUMN runtime INTEGER;

-- Smallest and largest GB per hour of each quality, aligned with the profile's
-- quality ladder by index. A missing entry or null is no limit.
ALTER TABLE quality_profiles ADD COLUMN size_limits TEXT NOT NULL DEFAULT '[]';
