ALTER TABLE recycled ADD COLUMN batch_group TEXT;
CREATE INDEX recycled_batch_group ON recycled(batch_group) WHERE batch_group IS NOT NULL;
