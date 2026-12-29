-- The admin's decision. Without a refusal, a decided request was approved. A title can
-- be asked for again after a decision, so only the open ones have to differ.
ALTER TABLE requests ADD COLUMN decided_at TEXT;
ALTER TABLE requests ADD COLUMN refusal TEXT;

DROP INDEX requests_title;
CREATE UNIQUE INDEX requests_title ON requests (type, provider_id) WHERE decided_at IS NULL;

ALTER TABLE users ADD COLUMN auto_approve INTEGER NOT NULL DEFAULT 0;
