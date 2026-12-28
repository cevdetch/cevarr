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
  const row = db
    .query<{ hash: string }, [string]>("SELECT password_hash AS hash FROM users WHERE id = ?")
    .get(userId);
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

/** Sets the admin's password without the old one and ends every session. Null without an admin. */
export async function resetPassword(
  db: Database,
  password: string,
): Promise<{ readonly username: string } | null> {
  const admin = db
    .query<{ id: string; username: string }, []>(
      "SELECT id, username FROM users ORDER BY created_at LIMIT 1",
    )
    .get();
  if (admin === null) {
    return null;
  }
  const hash = await hashPassword(password);
  db.transaction((): void => {
    db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hash, admin.id);
    endSessions(db, admin.id);
  })();
  return { username: admin.username };
}
