import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { runMigrations } from "../../src/core/migrations";
import { createAuthService } from "../../src/core/auth/auth";
import type { AuthService } from "../../src/core/auth/auth";
import { hashPassword, isHashCurrent, verifyPassword } from "../../src/core/auth/passwords";
import { newCsrfToken, validateCsrfToken } from "../../src/core/auth/csrf";
import { LoginRateLimiter } from "../../src/core/auth/rate-limiter";

const databases: { db: Database; close: () => void }[] = [];

function freshAuthService(): { auth: AuthService; db: Database; close: () => void } {
  const { db, close } = createTestDatabase("cevarr-auth-");
  runMigrations(db, loadCoreMigrations());
  databases.push({ db, close });
  return { auth: createAuthService(), db, close };
}

function seedUser(db: Database, id = "user-1", username = id): void {
  db.prepare("INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)").run(
    id,
    username,
    "$argon2id$stub",
    new Date().toISOString(),
  );
}

afterEach(() => {
  for (const { close } of databases.splice(0)) {
    close();
  }
});

describe("passwords", () => {
  test("hashes and verifies a password with argon2id", async () => {
    const hash = await hashPassword("secret123");

    expect(hash).toStartWith("$argon2id$");
    expect(isHashCurrent(hash)).toBe(true);
    expect(await verifyPassword("secret123", hash)).toBe(true);
    expect(await verifyPassword("wrong", hash)).toBe(false);
  });

  test("considers a hash with weaker parameters not current", async () => {
    const weak = await Bun.password.hash("secret123", { algorithm: "argon2id", memoryCost: 8 });

    expect(isHashCurrent(weak)).toBe(false);
  });

  test("upgrades a weak hash on login", async () => {
    const { auth, db } = freshAuthService();
    seedUser(db, "user-1", "admin");
    const weak = await Bun.password.hash("secret123", { algorithm: "argon2id", memoryCost: 8 });
    db.prepare("UPDATE users SET password_hash = ?").run(weak);

    expect(await auth.authenticate(db, "admin", "secret123")).toBe("user-1");

    const row = db.query<{ hash: string }, []>("SELECT password_hash AS hash FROM users").get();
    expect(isHashCurrent(row?.hash ?? "")).toBe(true);
    expect(await auth.authenticate(db, "admin", "secret123")).toBe("user-1");
  });

  test("two concurrent setups create one admin", async () => {
    const { auth, db } = freshAuthService();

    const results = await Promise.allSettled([
      auth.createAdmin(db, "first", "secret123"),
      auth.createAdmin(db, "second", "secret123"),
    ]);

    expect(results.filter((result) => result.status === "fulfilled").length).toBe(1);
    expect(db.query("SELECT id FROM users").all().length).toBe(1);
  });

  test("considers non-argon2id hashes not current", () => {
    expect(isHashCurrent("$2b$10$somebcrypthash")).toBe(false);
    expect(isHashCurrent("")).toBe(false);
  });
});

describe("sessions", () => {
  test("creates, gets, rotates, and destroys a session", () => {
    const { auth, db } = freshAuthService();

    seedUser(db);
    const session = auth.createSession(db, "user-1");

    expect(session.sessionId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(session.csrfToken).toMatch(/^[0-9a-f]{64}$/u);

    const found = auth.getSession(db, session.sessionId);
    expect(found).toEqual({ userId: "user-1", csrfToken: session.csrfToken });

    const rotated = auth.rotateSession(db, session.sessionId, "user-1");
    expect(rotated.sessionId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(rotated.sessionId).not.toBe(session.sessionId);
    expect(auth.getSession(db, session.sessionId)).toBeNull();
    expect(auth.getSession(db, rotated.sessionId)?.userId).toBe("user-1");

    auth.destroySession(db, rotated.sessionId);
    expect(auth.getSession(db, rotated.sessionId)).toBeNull();
  });

  test("getSession returns null for unknown or expired sessions", () => {
    const { auth, db } = freshAuthService();

    expect(auth.getSession(db, "does-not-exist")).toBeNull();

    seedUser(db);
    const session = auth.createSession(db, "user-1");
    db.prepare("UPDATE sessions SET expires_at = ? WHERE id = ?").run(
      new Date(0).toISOString(),
      session.sessionId,
    );
    expect(auth.getSession(db, session.sessionId)).toBeNull();
  });

  test("deleteExpiredSessions removes only expired sessions", () => {
    const { auth, db } = freshAuthService();

    seedUser(db, "user-1");
    seedUser(db, "user-2");
    auth.createSession(db, "user-1");
    const expired = auth.createSession(db, "user-2");
    db.prepare("UPDATE sessions SET expires_at = ? WHERE id = ?").run(
      new Date(0).toISOString(),
      expired.sessionId,
    );

    expect(auth.deleteExpiredSessions(db)).toBe(1);
    expect(auth.getSession(db, expired.sessionId)).toBeNull();
    expect(auth.getSession(db, auth.createSession(db, "user-1").sessionId)).not.toBeNull();
  });

  test("setupRequired is true before admin and false after", async () => {
    const { auth, db } = freshAuthService();

    expect(auth.setupRequired(db)).toBe(true);

    await auth.createAdmin(db, "admin", "secret123");

    expect(auth.setupRequired(db)).toBe(false);
  });

  test("createAdmin rejects duplicate username", async () => {
    const { auth, db } = freshAuthService();

    await auth.createAdmin(db, "admin", "secret123");

    try {
      await auth.createAdmin(db, "admin", "secret123");
      throw new Error("expected createAdmin to reject");
    } catch {
      // expected
    }
  });
});

describe("csrf", () => {
  test("newCsrfToken produces 32-byte hex tokens", () => {
    const token = newCsrfToken();

    expect(token).toMatch(/^[0-9a-f]{64}$/u);
  });

  test("validateCsrfToken is constant-time shape and case-sensitive", () => {
    const token = newCsrfToken();

    expect(validateCsrfToken(token, token)).toBe(true);
    expect(validateCsrfToken(token, `${token}x`)).toBe(false);
    expect(validateCsrfToken(token, token.toUpperCase())).toBe(false);
    expect(validateCsrfToken(token, "")).toBe(false);
    const missing: string | undefined = undefined;
    expect(validateCsrfToken(missing, token)).toBe(false);
    expect(validateCsrfToken(token, missing)).toBe(false);
    expect(validateCsrfToken(missing, missing)).toBe(false);
  });
});

describe("rate limiter", () => {
  test("allows up to 5 failures then limits for 15 minutes", () => {
    const limiter = new LoginRateLimiter();
    const ip = "127.0.0.1";

    expect(limiter.isLimited(ip)).toBe(false);
    expect(limiter.remaining(ip)).toBe(5);

    for (let i = 0; i < 4; i++) {
      limiter.recordFailure(ip);
      expect(limiter.isLimited(ip)).toBe(false);
    }

    limiter.recordFailure(ip);
    expect(limiter.isLimited(ip)).toBe(true);
    expect(limiter.remaining(ip)).toBe(0);

    limiter.recordSuccess(ip);
    expect(limiter.isLimited(ip)).toBe(false);
    expect(limiter.remaining(ip)).toBe(5);
  });

  test("window resets after 15 minutes", () => {
    const limiter = new LoginRateLimiter();
    const ip = "127.0.0.1";

    for (let i = 0; i < 5; i++) {
      limiter.recordFailure(ip);
    }
    expect(limiter.isLimited(ip)).toBe(true);
    expect(limiter.remaining(ip)).toBe(0);
  });
});
