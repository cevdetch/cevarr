import type { Database } from "bun:sqlite";
import { createAuthService } from "./auth";
import { hashPassword, verifyPassword } from "./passwords";
import type { NewSession } from "./sessions";

/** Ends every session of the user, on all devices. */
export function endSessions(db: Database, userId: string): void {
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
}

/**
 * Sets a new password and ends every session. The returned session replaces the
 * one that asked for it. Null when the current password is wrong.
 */
export async function changePassword(
  db: Database,
  userId: string,
  passwords: { readonly current: string; readonly next: string },
): Promise<NewSession | null> {
  const row = db.query<{ hash: string }, [string]>("SELECT password_hash AS hash FROM users WHERE id = ?").get(userId);
  if (row === null || !(await verifyPassword(passwords.current, row.hash))) {
    return null;
  }
  const hash = await hashPassword(passwords.next);
  return db.transaction((): NewSession | null => {
    // Hashing yields: the password checked above must still be the stored one.
    const { changes } = db
      .prepare("UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?")
      .run(hash, userId, row.hash);
    if (changes === 0) {
      return null;
    }
    endSessions(db, userId);
    return createAuthService().createSession(db, userId);
  })();
}

/**
 * Sets a password without the old one and ends every session of that account:
 * the named one, else the first admin. Null when there is no such account.
 */
export async function resetPassword(
  db: Database,
  password: string,
  username?: string,
): Promise<{ readonly username: string } | null> {
  const account = db
    .query<{ id: string; username: string }, [string | null]>(
      `SELECT id, username FROM users
       WHERE CASE WHEN ?1 IS NULL THEN role = 'admin' ELSE username = ?1 END
       ORDER BY created_at, rowid LIMIT 1`,
    )
    .get(username ?? null);
  if (account === null) {
    return null;
  }
  const hash = await hashPassword(password);
  db.transaction((): void => {
    db.prepare("UPDATE users SET password_hash = ?, jellyfin_id = NULL WHERE id = ?").run(hash, account.id);
    endSessions(db, account.id);
  })();
  return { username: account.username };
}
