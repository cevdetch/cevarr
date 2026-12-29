import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pkg from "../../package.json";

const repoRoot = path.join(import.meta.dir, "../..");
const tempDirs: string[] = [];

type ServerProcess = Bun.Subprocess<"ignore", "pipe", "pipe">;

function randomPort(): number {
  return 30_000 + Math.floor(Math.random() * 20_000);
}

function startServer(
  dataDir: string,
  port: number,
  env: Readonly<Record<string, string>> = {},
): ServerProcess {
  return Bun.spawn(["bun", "run", "start"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      CEVARR_DATA_DIR: dataDir,
      CEVARR_HOST: "127.0.0.1",
      CEVARR_PORT: String(port),
      ...env,
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function waitForHealth(port: number): Promise<Response> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) {
        return response;
      }
    } catch {
      // The server is still starting.
    }
    await Bun.sleep(50);
  }
  throw new Error(`server on port ${port} did not become healthy`);
}

async function stopServer(proc: ServerProcess): Promise<string> {
  proc.kill("SIGTERM");
  expect(await proc.exited).toBe(0);
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  return `${stdout}${stderr}`;
}

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "cevarr-boot-"));
  tempDirs.push(dir);
  return dir;
}

function writeConfig(dataDir: string, value: unknown): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(path.join(dataDir, "cevarr.config.json"), JSON.stringify(value));
}

