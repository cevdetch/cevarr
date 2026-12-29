import type { Database } from "bun:sqlite";
import { endSessions } from "./account";
import { hashPassword } from "./passwords";

export interface Member {
  readonly id: string;
  readonly username: string;
  readonly createdAt: string;
  readonly enabled: boolean;
  /** What the member asks for is added without waiting for the admin. */
  readonly autoApprove: boolean;
}

interface MemberRow {
  readonly id: string;
  readonly username: string;
  readonly created_at: string;
  readonly disabled_at: string | null;
  readonly auto_approve: number;
}

/** Accounts of members only: what is here never reaches an admin, so one always remains. */
const MEMBER_BY_ID = "id = ? AND role = 'member'";

function toMember(row: MemberRow): Member {
  return {
    id: row.id,
    username: row.username,
    createdAt: row.created_at,
    enabled: row.disabled_at === null,
    autoApprove: row.auto_approve === 1,
  };
}

export function listMembers(db: Readonly<Database>): readonly Member[] {
  return db
    .query<MemberRow, []>(
      `SELECT id, username, created_at, disabled_at, auto_approve FROM users
       WHERE role = 'member' ORDER BY username COLLATE NOCASE`,
    )
    .all()
    .map((row) => toMember(row));
}

export function findMember(db: Readonly<Database>, id: string): Member | null {
  const row = db
    .query<MemberRow, [string]>(
      `SELECT id, username, created_at, disabled_at, auto_approve FROM users WHERE ${MEMBER_BY_ID}`,
    )
    .get(id);
  return row === null ? null : toMember(row);
}

/** False when another account has the name; names that differ only in case count as the same. */
export async function addMember(db: Database, username: string, password: string): Promise<boolean> {
  const hash = await hashPassword(password);
  const { changes } = db
    .prepare(
      `INSERT INTO users (id, username, password_hash, role, created_at)
       SELECT ?1, ?2, ?3, 'member', ?4
       WHERE NOT EXISTS (SELECT 1 FROM users WHERE username = ?2 COLLATE NOCASE)`,
    )
    .run(crypto.randomUUID(), username, hash, new Date().toISOString());
  return changes > 0;
}

/** Disabling also ends the sessions, on all devices. */
export function setMemberEnabled(db: Database, id: string, enabled: boolean): void {
  db.transaction((): void => {
    const { changes } = db
      .prepare(`UPDATE users SET disabled_at = ? WHERE ${MEMBER_BY_ID}`)
      .run(enabled ? null : new Date().toISOString(), id);
    if (changes > 0 && !enabled) {
      endSessions(db, id);
    }
  })();
}

export function setAutoApprove(db: Readonly<Database>, id: string, autoApprove: boolean): void {
  db.prepare(`UPDATE users SET auto_approve = ? WHERE ${MEMBER_BY_ID}`).run(autoApprove ? 1 : 0, id);
}

/** Sets a password without the old one and ends the sessions. False when the member is gone. */
export async function setMemberPassword(db: Database, id: string, password: string): Promise<boolean> {
  const hash = await hashPassword(password);
  return db.transaction((): boolean => {
    const { changes } = db.prepare(`UPDATE users SET password_hash = ? WHERE ${MEMBER_BY_ID}`).run(hash, id);
    if (changes > 0) {
      endSessions(db, id);
    }
    return changes > 0;
  })();
}

export function removeMember(db: Database, id: string): void {
  db.transaction((): void => {
    if (findMember(db, id) !== null) {
      endSessions(db, id);
      db.prepare(`DELETE FROM users WHERE ${MEMBER_BY_ID}`).run(id);
    }
  })();
}
