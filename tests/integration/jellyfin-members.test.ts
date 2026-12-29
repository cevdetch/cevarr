import { afterEach, describe, expect, test } from "bun:test";
import { resetPassword } from "../../src/core/auth/account";
import { createAuthService } from "../../src/core/auth/auth";
import { addJellyfinMember, addMember, listMembers, setMemberEnabled } from "../../src/core/auth/members";
import { loginRateLimiter } from "../../src/core/auth/rate-limiter";
import { signIn, SignInUnavailableError } from "../../src/core/auth/sign-in";
import { createLogger } from "../../src/core";
import { createJellyfinUsers } from "../../src/core/media-servers/jellyfin-users";
import { mediaServerKeys } from "../../src/core/media-servers/settings";
import { startJellyfinUsers } from "../fixtures/jellyfin-users";
import type { FakeJellyfin } from "../fixtures/jellyfin-users";
import { bootLibraryApp, flashOf } from "../fixtures/library-app";
import type { AppOptions, LibraryApp } from "../fixtures/library-app";

const PAGE = "/settings/members/jellyfin";
const MEMBERS = "/settings?section=members";
const SAM = { id: "a1", name: "Sam" };
const auth = createAuthService();
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  loginRateLimiter.clear("unknown");
  await Promise.all(cleanups.splice(0).map(async (cleanup) => cleanup()));
});

interface Booted {
  readonly app: LibraryApp;
  readonly jellyfin: FakeJellyfin;
  readonly logs: string[];
  /** The name of the account that these open; null for none. */
  readonly enter: (name: string, word: string) => Promise<string | null>;
}

async function boot(options: AppOptions = {}): Promise<Booted> {
  const app = await bootLibraryApp(options);
  const jellyfin = startJellyfinUsers();
  cleanups.push(app.close, jellyfin.stop);
  jellyfin.connect(app.settings);
  const logs: string[] = [];
  const logger = createLogger({
    level: "debug",
    sink: (line) => {
      logs.push(line);
    },
  });
  const users = createJellyfinUsers(app.settings);
  return {
    app,
    jellyfin,
    logs,
    enter: async (name, word) => {
      const id = await signIn({ db: app.db, jellyfin: users, logger }, name, word);
      return listMembers(app.db).find((member) => member.id === id)?.username ?? null;
    },
  };
}

describe("adding from Jellyfin", () => {
  test("lists who may sign in there and adds the one the admin picks", async () => {
    const { app, enter } = await boot();

    const before = await app.get(PAGE);
    const response = await app.post(PAGE, [["user", "a1"]]);
    const after = await app.get(PAGE);

    expect(before.html).toContain('aria-label="Add Sam"');
    expect(before.html).toContain("&lt;b&gt;Kim&lt;/b&gt;");
    expect(before.html).not.toContain("<b>Kim");
    expect(before.html).not.toContain("Gone");
    expect(flashOf(response)).toContain("Sam can sign in now, with the password from Jellyfin.");
    expect(after.html).not.toContain('aria-label="Add Sam"');
    expect(await enter("sam", "sams-word")).toBe("Sam");
    const members = await app.get(MEMBERS);
    expect(members.html).toContain("signs in with Jellyfin");
  });

  test("refuses a taken name, a user who is gone and one who is disabled", async () => {
    const { app } = await boot();
    await addMember(app.db, "sam", "own-secret");

    const answers = await Promise.all(["a1", "zz", "c3", ""].map(async (id) => app.post(PAGE, [["user", id]])));

    expect(answers.map((answer) => flashOf(answer).includes("There is already an account named Sam."))).toEqual([
      true,
      false,
      false,
      false,
    ]);
    expect(listMembers(app.db).map(({ username }) => username)).toEqual(["sam"]);
  });

  test("one Jellyfin user has one account, also under a new name", async () => {
    const { app } = await boot();

    expect(addJellyfinMember(app.db, SAM)).toBe(true);
    expect(addJellyfinMember(app.db, { id: "a1", name: "Samuel" })).toBe(false);
  });

  test("says what is wrong when Jellyfin does not answer as it should", async () => {
    const { app, jellyfin } = await boot();
    jellyfin.status = 500;

    const listed = await app.get(PAGE);
    const added = await app.post(PAGE, [["user", "a1"]]);

    expect(listed.response.headers.get("location")).toBe(MEMBERS);
    expect(flashOf(listed.response)).toContain("Jellyfin answered with HTTP 500.");
    expect(flashOf(added)).toContain("Jellyfin answered with HTTP 500.");
  });
});