async function fatalOutput(
  dataDir: string,
  port: number,
): Promise<{ readonly code: number | null; readonly output: string }> {
  const proc = startServer(dataDir, port);
  try {
    const code = await proc.exited;
    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    return { code, output: `${stdout}${stderr}` };
  } finally {
    if (proc.exitCode === null) {
      proc.kill("SIGKILL");
    }
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

describe("bun run start", () => {
  test("serves /health and shuts down cleanly on SIGTERM", async () => {
    const dir = tempDir();
    const dataDir = path.join(dir, "data");
    const port = randomPort();
    const proc = startServer(dataDir, port);

    try {
      const response = await waitForHealth(port);
      expect(await response.json()).toEqual({ ok: true, db: true, version: pkg.version });
      expect(statSync(dataDir).mode % 0o1000).toBe(0o700);
      expect(statSync(path.join(dataDir, "cevarr.db")).mode % 0o1000).toBe(0o600);

      const output = await stopServer(proc);
      expect(output).toContain('"msg":"server listening"');
      expect(output).toContain('"msg":"shutdown complete"');
    } finally {
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
      }
    }
  }, 20_000);

  test("restarting applies no duplicate migrations", async () => {
    const dir = tempDir();
    const dataDir = path.join(dir, "data");
    const port = randomPort();

    const first = startServer(dataDir, port);
    try {
      await waitForHealth(port);
      const output = await stopServer(first);
      expect(output).toContain('"msg":"migrations applied"');
    } finally {
      if (first.exitCode === null) {
        first.kill("SIGKILL");
      }
    }

    const second = startServer(dataDir, port);
    try {
      await waitForHealth(port);
      const output = await stopServer(second);
      expect(output).not.toContain('"msg":"migrations applied"');
      expect(output).toContain('"msg":"server listening"');
    } finally {
      if (second.exitCode === null) {
        second.kill("SIGKILL");
      }
    }
  }, 30_000);

  test("boots with configured modules", async () => {
    const dir = tempDir();
    const dataDir = path.join(dir, "data");
    // Jellyfin was a module once; a config file may still name it.
    writeConfig(dataDir, { modules: ["tv", "movies", "jellyfin"] });
    const port = randomPort();
    const proc = startServer(dataDir, port);

    try {
      const response = await waitForHealth(port);
      expect(await response.json()).toEqual({ ok: true, db: true, version: pkg.version });

      const output = await stopServer(proc);
      expect(output).toContain('"msg":"server listening"');
    } finally {
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
      }
    }
  }, 20_000);

  test("seeds the download client with the path mapping", async () => {
    const dataDir = path.join(tempDir(), "data");
    const port = randomPort();
    const proc = startServer(dataDir, port, {
      CEVARR_DOWNLOAD_CLIENT_BASE_URL: "http://127.0.0.1:1",
      CEVARR_DOWNLOAD_CLIENT_PATH_MAPPING: "/downloads:/media",
    });

    try {
      await waitForHealth(port);
      await stopServer(proc);
    } finally {
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
      }
    }

    const db = new Database(path.join(dataDir, "cevarr.db"));
    const mapping = db.query("SELECT path_mapping FROM download_clients").values();
    db.close();
    expect(mapping).toEqual([['[{"remote":"/downloads","local":"/media"}]']]);
  }, 20_000);

  test("runs the modules COMPOSE_PROFILES names and warns of a server without one", async () => {
    const dataDir = path.join(tempDir(), "data");
    writeConfig(dataDir, { modules: ["movies"] });
    const port = randomPort();
    const proc = startServer(dataDir, port, {
      CEVARR_DOWNLOAD_CLIENT_BASE_URL: "http://127.0.0.1:1",
      COMPOSE_PROFILES: "music,jackett,audiobookshelf",
    });

    try {
      await waitForHealth(port);
      const passphrase = "correct-horse";
      const setup = await fetch(`http://127.0.0.1:${port}/setup`, {
        method: "POST",
        redirect: "manual",
        body: new URLSearchParams({ username: "admin", password: passphrase }),
      });
      const cookie = setup.headers
        .getSetCookie()
        .map((value) => value.split(";")[0])
        .join("; ");
      const open = async (page: string): Promise<number> => {
        const response = await fetch(`http://127.0.0.1:${port}${page}`, { headers: { cookie } });
        return response.status;
      };
      expect(await open("/music")).toBe(200);
      expect(await open("/movies")).toBe(404);
      const output = await stopServer(proc);
      expect(output).toContain("no active module uses");
    } finally {
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
      }
    }

    const db = new Database(path.join(dataDir, "cevarr.db"));
    const clients = db.query("SELECT name FROM download_clients").values();
    db.close();
    // The music profile starts qBittorrent too.
    expect(clients).toEqual([["qBittorrent"]]);
  }, 20_000);

  test("suggests the Compose line for the modules chosen in setup", async () => {
    const dataDir = path.join(tempDir(), "data");
    const port = randomPort();
    const proc = startServer(dataDir, port, {
      CEVARR_DOWNLOAD_CLIENT_BASE_URL: "http://127.0.0.1:1",
      COMPOSE_PROFILES: "jackett,audiobookshelf",
    });

    try {
      await waitForHealth(port);
      const passphrase = "correct-horse";
      const setup = await fetch(`http://127.0.0.1:${port}/setup`, {
        method: "POST",
        redirect: "manual",
        body: new URLSearchParams({ username: "admin", password: passphrase, modules: "music" }),
      });
      const cookie = setup.headers
        .getSetCookie()
        .map((value) => value.split(";", 1)[0])
        .join("; ");
      const done = await fetch(`http://127.0.0.1:${port}/setup/complete`, {
        headers: { cookie },
      });
      expect(await done.text()).toContain("COMPOSE_PROFILES=music,jackett,navidrome<");
      await stopServer(proc);
    } finally {
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
      }
    }

    const db = new Database(path.join(dataDir, "cevarr.db"));
    const clients = db.query("SELECT name FROM download_clients").values();
    db.close();
    expect(clients).toEqual([]);
  }, 20_000);

  test("reset-password takes a piped password and starts no server", async () => {
    const dataDir = path.join(tempDir(), "data");
    const reset = async (password: string): Promise<{ code: number; output: string }> => {
      const proc = Bun.spawn(["bun", "run", "src/index.ts", "reset-password"], {
        cwd: repoRoot,
        env: { ...process.env, CEVARR_DATA_DIR: dataDir },
        stdin: new Blob([`${password}\n`]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const output = `${await new Response(proc.stdout).text()}${await new Response(proc.stderr).text()}`;
      return { code: await proc.exited, output };
    };

    const missing = await reset("new-secret");
    expect(missing.code).toBe(1);
    expect(missing.output).toContain("No database at");

    const port = randomPort();
    const proc = startServer(dataDir, port);
    try {
      await waitForHealth(port);
      const early = await reset("new-secret");
      expect(early.output).toContain("There is no admin yet.");

      const send = async (url: string, password: string): Promise<Response> => {
        const response = await fetch(`http://127.0.0.1:${port}${url}`, {
          method: "POST",
          redirect: "manual",
          body: new URLSearchParams({ username: "admin", password, modules: "movies" }),
        });
        return response;
      };
      await send("/setup", "old-secret");

      const short = await reset("short");
      expect(short.code).toBe(1);
      const done = await reset("new-secret");
      expect(done).toEqual({
        code: 0,
        output: "New password set for admin. Every device is logged out.\n",
      });

      const oldLogin = await send("/login", "old-secret");
      expect(oldLogin.status).toBe(401);
      const newLogin = await send("/login", "new-secret");
      expect(newLogin.status).toBe(303);
      await stopServer(proc);
    } finally {
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
      }
    }
  }, 30_000);

  test("behind a trusted proxy each visitor has their own login limit", async () => {
    const port = randomPort();
    const proc = startServer(path.join(tempDir(), "data"), port, {
      CEVARR_TRUSTED_PROXIES: "127.0.0.1",
    });
    const send = async (url: string, visitor: string, password: string): Promise<number> => {
      const response = await fetch(`http://127.0.0.1:${port}${url}`, {
        method: "POST",
        redirect: "manual",
        headers: { "x-forwarded-for": visitor },
        body: new URLSearchParams({ username: "admin", password, modules: "movies" }),
      });
      return response.status;
    };
    try {
      await waitForHealth(port);
      await send("/setup", "203.0.113.1", "right-secret");

      const wrong = await Promise.all(
        Array.from({ length: 5 }, async () => {
          const status = await send("/login", "203.0.113.1", "wrong-secret");
          return status;
        }),
      );
      expect(wrong).toEqual([401, 401, 401, 401, 401]);
      expect(await send("/login", "203.0.113.1", "right-secret")).toBe(429);
      expect(await send("/login", "198.51.100.7, 203.0.113.1", "right-secret")).toBe(429);
      expect(await send("/login", "203.0.113.2", "right-secret")).toBe(303);

      expect(await stopServer(proc)).toContain('"address":"203.0.113.1"');
    } finally {
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
      }
    }
  }, 30_000);

  test("fails to boot when the config file is invalid", async () => {
    const dir = tempDir();
    const dataDir = path.join(dir, "data");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(path.join(dataDir, "cevarr.config.json"), "{ not json");

    const { code, output } = await fatalOutput(dataDir, randomPort());

    expect(code).toBe(1);
    expect(output).toContain('"msg":"invalid configuration"');
    expect(output).toContain("cevarr.config.json");
  }, 10_000);

  test("fails to boot when a configured module is unknown", async () => {
    const dir = tempDir();
    const dataDir = path.join(dir, "data");
    writeConfig(dataDir, { modules: ["nope"] });

    const { code, output } = await fatalOutput(dataDir, randomPort());

    expect(code).toBe(1);
    expect(output).toContain('"msg":"invalid module configuration"');
    expect(output).toContain("Unknown module id");
    expect(output).toContain("nope");
  }, 10_000);
});
