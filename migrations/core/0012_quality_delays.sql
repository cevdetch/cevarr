-- Per-quality-rung stopgap delays (minutes), aligned with the profile's
-- quality ladder by index. 0/absent = no delay (fall back to the global
-- downloads.delayMinutes setting). Existing profiles get an empty array.
ALTER TABLE quality_profiles ADD COLUMN quality_delays TEXT NOT NULL DEFAULT '[]';
