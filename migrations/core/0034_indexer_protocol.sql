-- What the releases of an indexer are fetched with: torrent or usenet.
ALTER TABLE indexers ADD COLUMN protocol TEXT NOT NULL DEFAULT 'torrent';
