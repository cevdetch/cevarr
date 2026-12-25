-- The title of the work, in no particular language, for a language without one of its own.
ALTER TABLE books ADD COLUMN work_title TEXT NOT NULL DEFAULT '';
UPDATE books SET work_title = title;
