import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pkg from "../../package.json";

const repoRoot = path.join(import.meta.dir, "../..");
const tempDirs: string[] = [];

type ServerProcess = Bun.Subprocess<"ignore", "pipe", "pipe">;

function randomPort(): number {
  return 30_000 + Math.floor(Math.random() * 20_000);
}

function startServer(dataDir: string, port: number): ServerProcess {
  return Bun.spawn(["bun", "run", "start"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      CEVARR_DATA_DIR: dataDir,
      CEVARR_HOST: "127.0.0.1",
      CEVARR_PORT: String(port),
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
});
