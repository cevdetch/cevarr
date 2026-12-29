import { afterEach, describe, expect, test } from "bun:test";
import { createAuthService } from "../../src/core/auth/auth";
import { addMember, listMembers } from "../../src/core/auth/members";
import { loginRateLimiter } from "../../src/core/auth/rate-limiter";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";

const auth = createAuthService();
const SECTION = "/settings?section=members";
const apps: LibraryApp[] = [];

afterEach(() => {
  loginRateLimiter.clear("unknown");
  for (const app of apps.splice(0)) {
    app.close();
  }
});

/** The admin page over an empty library, with one member: sam / first-secret. */
async function boot(): Promise<{ readonly app: LibraryApp; readonly id: string }> {
  const app = await bootLibraryApp();
  apps.push(app);
  await auth.createAdmin(app.db, "admin", "correct-horse");
  await addMember(app.db, "sam", "first-secret");
  return { app, id: listMembers(app.db)[0]?.id ?? "" };
}

type Fields = readonly (readonly [string, string])[];

function credentials(username: string, password: string): Fields {
  return [
    ["username", username],
    ["password", password],
  ];
}

function newPassword(member: string, password: string): Fields {
  return [
    ["member", member],
    ["password", password],
  ];
}

function flashOf(response: Response): string {
  return decodeURIComponent(response.headers.get("set-cookie") ?? "");
}

describe("adding a member", () => {
  test("makes an account that can sign in and is no admin", async () => {
    const { app } = await boot();

    const response = await app.post("/settings/members", credentials(" kim ", "kims-secret"));

    expect(response.headers.get("location")).toBe(SECTION);
    const userId = (await auth.authenticate(app.db, "kim", "kims-secret")) ?? "";
    expect(auth.getSession(app.db, auth.createSession(app.db, userId).sessionId)?.role).toBe("member");
    const page = await app.get(SECTION);
    expect(page.html).toContain("<strong>kim</strong>");
  });

  test.each([
    { username: " ", secret: "long-enough", message: "Enter a username." },
    { username: "k".repeat(65), secret: "long-enough", message: "Use at most 64 characters" },
    { username: "kim", secret: "seven77", message: "at least eight characters" },
    { username: "SAM", secret: "long-enough", message: "There is already an account named SAM." },
    { username: "Admin", secret: "long-enough", message: "There is already an account named Admin." },
  ])("refuses $username / $secret and keeps the name", async ({ username, secret, message }) => {
    const { app } = await boot();

    const response = await app.post("/settings/members", credentials(username, secret));
    const html = await response.text();

    expect(response.status).toBe(400);
    expect(html).toContain(message);
    expect(html).toContain(`value="${username}"`);
    expect(html).not.toContain(secret);
    expect(listMembers(app.db)).toHaveLength(1);
  });
});

describe("a disabled member", () => {
  test("is logged out at once and cannot sign in until enabled again", async () => {
    const { app, id } = await boot();
    const { sessionId } = auth.createSession(app.db, id);

    await app.post(`/settings/members/${id}/enabled`, [["enabled", "false"]]);

    expect(auth.getSession(app.db, sessionId)).toBeNull();
    expect(await auth.authenticate(app.db, "sam", "first-secret")).toBeNull();
    // A login that was being checked meanwhile may still make a session: it opens nothing.
    expect(auth.getSession(app.db, auth.createSession(app.db, id).sessionId)).toBeNull();
    const page = await app.get(SECTION);
    expect(page.html).toContain(">disabled</span>");

    await app.post(`/settings/members/${id}/enabled`, [["enabled", "true"]]);

    expect(await auth.authenticate(app.db, "sam", "first-secret")).toBe(id);
  });
});

describe("a new password for a member", () => {
  test("replaces the old one and ends the sessions", async () => {
    const { app, id } = await boot();
    const { sessionId } = auth.createSession(app.db, id);

    await app.post("/settings/members/password", newPassword(id, "second-secret"));

    expect(auth.getSession(app.db, sessionId)).toBeNull();
    expect(await auth.authenticate(app.db, "sam", "first-secret")).toBeNull();
    expect(await auth.authenticate(app.db, "sam", "second-secret")).toBe(id);
  });

  test("needs eight characters", async () => {
    const { app, id } = await boot();

    const response = await app.post("/settings/members/password", newPassword(id, "seven77"));

    expect(flashOf(response)).toContain("The password is unchanged.");
    expect(await auth.authenticate(app.db, "sam", "first-secret")).toBe(id);
  });
});

test("removing a member ends the sessions and frees the name", async () => {
  const { app, id } = await boot();
  const { sessionId } = auth.createSession(app.db, id);

  await app.post(`/settings/members/${id}/delete`);

  expect(auth.getSession(app.db, sessionId)).toBeNull();
  expect(listMembers(app.db)).toEqual([]);
  expect(await addMember(app.db, "sam", "another-secret")).toBe(true);
});

test("no request on this page reaches an admin", async () => {
  const { app } = await boot();
  const adminId = (await auth.authenticate(app.db, "admin", "correct-horse")) ?? "";
  const { sessionId } = auth.createSession(app.db, adminId);

  const answers = await Promise.all([
    app.post(`/settings/members/${adminId}/delete`),
    app.post(`/settings/members/${adminId}/enabled`, [["enabled", "false"]]),
    app.post("/settings/members/password", newPassword(adminId, "taken-over")),
  ]);

  expect(answers.map((answer) => flashOf(answer).includes("That member is no longer there."))).toEqual([
    true,
    true,
    true,
  ]);
  expect(auth.getSession(app.db, sessionId)?.role).toBe("admin");
  expect(await auth.authenticate(app.db, "admin", "correct-horse")).toBe(adminId);
  const page = await app.get(SECTION);
  expect(page.html).not.toContain("<strong>admin</strong>");
});
