/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import type { Database } from "bun:sqlite";
import type { ModuleContext } from "../../src/core/modules";
import { createApp, withAuth } from "../../src/core/app";
import { createAuthService } from "../../src/core/auth/auth";
import { loginRateLimiter } from "../../src/core/auth/rate-limiter";
import { withAuthRoutes } from "../../src/core/auth/routes";
import { createDownloadRepository } from "../../src/core/downloads/repository";
import { createLibraryRepository } from "../../src/core/library/repository";
import { createLogger } from "../../src/core/logging";
import type { Logger } from "../../src/core/logging";
import { runMigrations } from "../../src/core/migrations";
import { APP_SETTINGS, createSettingsService } from "../../src/core/settings";
import { downloadsRoutes } from "../../src/modules/downloads/routes";
import { withShellRoutes } from "../../src/ui/routes";
import { testDownloadsService } from "../fixtures/downloads-service";
import { createTestDatabase } from "../fixtures/database";
import { loadCoreMigrations } from "../fixtures/migrations";
import { discardLogLine } from "../fixtures/logs";

const databases: Database[] = [];
const publicDir = path.join(import.meta.dir, "../../public");

afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close();
  }
});

function quietLogger(): Logger {
  return createLogger({ level: "error", sink: discardLogLine });
}

interface BootedApp {
  readonly app: ReturnType<typeof createApp>;
  readonly db: Database;
  readonly databasePath: string;
  readonly settings: ReturnType<typeof createSettingsService>;
}

async function bootApp(
  options: {
    readonly withAdmin?: boolean;
    readonly onWriteModules?: (modules: readonly string[]) => void;
    readonly fixedModules?: readonly string[];
  } = {},
): Promise<BootedApp> {
  const { db, databasePath } = createTestDatabase("cevarr-security-");
  databases.push(db);
  runMigrations(db, loadCoreMigrations());
  const logger = quietLogger();
  const settings = createSettingsService(db, APP_SETTINGS);
  const auth = createAuthService();

  if (options.withAdmin !== false) {
    await auth.createAdmin(db, "cevdet", "correct-horse");
  }

  const app = createApp({ db, logger, version: "0.1.0", publicDir });
  app.use(
    withAuthRoutes(app, {
      db,
      databasePath,
      logger,
      availableModules: [
        { id: "tv", name: "TV" },
        { id: "movies", name: "Movies" },
      ],
      currentModules: () => options.fixedModules ?? [],
      modulesSetBy: options.fixedModules === undefined ? null : "CEVARR_MODULES",
      writeModules: (modules): void => {
        options.onWriteModules?.(modules);
      },
      setupRequired: () => auth.setupRequired(db),
      createAdmin: async (username, password) => auth.createAdmin(db, username, password),
      authenticate: async (username, password) => auth.authenticate(db, username, password),
      createSession: (userId) => auth.createSession(db, userId),
      destroySession: (sessionId) => {
        auth.destroySession(db, sessionId);
      },
    }),
  );
  app.use(
    withAuth(app, {
      db,
      logger,
      version: "0.1.0",
      setupRequired: () => auth.setupRequired(db),
      createAdmin: async (username, password) => auth.createAdmin(db, username, password),
      authenticate: async (username, password) => auth.authenticate(db, username, password),
      createSession: (userId) => auth.createSession(db, userId),
      getSession: (sessionId) => auth.getSession(db, sessionId),
      rotateSession: (sessionId, userId) => auth.rotateSession(db, sessionId, userId),
      destroySession: (sessionId) => {
        auth.destroySession(db, sessionId);
      },
    }),
  );
  app.use(
    withShellRoutes(app, {
      db,
      logger,
      settings,
      downloadsService: testDownloadsService(db, settings, logger),
      metadata: {} as never,
    }),
  );
  app.use(
    downloadsRoutes({
      db,
      logger,
      settings,
      library: createLibraryRepository(db),
      downloads: createDownloadRepository(db),
      downloadsService: testDownloadsService(db, settings, logger),
    } as unknown as ModuleContext),
  );
  return { app, db, databasePath, settings };
}

function setCookies(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const combined = response.headers.get("set-cookie");
  return combined === null ? [] : [combined];
}

function cookieHeader(response: Response): string {
  return setCookies(response)
    .map((cookie) => cookie.split(";")[0] ?? "")
    .filter((cookie) => cookie !== "")
    .join("; ");
}

