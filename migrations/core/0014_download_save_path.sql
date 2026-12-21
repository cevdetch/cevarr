-- Track where each download's files actually live on the download client so
-- manual import can pre-fill the source path instead of asking the admin to
-- type it. qBittorrent reports save_path per torrent on every poll.
ALTER TABLE downloads ADD COLUMN save_path TEXT NOT NULL DEFAULT '';
