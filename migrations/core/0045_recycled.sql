-- Library files that were deleted or replaced and wait in the recycle folder of
-- their root folder. One row for each removal or import, with its files below it.
CREATE TABLE recycled (
  id INTEGER PRIMARY KEY,
  module TEXT NOT NULL,
  -- Empty once the title is gone.
  item_id INTEGER REFERENCES items(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('deleted', 'version', 'replaced')),
  -- The name of its folder inside each recycle folder.
  folder TEXT NOT NULL UNIQUE,
  -- The removed database rows, as JSON.
  removed_rows TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE INDEX recycled_item_id ON recycled(item_id);

CREATE TABLE recycled_files (
  id INTEGER PRIMARY KEY,
  recycled_id INTEGER NOT NULL REFERENCES recycled(id) ON DELETE CASCADE,
  -- Where the file was in the library, and where it is now.
  path TEXT NOT NULL,
  recycled_path TEXT NOT NULL UNIQUE,
  size INTEGER NOT NULL
);

CREATE INDEX recycled_files_recycled_id ON recycled_files(recycled_id);