async function login(app: ReturnType<typeof createApp>): Promise<string> {
  const response = await app.handle(
    new Request("http://localhost/login", {
      method: "POST",
      body: new URLSearchParams({ username: "cevdet", password: "correct-horse" }),
    }),
  );
  expect(response.status).toBe(303);
  const cookies = cookieHeader(response);
  expect(cookies).toContain("cevarr_session=");
  expect(cookies).toContain("cevarr_csrf=");
  return cookies;
}

function csrfFrom(html: string): string {
  const match = /name="csrf_token" value="(?<token>[^"]+)"/u.exec(html);
  expect(match).not.toBeNull();
  return match?.groups?.token ?? "";
}

describe("session handling", () => {
  test("redirects anonymous visitors to the login page", async () => {
    const { app } = await bootApp();
    const response = await app.handle(new Request("http://localhost/"));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/login");
  });

  test("redirects to setup when no admin exists", async () => {
    const { app } = await bootApp({ withAdmin: false });
    const response = await app.handle(new Request("http://localhost/"));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/setup");
  });

  test("expired sessions are cleared and redirected", async () => {
    const { app } = await bootApp();
    const response = await app.handle(
      new Request("http://localhost/", {
        headers: { cookie: "cevarr_session=does-not-exist" },
      }),
    );
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/login");
    const cookies = setCookies(response).join("; ");
    expect(cookies).toContain("cevarr_session=;");
    expect(cookies).toContain("cevarr_csrf=;");
  });

  test("the login page has nothing above its heading but the name", async () => {
    const { app } = await bootApp();
    const response = await app.handle(new Request("http://localhost/login"));
    const html = await response.text();
    expect(html).toContain("Log in");
    expect(html).not.toContain("auth__kicker");
  });

  test("a valid session reaches the shell and injects CSRF fields", async () => {
    const { app } = await bootApp();
    const cookies = await login(app);
    const response = await app.handle(new Request("http://localhost/settings", { headers: { cookie: cookies } }));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("csrf_token");
    expect(html).toContain("Settings");
  });

  test("logging out ends the session on the server", async () => {
    const { app } = await bootApp();
    const cookies = await login(app);
    const page = await app.handle(new Request("http://localhost/settings", { headers: { cookie: cookies } }));

    const token = csrfFrom(await page.text());

    await app.handle(
      new Request("http://localhost/logout", {
        method: "POST",
        headers: { cookie: cookies, "x-csrf-token": token },
      }),
    );

    const reused = await app.handle(new Request("http://localhost/settings", { headers: { cookie: cookies } }));
    expect(reused.headers.get("location")).toBe("/login");
  });

  test("setup writes the selected modules before creating the admin", async () => {
    const written: (readonly string[])[] = [];
    const { app } = await bootApp({
      withAdmin: false,
      onWriteModules: (modules): void => {
        written.push(modules);
      },
    });

    const response = await app.handle(
      new Request("http://localhost/setup", {
        method: "POST",
        body: new URLSearchParams({
          username: "cevdet",
          password: "correct-horse",
          modules: "movies",
        }),
      }),
    );

    expect(response.status).toBe(303);
    expect(written).toEqual([["movies"]]);
    expect(cookieHeader(response)).toContain("cevarr_session=");

    const loginPage = await app.handle(new Request("http://localhost/login"));
    expect(loginPage.status).toBe(200);
  });

  test("setup shows modules chosen by the environment and keeps to them", async () => {
    const written: (readonly string[])[] = [];
    const { app } = await bootApp({
      withAdmin: false,
      fixedModules: ["tv"],
      onWriteModules: (modules): void => {
        written.push(modules);
      },
    });

    const page = await app.handle(new Request("http://localhost/setup"));
    const html = await page.text();
    expect(html).toContain("CEVARR_MODULES");
    expect(html).toContain("<p>TV</p>");
    expect(html).not.toContain('name="modules"');

    const passphrase = "correct-horse";
    const response = await app.handle(
      new Request("http://localhost/setup", {
        method: "POST",
        body: new URLSearchParams({
          username: "cevdet",
          password: passphrase,
          modules: "movies",
        }),
      }),
    );
    expect(response.status).toBe(303);
    expect(written).toEqual([["tv"]]);
  });

  test("sets Secure cookies only when the request is HTTPS", async () => {
    const { app } = await bootApp();

    const https = await app.handle(
      new Request("http://localhost/login", {
        method: "POST",
        headers: { "x-forwarded-proto": "https" },
        body: new URLSearchParams({ username: "cevdet", password: "correct-horse" }),
      }),
    );
    expect(https.status).toBe(303);
    for (const cookie of setCookies(https)) {
      expect(cookie).toContain("Secure");
    }

    const http = await app.handle(
      new Request("http://localhost/login", {
        method: "POST",
        body: new URLSearchParams({ username: "cevdet", password: "correct-horse" }),
      }),
    );
    expect(http.status).toBe(303);
    for (const cookie of setCookies(http)) {
      expect(cookie).not.toContain("Secure");
    }
  });

  test("sends a self-only CSP and an external theme boot script", async () => {
    const { app } = await bootApp();
    const response = await app.handle(new Request("http://localhost/login"));
    expect(response.status).toBe(200);
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");

    const html = await response.text();
    expect(html).toContain('src="/js/theme.js"');
    expect(html).not.toContain("localStorage.getItem");
  });
});

