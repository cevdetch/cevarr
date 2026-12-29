import type { Database, SQLQueryBindings } from "bun:sqlite";
import { hashPassword, isHashCurrent, UNKNOWN_USER_HASH, verifyPassword } from "./passwords";
import { newCsrfToken } from "./csrf";

/** An admin runs Cevarr; a member reaches only the routes listed for members. */
type UserRole = "admin" | "member";

export interface Session {
  readonly userId: string;
  readonly role: UserRole;
  readonly csrfToken: string;
}

export interface AuthService {
  readonly setupRequired: (db: Readonly<Database>) => boolean;
  readonly createAdmin: (
    db: Database,
    username: string,
    password: string,
  ) => Promise<{
    readonly userId: string;
    readonly sessionId: string;
    readonly csrfToken: string;
  }>;
  readonly authenticate: (db: Readonly<Database>, username: string, password: string) => Promise<string | null>;
  readonly createSession: (
    db: Database,
    userId: string,
  ) => {
    readonly sessionId: string;
    readonly csrfToken: string;
  };
  readonly getSession: (db: Readonly<Database>, sessionId: string) => Session | null;
  readonly rotateSession: (
    db: Database,
    sessionId: string,
    userId: string,
  ) => {
    readonly sessionId: string;
    readonly csrfToken: string;
  };
  readonly destroySession: (db: Database, sessionId: string) => void;
  readonly deleteExpiredSessions: (db: Database) => number;
}

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function expiresAtIso(): string {
  return new Date(Date.now() + SESSION_TTL_MS).toISOString();
}

function runSql(db: Database, sql: string, ...bindings: SQLQueryBindings[]): void {
  db.prepare(sql).run(...bindings);
}

export function createAuthService(): AuthService {
  return {
    setupRequired(db: Readonly<Database>): boolean {
      const row = db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM users").get();
      return (row?.count ?? 0) === 0;
    },

    async createAdmin(
      db: Database,
      username: string,
      password: string,
    ): Promise<{
      readonly userId: string;
      readonly sessionId: string;
      readonly csrfToken: string;
    }> {
      const userId: string = crypto.randomUUID();
      const passwordHash = await hashPassword(password);
      const now = new Date().toISOString();
      // Hashing yields, so two setup requests can get here: only one may win.
      const inserted = db
        .prepare(
          `INSERT INTO users (id, username, password_hash, role, created_at)
           SELECT ?, ?, ?, 'admin', ? WHERE NOT EXISTS (SELECT 1 FROM users)`,
        )
        .run(userId, username, passwordHash, now);
      if (inserted.changes === 0) {
        throw new Error("The admin account already exists.");
      }
      const session = this.createSession(db, userId);
      return { userId, ...session };
    },

    async authenticate(db: Readonly<Database>, username: string, password: string): Promise<string | null> {
      const row = db
        .query<{ id: string; password_hash: string; disabled_at: string | null }, [string]>(
          "SELECT id, password_hash, disabled_at FROM users WHERE username = ?",
        )
        .get(username);
      // Checked for an unknown name too, so that the time does not tell which names exist.
      const ok = await verifyPassword(password, row?.password_hash ?? UNKNOWN_USER_HASH);
      if (row === null || !ok || row.disabled_at !== null) {
        return null;
      }
      if (!isHashCurrent(row.password_hash)) {
        // Hashing yields, so the password may have been changed meanwhile.
        db.prepare("UPDATE users SET password_hash = ? WHERE id = ? AND password_hash = ?").run(
          await hashPassword(password),
          row.id,
          row.password_hash,
        );
      }
      return row.id;
    },

    createSession(
      db: Database,
      userId: string,
    ): {
      readonly sessionId: string;
      readonly csrfToken: string;
    } {
      const sessionId: string = crypto.randomUUID();
      const csrfToken = newCsrfToken();
      runSql(
        db,
        "INSERT INTO sessions (id, user_id, csrf_token, expires_at) VALUES (?, ?, ?, ?)",
        sessionId,
        userId,
        csrfToken,
        expiresAtIso(),
      );
      return { sessionId, csrfToken };
    },

    getSession(db: Readonly<Database>, sessionId: string): Session | null {
      const row = db
        .query<{ user_id: string; role: UserRole; csrf_token: string; expires_at: string }, [string]>(
          `SELECT s.user_id, u.role, s.csrf_token, s.expires_at
           FROM sessions s JOIN users u ON u.id = s.user_id
           WHERE s.id = ? AND u.disabled_at IS NULL`,
        )
        .get(sessionId);
      if (row === null) {
        return null;
      }
      if (Date.now() >= new Date(row.expires_at).getTime()) {
        db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
        return null;
      }
      return { userId: row.user_id, role: row.role, csrfToken: row.csrf_token };
    },

    rotateSession(
      db: Database,
      sessionId: string,
      userId: string,
    ): {
      readonly sessionId: string;
      readonly csrfToken: string;
    } {
      db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
      return this.createSession(db, userId);
    },

    destroySession(db: Database, sessionId: string): void {
      db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
    },

    deleteExpiredSessions(db: Database): number {
      const result = db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(new Date().toISOString());
      return result.changes ?? 0;
    },
  };
}
