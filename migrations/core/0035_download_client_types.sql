-- Another download client brings its own type. SQLite cannot drop a CHECK, but it
-- goes with its column, and so the rows that downloads refer to stay in place.
ALTER TABLE download_clients ADD COLUMN client_type TEXT NOT NULL DEFAULT 'qbittorrent';
UPDATE download_clients SET client_type = type;
ALTER TABLE download_clients DROP COLUMN type;
ALTER TABLE download_clients RENAME COLUMN client_type TO type;
