import type { Database } from "bun:sqlite";
import { endSessions } from "./account";
import type { JellyfinUser } from "../media-servers/jellyfin-users";
import { hashPassword, UNKNOWN_USER_HASH } from "./passwords";

export interface Member {
  readonly id: string;
  readonly username: string;
  readonly createdAt: string;
  readonly enabled: boolean;
  /** What the member asks for is added without waiting for the admin. */
  readonly autoApprove: boolean;
  /** The Jellyfin user whose password signs the member in; null with an own password. */
  readonly jellyfinId: string | null;
}

interface MemberRow {
  readonly id: string;
  readonly username: string;
  readonly created_at: string;
  readonly disabled_at: string | null;
  readonly auto_approve: number;
  readonly jellyfin_id: string | null;
}

/** Accounts of members only: what is here never reaches an admin, so one always remains. */
const MEMBER_BY_ID = "id = ? AND role = 'member'";
const MEMBER_COLUMNS = "id, username, created_at, disabled_at, auto_approve, jellyfin_id";

function toMember(row: MemberRow): Member {
  return {
    id: row.id,
    username: row.username,
    createdAt: row.created_at,
    enabled: row.disabled_at === null,
    autoApprove: row.auto_approve === 1,
    jellyfinId: row.jellyfin_id,
  };
}

export function listMembers(db: Readonly<Database>): readonly Member[] {
  return db
    .query<MemberRow, []>(
      `SELECT ${MEMBER_COLUMNS} FROM users
       WHERE role = 'member' ORDER BY username COLLATE NOCASE`,
    )
    .all()
    .map((row) => toMember(row));
}

export function findMember(db: Readonly<Database>, id: string): Member | null {
  const row = db.query<MemberRow, [string]>(`SELECT ${MEMBER_COLUMNS} FROM users WHERE ${MEMBER_BY_ID}`).get(id);
  return row === null ? null : toMember(row);
}

function insertMember(
  db: Database,
  account: { readonly username: string; readonly hash: string; readonly jellyfinId: string | null },
): boolean {
  const { username, hash, jellyfinId } = account;
  const { changes } = db
    .prepare(
      `INSERT INTO users (id, username, password_hash, role, created_at, jellyfin_id)
       SELECT ?1, ?2, ?3, 'member', ?4, ?5
       WHERE NOT EXISTS (SELECT 1 FROM users WHERE username = ?2 COLLATE NOCASE OR jellyfin_id = ?5)`,
    )
    .run(crypto.randomUUID(), username, hash, new Date().toISOString(), jellyfinId);
  return changes > 0;
}

/** False when another account has the name; names that differ only in case count as the same. */
export async function addMember(db: Database, username: string, password: string): Promise<boolean> {
  return insertMember(db, { username, hash: await hashPassword(password), jellyfinId: null });
}

/** A member without a password here. False when the name or the Jellyfin user has an account already. */
export function addJellyfinMember(db: Database, { id, name }: JellyfinUser): boolean {
  return insertMember(db, { username: name, hash: UNKNOWN_USER_HASH, jellyfinId: id });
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

/**
 * Sets a password without the old one and ends the sessions. It replaces signing in
 * with Jellyfin. False when the member is gone.
 */
export async function setMemberPassword(db: Database, id: string, password: string): Promise<boolean> {
  const hash = await hashPassword(password);
  return db.transaction((): boolean => {
    const { changes } = db
      .prepare(`UPDATE users SET password_hash = ?, jellyfin_id = NULL WHERE ${MEMBER_BY_ID}`)
      .run(hash, id);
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