async function accountPage(
  app: ReturnType<typeof createApp>,
  cookies: string,
): Promise<{ readonly html: string; readonly token: string }> {
  const response = await app.handle(
    new Request("http://localhost/settings?section=account", { headers: { cookie: cookies } }),
  );
  const html = await response.text();
  return { html, token: csrfFrom(html) };
}

async function submitPassword(
  app: ReturnType<typeof createApp>,
  cookies: string,
  passwords: { readonly current: string; readonly next: string; readonly repeat?: string },
): Promise<Response> {
  const { token } = await accountPage(app, cookies);
  return app.handle(
    new Request("http://localhost/account/password", {
      method: "POST",
      headers: { cookie: cookies },
      body: new URLSearchParams({
        csrf_token: token,
        currentPassword: passwords.current,
        newPassword: passwords.next,
        repeatPassword: passwords.repeat ?? passwords.next,
      }),
    }),
  );
}

async function landing(app: ReturnType<typeof createApp>, cookies: string): Promise<string | null> {
  const response = await app.handle(new Request("http://localhost/settings", { headers: { cookie: cookies } }));
  return response.headers.get("location");
}

describe("account", () => {
  test("a new password logs out the other devices and keeps this one", async () => {
    const { app } = await bootApp();
    const other = await login(app);
    const cookies = await login(app);

    const response = await submitPassword(app, cookies, {
      current: "correct-horse",
      next: "new-battery",
    });

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/settings?section=account");
    expect(await landing(app, other)).toBe("/login");
    expect(await landing(app, cookies)).toBe("/login");
    expect(await landing(app, cookieHeader(response))).toBeNull();
  });

  test.each([
    [{ current: "correct-horse", next: "seven77" }, "at least eight characters"],
    [{ current: "correct-horse", next: "new-battery", repeat: "other" }, "are not the same"],
    [{ current: "wrong-horse", next: "new-battery" }, "The current password is wrong."],
  ])("says what is wrong and changes nothing: %j", async (passwords, message) => {
    const { app } = await bootApp();
    const cookies = await login(app);

    const response = await submitPassword(app, cookies, passwords);

    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).toContain(message);
    expect(html).not.toContain(passwords.next);
    expect(await landing(app, cookies)).toBeNull();
    // Also clears the wrong try from the login limit.
    await login(app);
  });

  test("wrong current passwords count towards the login limit", async () => {
    const { app } = await bootApp();
    const cookies = await login(app);

    await Promise.all(
      Array.from({ length: 5 }, async () =>
        submitPassword(app, cookies, { current: "wrong-horse", next: "new-battery" }),
      ),
    );
    const limited = await submitPassword(app, cookies, {
      current: "correct-horse",
      next: "new-battery",
    });

    expect(limited.status).toBe(429);
    loginRateLimiter.clear("unknown");
    await login(app);
  });

  test.each(["password", "logout"])("%s needs the CSRF token", async (action) => {
    const { app } = await bootApp();
    const cookies = await login(app);

    const response = await app.handle(
      new Request(`http://localhost/account/${action}`, {
        method: "POST",
        headers: { cookie: cookies },
        body: new URLSearchParams(),
      }),
    );

    expect(response.status).toBe(403);
    expect(await landing(app, cookies)).toBeNull();
  });

  test("logging out everywhere ends every session", async () => {
    const { app } = await bootApp();
    const other = await login(app);
    const cookies = await login(app);
    const { token } = await accountPage(app, cookies);

    const response = await app.handle(
      new Request("http://localhost/account/logout", {
        method: "POST",
        headers: { cookie: cookies, "x-csrf-token": token },
      }),
    );

    expect(response.headers.get("location")).toBe("/login");
    expect(setCookies(response).join("; ")).toContain("cevarr_session=;");
    expect(await landing(app, other)).toBe("/login");
    expect(await landing(app, cookies)).toBe("/login");
  });
});

