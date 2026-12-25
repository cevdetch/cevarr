CREATE TABLE authors (
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  name TEXT NOT NULL,
  sort_name TEXT NOT NULL DEFAULT '',
  aliases TEXT NOT NULL DEFAULT '[]',
  -- the source's other records of the same person
  other_ids TEXT NOT NULL DEFAULT '[]',
  -- 'none', or 'new' to want the books that appear from now on
  follow TEXT NOT NULL DEFAULT 'none',
  refreshed_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(provider, provider_id)
);

-- Everything an author wrote, duplicates merged.
CREATE TABLE author_works (
  id INTEGER PRIMARY KEY,
  author_id INTEGER NOT NULL REFERENCES authors(id) ON DELETE CASCADE,
  provider_id TEXT NOT NULL,
  other_ids TEXT NOT NULL DEFAULT '[]',
  title TEXT NOT NULL,
  first_published INTEGER,
  languages TEXT NOT NULL DEFAULT '[]',
  -- 'work', or what a catalogue can leave out, such as 'box set'
  kind TEXT NOT NULL DEFAULT 'work',
  UNIQUE(author_id, provider_id)
);

CREATE TABLE books (
  id INTEGER PRIMARY KEY,
  author_id INTEGER NOT NULL REFERENCES authors(id),
  -- 'manual' for a book added by hand
  provider TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  other_ids TEXT NOT NULL DEFAULT '[]',
  title TEXT NOT NULL,
  subtitle TEXT NOT NULL DEFAULT '',
  -- the titles of its editions, as {title, language}
  titles TEXT NOT NULL DEFAULT '[]',
  author_credit TEXT NOT NULL DEFAULT '',
  authors TEXT NOT NULL DEFAULT '[]',
  language TEXT NOT NULL,
  original_language TEXT,
  first_published INTEGER,
  series_name TEXT,
  series_position TEXT,
  overview TEXT NOT NULL DEFAULT '',
  cover_id INTEGER,
  refreshed_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(provider, provider_id)
);

CREATE INDEX idx_books_author_id ON books(author_id);

-- One item for each wanted format of a book.
CREATE TABLE book_items (
  item_id INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  book_id INTEGER NOT NULL REFERENCES books(id),
  format TEXT NOT NULL,
  UNIQUE(book_id, format)
);
