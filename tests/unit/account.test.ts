import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { changePassword, endSessions, resetPassword } from "../../src/core/auth/account";
import { createAuthService } from "../../src/core/auth/auth";
import { runMigrations } from "../../src/core/migrations";
import { typedLines } from "../../src/reset-password";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";

const auth = createAuthService();

async function withAdmin(run: (db: Database, userId: string) => Promise<void>): Promise<void> {
  const { db, close } = createTestDatabase("cevarr-account-");
  try {
    runMigrations(db, loadCoreMigrations());
    const { userId } = await auth.createAdmin(db, "admin", "old-secret");
    await run(db, userId);
  } finally {
    close();
  }
}

function sessionCount(db: Database): number {
  return db.query("SELECT id FROM sessions").all().length;
}

describe("changing the password", () => {
  test("replaces every session with a new one", async () => {
    await withAdmin(async (db, userId) => {
      auth.createSession(db, userId);

      const session = await changePassword(db, userId, {
        current: "old-secret",
        next: "new-secret",
      });

      expect(sessionCount(db)).toBe(1);
      expect(auth.getSession(db, session?.sessionId ?? "")?.userId).toBe(userId);
      expect(await auth.authenticate(db, "admin", "new-secret")).toBe(userId);
      expect(await auth.authenticate(db, "admin", "old-secret")).toBeNull();
    });
  });

  test("a wrong current password changes nothing", async () => {
    await withAdmin(async (db, userId) => {
      expect(await changePassword(db, userId, { current: "nope", next: "new-secret" })).toBeNull();

      expect(sessionCount(db)).toBe(1);
      expect(await auth.authenticate(db, "admin", "old-secret")).toBe(userId);
    });
  });

  test("of two changes at once, one wins", async () => {
    await withAdmin(async (db, userId) => {
      const results = await Promise.all(
        ["first-secret", "second-secret"].map(async (next) =>
          changePassword(db, userId, { current: "old-secret", next }),
        ),
      );

      expect(results.filter((session) => session !== null)).toHaveLength(1);
      expect(sessionCount(db)).toBe(1);
    });
  });
});

describe("resetting the password", () => {
  test("needs no old password and ends every session", async () => {
    await withAdmin(async (db, userId) => {
      expect(await resetPassword(db, "new-secret")).toEqual({ username: "admin" });

      expect(sessionCount(db)).toBe(0);
      expect(await auth.authenticate(db, "admin", "new-secret")).toBe(userId);
    });
  });

  test("means the first admin, or the account that is named", async () => {
    await withAdmin(async (db, userId) => {
      db.run(
        `INSERT INTO users (id, username, password_hash, role, created_at)
         VALUES ('older', 'member', '', 'member', '2000-01-01'), ('newer', 'second', '', 'admin', '2999-01-01')`,
      );
      const other = auth.createSession(db, "older");

      expect(await resetPassword(db, "new-secret")).toEqual({ username: "admin" });
      expect(await auth.authenticate(db, "admin", "new-secret")).toBe(userId);
      expect(auth.getSession(db, other.sessionId)?.role).toBe("member");

      expect(await resetPassword(db, "member-secret", "member")).toEqual({ username: "member" });
      expect(await auth.authenticate(db, "member", "member-secret")).toBe("older");
      expect(await auth.authenticate(db, "admin", "new-secret")).toBe(userId);
      expect(auth.getSession(db, other.sessionId)).toBeNull();

      expect(await resetPassword(db, "new-secret", "nobody")).toBeNull();
    });
  });

  test("says when there is no admin", async () => {
    const { db, close } = createTestDatabase("cevarr-account-");
    runMigrations(db, loadCoreMigrations());
    expect(await resetPassword(db, "new-secret")).toBeNull();
    close();
  });
});

test("ending sessions leaves those of other users", async () => {
  await withAdmin(async (db, userId) => {
    db.run("INSERT INTO users (id, username, password_hash, created_at) VALUES ('other', 'other', '', '')");
    const other = auth.createSession(db, "other");

    endSessions(db, userId);

    expect(sessionCount(db)).toBe(1);
    expect(auth.getSession(db, other.sessionId)?.userId).toBe("other");
    await Promise.resolve();
  });
});

async function* chunksOf(chunks: readonly (string | Uint8Array)[]): AsyncGenerator<Uint8Array, undefined> {
  const encoder = new TextEncoder();
  yield* chunks.map((chunk) => (typeof chunk === "string" ? encoder.encode(chunk) : chunk));
  await Promise.resolve();
  return undefined;
}

async function read(...chunks: readonly (string | Uint8Array)[]): Promise<string[]> {
  return Array.fromAsync(typedLines(chunksOf(chunks)));
}

describe("typed lines", () => {
  test("splits on Enter, also when one chunk holds both lines", async () => {
    expect(await read("sec", "ret\r", "again\r")).toEqual(["secret", "again"]);
    expect(await read("secret\nagain\n")).toEqual(["secret", "again"]);
    expect(await read("secret\r", "\nagain")).toEqual(["secret", "again"]);
  });

  test("keeps a letter that arrives in two parts", async () => {
    const [first = 0, second = 0] = new TextEncoder().encode("ü");
    expect(await read(new Uint8Array([first]), new Uint8Array([second, 13]))).toEqual(["ü"]);
  });

  test("erases with backspace and stops at Ctrl+C", async () => {
    expect(await read(new Uint8Array([97, 98, 127, 99, 13]))).toEqual(["ac"]);
    expect(await read(new Uint8Array([97, 3, 98, 13]))).toEqual([]);
  });
});
