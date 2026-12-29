-- Where a member gets messages on the phone; empty without them.
ALTER TABLE users ADD COLUMN ntfy_topic TEXT;
-- When the title was first complete, so that its member hears of it once.
ALTER TABLE requests ADD COLUMN ready_at TEXT;
