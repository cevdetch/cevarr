-- The Jellyfin user whose password signs a member in; empty for an account with its own.
ALTER TABLE users ADD COLUMN jellyfin_id TEXT;
CREATE UNIQUE INDEX users_jellyfin ON users (jellyfin_id) WHERE jellyfin_id IS NOT NULL;
