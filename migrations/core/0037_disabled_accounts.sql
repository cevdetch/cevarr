-- When the account was disabled; empty while it can sign in.
ALTER TABLE users ADD COLUMN disabled_at TEXT;