test("tries sent at the same time count towards the login limit", async () => {
  const { app } = await bootApp();
  const tries = await Promise.all(
    Array.from({ length: 8 }, async () =>
      app.handle(
        new Request("http://localhost/login", {
          method: "POST",
          body: new URLSearchParams({ username: "nobody" }),
        }),
      ),
    ),
  );
  loginRateLimiter.clear("unknown");

  expect(tries.filter((response) => response.status === 401)).toHaveLength(5);
  expect(tries.filter((response) => response.status === 429)).toHaveLength(3);
});

describe("setup recovery", () => {
  test("names the reset command and the database file path", async () => {
    const { app, databasePath } = await bootApp({ withAdmin: false });
    const response = await app.handle(new Request("http://localhost/setup"));
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("./cevarr reset-password");
    expect(html).toContain("Database file");
    expect(html).toContain(databasePath);
    expect(html).toContain("After you create the admin, back up this file.");
  });

  test("successful setup confirms the recovery path before the dashboard", async () => {
    const { app, databasePath } = await bootApp({
      withAdmin: false,
      onWriteModules: (): void => undefined,
    });

    const response = await app.handle(
      new Request("http://localhost/setup", {
        method: "POST",
        body: new URLSearchParams({
          username: "cevdet",
          password: "correct-horse",
          modules: "movies",
        }),
      }),
    );

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/setup/complete");

    const confirmation = await app.handle(
      new Request("http://localhost/setup/complete", {
        headers: { cookie: cookieHeader(response) },
      }),
    );
    expect(confirmation.status).toBe(200);
    const html = await confirmation.text();
    expect(html).toContain("Admin created");
    expect(html).toContain("./cevarr reset-password");
    expect(html).toContain(databasePath);
    expect(html).toContain("Open the dashboard");
  });

  test("a failed setup re-render keeps the username, modules, and recovery path", async () => {
    const { app, databasePath } = await bootApp({
      withAdmin: false,
      onWriteModules: (): void => {
        throw new Error("read-only data directory");
      },
    });

    const response = await app.handle(
      new Request("http://localhost/setup", {
        method: "POST",
        body: new URLSearchParams({
          username: "cevdet",
          password: "correct-horse",
          modules: "tv",
        }),
      }),
    );

    expect(response.status).toBe(500);
    const html = await response.text();
    expect(html).toContain('value="cevdet"');
    expect(html).toContain('value="tv" checked');
    expect(html).toContain("./cevarr reset-password");
    expect(html).toContain(databasePath);
  });
});

async function unpacked(response: Response): Promise<string> {
  const bytes = Bun.gunzipSync(await response.arrayBuffer());
  return new TextDecoder().decode(bytes);
}

function getPath(url: string, headers: Record<string, string>): Request {
  return new Request(`http://localhost${url}`, { headers });
}