describe("signing in with Jellyfin", () => {
  test("ends the session it opened there and keeps the password nowhere", async () => {
    const { app, jellyfin, enter, logs } = await boot();
    addJellyfinMember(app.db, SAM);

    expect(await enter("SAM", "sams-word")).toBe("Sam");

    expect(jellyfin.sessions.size).toBe(0);
    expect(new TextDecoder().decode(app.db.serialize())).not.toContain("sams-word");
    expect(logs.join("")).not.toContain("sams-word");
  });

  test("refuses a wrong password, and never asks with an empty one", async () => {
    const { app, jellyfin, enter } = await boot();
    addJellyfinMember(app.db, SAM);

    expect(await enter("sam", "kims-word")).toBeNull();
    jellyfin.users.set("a1", { name: "Sam", word: "", disabled: false });
    expect(await enter("sam", "")).toBeNull();

    expect(jellyfin.checked).toEqual(["kims-word"]);
  });

  test("sends no password of anyone else to Jellyfin", async () => {
    const { app, jellyfin, enter } = await boot();
    await addMember(app.db, "kim", "kims-secret");
    addJellyfinMember(app.db, SAM);
    setMemberEnabled(app.db, listMembers(app.db).find(({ username }) => username === "Sam")?.id ?? "", false);

    expect(await enter("kim", "kims-secret")).toBe("kim");
    expect(await enter("nobody", "sams-word")).toBeNull();
    expect(await enter("sam", "sams-word")).toBeNull();

    expect(jellyfin.checked).toEqual([]);
  });

  test("goes by the user and not by the name", async () => {
    const { app, jellyfin, enter } = await boot();
    addJellyfinMember(app.db, SAM);

    jellyfin.users.set("a1", { name: "Samuel", word: "sams-word", disabled: false });
    expect(await enter("sam", "sams-word")).toBe("Sam");

    // Someone new took the name after the member was removed there.
    jellyfin.users.delete("a1");
    jellyfin.users.set("d4", { name: "Sam", word: "other-word", disabled: false });
    expect(await enter("sam", "other-word")).toBeNull();
  });

  test("a user disabled in Jellyfin cannot sign in", async () => {
    const { app, jellyfin, enter } = await boot();
    addJellyfinMember(app.db, SAM);
    jellyfin.users.set("a1", { name: "Sam", word: "sams-word", disabled: true });

    expect(await enter("sam", "sams-word")).toBeNull();
  });

  test("an outage is not taken for a wrong password", async () => {
    const { app, jellyfin, enter, logs } = await boot();
    addJellyfinMember(app.db, SAM);
    jellyfin.status = 503;

    const outcome: unknown = await enter("sam", "sams-word").catch((error: unknown) => error);

    expect(outcome).toBeInstanceOf(SignInUnavailableError);
    expect(logs.join("")).toContain("Jellyfin answered with HTTP 503.");
  });
});

async function logIn(app: LibraryApp, word: string): Promise<Response> {
  const response = await app.post("/login", [
    ["username", "sam"],
    ["password", word],
  ]);
  return response;
}

describe("the login page", () => {
  test("lets the member in, and counts wrong passwords as for everyone", async () => {
    const { app, jellyfin } = await boot({ auth: true });
    addJellyfinMember(app.db, SAM);

    const right = await logIn(app, "sams-word");
    expect(right.headers.get("location")).toBe("/");
    expect(right.headers.get("set-cookie")).toContain("cevarr_session=");

    for (let tries = 1; tries <= 5; tries += 1) {
      // eslint-disable-next-line eslint/no-await-in-loop -- one try after the other
      const { status } = await logIn(app, "wrong");
      expect(status).toBe(401);
    }
    const limited = await logIn(app, "sams-word");
    expect(limited.status).toBe(429);
    expect(jellyfin.checked).toHaveLength(6);
  });

  test("says when Jellyfin does not answer", async () => {
    const { app, jellyfin } = await boot({ auth: true });
    addJellyfinMember(app.db, SAM);
    jellyfin.status = 502;

    const response = await logIn(app, "sams-word");

    expect(response.status).toBe(503);
    expect(await response.text()).toContain("Jellyfin does not answer, so your password could not be checked.");
  });
});

describe("a password for a member from Jellyfin", () => {
  test("replaces signing in with Jellyfin", async () => {
    const { app, jellyfin, enter } = await boot();
    addJellyfinMember(app.db, SAM);
    const id = listMembers(app.db)[0]?.id ?? "";

    await app.post("/settings/members/password", [
      ["member", id],
      ["password", "own-secret"],
    ]);

    expect(await enter("Sam", "own-secret")).toBe("Sam");
    expect(await enter("Sam", "sams-word")).toBeNull();
    expect(jellyfin.checked).toEqual([]);
  });

  test("so does reset-password", async () => {
    const { app, enter } = await boot();
    addJellyfinMember(app.db, SAM);

    await resetPassword(app.db, "own-secret", "Sam");

    expect(await enter("Sam", "own-secret")).toBe("Sam");
  });

  test("the member is sent to Jellyfin to change it", async () => {
    const { app } = await boot();
    addJellyfinMember(app.db, SAM);
    const { sessionId } = auth.createSession(app.db, listMembers(app.db)[0]?.id ?? "");

    const { html } = await app.get("/account", { cookie: `cevarr_session=${sessionId}` });

    expect(html).toContain("change it in Jellyfin");
    expect(html).not.toContain("/account/password");
    expect(html).toContain("/account/logout");
  });
});

describe("with Jellyfin off", () => {
  test("the members page has no trace of it", async () => {
    const { app } = await boot();
    app.settings.set(mediaServerKeys("jellyfin").enabled, "false");
    await addMember(app.db, "kim", "kims-secret");

    const { html } = await app.get(MEMBERS);
    const picker = await app.get(PAGE);

    expect(html).not.toContain("Add from Jellyfin");
    expect(html).not.toContain("Jellyfin is off");
    expect(flashOf(picker.response)).toContain("Jellyfin is off or not set up.");
  });

  test("the admin reads that members from there cannot sign in", async () => {
    const { app, jellyfin, enter } = await boot();
    addJellyfinMember(app.db, SAM);
    app.settings.set(mediaServerKeys("jellyfin").enabled, "false");

    const { html } = await app.get(MEMBERS);
    const outcome: unknown = await enter("sam", "sams-word").catch((error: unknown) => error);

    expect(html).toContain("Jellyfin is off or not set up, so members who sign in with it cannot.");
    expect(outcome).toBeInstanceOf(SignInUnavailableError);
    expect(jellyfin.checked).toEqual([]);
  });
});
