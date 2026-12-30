-- Where Cevarr serves the small picture of a requested title. Empty for a title
-- without one, and for requests from before.
ALTER TABLE requests ADD COLUMN picture TEXT;
