-- TVDB numbering overlay: the TVDB series id plus, per episode, the TVDB
-- (aired-order) season/episode coordinates and episode id. TMDB seasons and
-- episodes remain the library structure; the TVDB columns let import and
-- grab translate release numbering (TVDB) onto library episodes (TMDB).
-- NULL = no TVDB mapping (translation falls back to identity).
ALTER TABLE series ADD COLUMN tvdb_id INTEGER;
ALTER TABLE episodes ADD COLUMN tvdb_season_number INTEGER;
ALTER TABLE episodes ADD COLUMN tvdb_episode_number INTEGER;
ALTER TABLE episodes ADD COLUMN tvdb_episode_id INTEGER;
