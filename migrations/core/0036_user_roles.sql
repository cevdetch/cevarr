-- Accounts from before this were all set up as the admin. A new row is a member unless it says otherwise.
ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member'));
UPDATE users SET role = 'admin';
