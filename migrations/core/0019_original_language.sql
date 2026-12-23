-- The language a movie or series was made in (ISO 639-1), and what it is called
-- in every language TMDB knows a title for. Both are filled by the next
-- metadata refresh.
ALTER TABLE items ADD COLUMN original_language TEXT;

CREATE TABLE item_titles (
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  language TEXT NOT NULL,
  title TEXT NOT NULL,
  PRIMARY KEY (item_id, language, title)
);