describe("compression", () => {
  test("sends a page compressed to a browser that reads gzip", async () => {
    const { app } = await bootApp();
    const cookie = await login(app);
    const plain = await app.handle(getPath("/settings", { cookie }));
    const packed = await app.handle(getPath("/settings", { cookie, "accept-encoding": "gzip, deflate, br" }));

    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(plain.headers.get("vary")).toContain("Accept-Encoding");
    expect(packed.headers.get("content-encoding")).toBe("gzip");
    expect(packed.headers.get("vary")).toContain("Accept-Encoding");
    const text = await unpacked(packed);
    const tokens = / value="[0-9a-f]{128}"/gu;
    const page = await plain.text();
    expect(text.replaceAll(tokens, "")).toBe(page.replaceAll(tokens, ""));
    expect(csrfFrom(text)).not.toBe(csrfFrom(page));
  });

  test("leaves a page as it is when gzip is ruled out", async () => {
    const { app } = await bootApp();
    const response = await app.handle(getPath("/login", { "accept-encoding": "gzip;q=0, identity" }));

    expect(response.headers.get("content-encoding")).toBeNull();
    expect(await response.text()).toContain("Log in");
  });

  test("sends style and script compressed, and nothing when the browser has them", async () => {
    const { app } = await bootApp();
    const packed = await app.handle(getPath("/css/app.css", { "accept-encoding": "gzip" }));
    const source = await Bun.file(path.join(publicDir, "css/app.css")).text();

    expect(packed.headers.get("content-encoding")).toBe("gzip");
    expect(packed.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(await unpacked(packed)).toBe(source);

    const plain = await app.handle(getPath("/css/app.css", {}));
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(await plain.text()).toBe(source);

    const again = await app.handle(
      getPath("/css/app.css", { "accept-encoding": "gzip", "if-none-match": packed.headers.get("etag") ?? "" }),
    );
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
  });

  test("leaves pictures alone", async () => {
    const { app } = await bootApp();
    const response = await app.handle(getPath("/favicon.ico", { "accept-encoding": "gzip" }));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-encoding")).toBeNull();
  });
});

describe("csrf protection", () => {
  test("rejects unsafe requests without a token", async () => {
    const { app } = await bootApp();
    const cookies = await login(app);
    const response = await app.handle(
      new Request("http://localhost/settings", {
        method: "POST",
        headers: {
          cookie: cookies,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "key=app.name&value=Renamed",
      }),
    );
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("Forbidden");
  });

  test("accepts form submissions carrying the injected token", async () => {
    const { app, settings } = await bootApp();
    const cookies = await login(app);
    const page = await app.handle(new Request("http://localhost/settings", { headers: { cookie: cookies } }));
    const token = csrfFrom(await page.text());
    const response = await app.handle(
      new Request("http://localhost/settings", {
        method: "POST",
        headers: {
          cookie: cookies,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ key: "app.name", value: "Renamed", csrf_token: token }),
      }),
    );
    expect(response.status).toBe(303);
    expect(settings.get("app.name")).toBe("Renamed");
  });

  test("accepts unsafe requests with the CSRF header", async () => {
    const { app, settings } = await bootApp();
    const cookies = await login(app);
    const csrfCookie = cookies
      .split("; ")
      .find((cookie) => cookie.startsWith("cevarr_csrf="))
      ?.split("=")[1];
    const response = await app.handle(
      new Request("http://localhost/settings", {
        method: "POST",
        headers: {
          cookie: cookies,
          "content-type": "application/x-www-form-urlencoded",
          "x-csrf-token": csrfCookie ?? "",
        },
        body: "key=general.timezone&value=Europe/Berlin",
      }),
    );
    expect(response.status).toBe(303);
    expect(settings.get("general.timezone")).toBe("Europe/Berlin");
  });
});

describe("static assets", () => {
  test("serves CSS and JavaScript without a session", async () => {
    const { app } = await bootApp();
    const css = await app.handle(new Request("http://localhost/css/app.css"));
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toContain("text/css");

    const js = await app.handle(new Request("http://localhost/js/app.js"));
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("javascript");
  });

  test("answers /favicon.ico with the icon without a session", async () => {
    const { app } = await bootApp();
    const response = await app.handle(new Request("http://localhost/favicon.ico"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/x-icon");
    const bytes = await response.bytes();
    // An icon file starts with 0, 0, 1, 0.
    expect([...bytes.subarray(0, 4)]).toEqual([0, 0, 1, 0]);
  });

  test("refuses traversal outside the public directory", async () => {
    const { app } = await bootApp();
    const response = await app.handle(
      new Request("http://localhost/css/..%2F..%2Fpackage.json", {
        headers: { cookie: "" },
      }),
    );
    expect(response.status).toBe(404);
  });
});

describe("library APIs", () => {
  test("/api/search returns matching items for the combobox", async () => {
    const { app, db } = await bootApp();
    const cookies = await login(app);
    const library = createLibraryRepository(db);
    const rootFolder = library.addRootFolder("tv", "/data/media/tv");
    library.upsertItem({
      module: "tv",
      type: "series",
      title: "The Bear",
      sortTitle: "The Bear",
      year: 2022,
      overview: "",
      posterPath: "",
      provider: "tmdb",
      providerId: "search-1",
      monitor: true,
      rootFolderId: rootFolder.id,
      folderPath: "",
    });

    const response = await app.handle(
      new Request("http://localhost/api/search?q=Bear", { headers: { cookie: cookies } }),
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      results: readonly { title: string; href: string }[];
    };
    expect(payload.results).toHaveLength(1);
    expect(payload.results[0]?.title).toBe("The Bear");
    expect(payload.results[0]?.href).toContain("/tv/");
  });

  test("/api/queue returns live queue counts", async () => {
    const { app, db } = await bootApp();
    const cookies = await login(app);
    const downloads = createDownloadRepository(db);
    const client = downloads.createDownloadClient({
      name: "qBittorrent",
      type: "qbittorrent",
      baseUrl: "http://localhost:8080",
      username: "",
      password: "",
      categoryMap: [],
      pathMapping: [],
      enabled: true,
    });
    downloads.createDownload({
      itemId: null,
      episodeId: null,
      indexerId: null,
      downloadClientId: client.id,
      releaseTitle: "The.Bear.S01E01.1080p",
      clientId: "hash-1",
      category: "tv",
      status: "downloading",
      size: 1024,
    });

    const response = await app.handle(new Request("http://localhost/api/queue", { headers: { cookie: cookies } }));
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      downloads: readonly { status: string; progress: number }[];
      counts: { active: number; downloading: number };
    };
    expect(payload.downloads).toHaveLength(1);
    expect(payload.counts.active).toBe(1);
    expect(payload.counts.downloading).toBe(1);
  });
});

describe("settings sections", () => {
  test("indexers section renders indexer fields, not download clients", async () => {
    const { app } = await bootApp();
    const cookies = await login(app);
    const response = await app.handle(
      new Request("http://localhost/settings?section=indexers", { headers: { cookie: cookies } }),
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Torznab URL");
    expect(html).toContain("Add indexer");
    expect(html).not.toContain("Add client");
  });

  test("root folders and quality profiles are editable", async () => {
    const { app, db } = await bootApp();
    const cookies = await login(app);
    const page = await app.handle(
      new Request("http://localhost/settings?section=root-folders", {
        headers: { cookie: cookies },
      }),
    );
    const token = csrfFrom(await page.text());
    const add = await app.handle(
      new Request("http://localhost/settings/root-folders", {
        method: "POST",
        headers: { cookie: cookies, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          module: "tv",
          path: "/data/media/tv",
          csrf_token: token,
        }),
      }),
    );
    expect(add.status).toBe(303);
    const library = createLibraryRepository(db);
    expect(library.findRootFolders("tv")).toHaveLength(1);

    const profiles = await app.handle(
      new Request("http://localhost/settings?section=quality-profiles", {
        headers: { cookie: cookies },
      }),
    );
    expect(profiles.status).toBe(200);
    expect(await profiles.text()).toContain("Create profile");
  });
});

describe("flash messages", () => {
  test("renders a queued flash once and clears the cookie", async () => {
    const { app } = await bootApp();
    const cookies = await login(app);
    const flash = encodeURIComponent(JSON.stringify({ type: "success", message: "Saved from <test>." }));
    const response = await app.handle(
      new Request("http://localhost/", {
        headers: { cookie: `${cookies}; cevarr_flash=${flash}` },
      }),
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("data-flash");
    expect(html).toContain("Saved from &lt;test&gt;.");
    expect(html).toMatch(/<div[^>]*autofocus[^>]*data-flash/u);
    expect(setCookies(response).join("; ")).toContain("cevarr_flash=;");

    const plain = await app.handle(new Request("http://localhost/", { headers: { cookie: cookies } }));
    expect(await plain.text()).not.toContain("data-flash");
  });

  test("gives the form of a flash action the token it is checked for", async () => {
    const { app } = await bootApp();
    const cookies = await login(app);
    const page = async (href: string): Promise<string> => {
      const flash = encodeURIComponent(
        JSON.stringify({
          type: "success",
          message: "Removed.",
          action: { href, label: "Undo", method: "post" },
        }),
      );
      const response = await app.handle(
        new Request("http://localhost/", {
          headers: { cookie: `${cookies}; cevarr_flash=${flash}` },
        }),
      );
      return response.text();
    };
    expect(await page("/undo/1")).toMatch(
      /<form method="post" action="\/undo\/1"[^>]*><input type="hidden" name="csrf_token"/u,
    );
    const elsewhere = ["//example.com", String.raw`/\example.com`, "/\t/example.com"];
    for (const html of await Promise.all(elsewhere.map(async (href) => page(href)))) {
      expect(html).toContain("Removed.");
      expect(html).not.toContain("example.com");
    }
  });

  test("renders a flash action without the ghost variant", async () => {
    const { app } = await bootApp();
    const cookies = await login(app);
    const flash = encodeURIComponent(
      JSON.stringify({
        type: "info",
        message: "Recovery available.",
        action: { href: "/settings", label: "Open settings" },
      }),
    );
    const response = await app.handle(
      new Request("http://localhost/", {
        headers: { cookie: `${cookies}; cevarr_flash=${flash}` },
      }),
    );
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('class="button button--small" href="/settings"');
    expect(html).not.toContain("button--small button--ghost");
  });
});
