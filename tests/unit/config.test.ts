import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ConfigError,
  configFileExists,
  ensureDataDir,
  loadConfig,
  writeModules,
} from "../../src/core/config";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "cevarr-config-"));
  tempDirs.push(dir);
  return dir;
}

function writeConfig(dataDir: string, value: unknown): void {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(path.join(dataDir, "cevarr.config.json"), JSON.stringify(value));
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

describe("loadConfig", () => {
  test("uses defaults when env and config file are absent", () => {
    const cwd = tempDir();

    const config = loadConfig({ cwd, env: {} });

    expect(config.dataDir).toBe(path.join(cwd, "data"));
    expect(config.databasePath).toBe(path.join(cwd, "data", "cevarr.db"));
    expect(config.configPath).toBe(path.join(cwd, "data", "cevarr.config.json"));
    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(3000);
    expect(config.logLevel).toBe("info");
    expect(config.modules).toEqual([]);
  });

  test("reads env overrides and resolves the data dir against cwd", () => {
    const cwd = tempDir();

    const config = loadConfig({
      cwd,
      env: {
        CEVARR_DATA_DIR: "./state",
        CEVARR_HOST: "0.0.0.0",
        CEVARR_PORT: "8080",
        CEVARR_LOG_LEVEL: "debug",
      },
    });

    expect(config.dataDir).toBe(path.join(cwd, "state"));
    expect(config.host).toBe("0.0.0.0");
    expect(config.port).toBe(8080);
    expect(config.logLevel).toBe("debug");
  });

  test("reads activated modules from the config file", () => {
    const cwd = tempDir();
    const dataDir = path.join(cwd, "data");
    writeConfig(dataDir, { modules: ["tv", "movies"] });

    const config = loadConfig({ cwd, env: {} });

    expect(config.modules).toEqual(["tv", "movies"]);
  });

  test("lets CEVARR_MODULES overrule the config file", () => {
    const cwd = tempDir();
    writeConfig(path.join(cwd, "data"), { modules: ["tv", "jellyfin"] });
    const read = (value: string): ReturnType<typeof loadConfig> =>
      loadConfig({ cwd, env: { CEVARR_MODULES: value } });

    expect(read("music, books,")).toMatchObject({
      modules: ["music", "books"],
      modulesSetBy: "CEVARR_MODULES",
      savedModules: ["tv", "jellyfin"],
    });
    expect(read(" ")).toMatchObject({ modules: ["tv", "jellyfin"], modulesSetBy: null });
    expect(() => read("tv,tv")).toThrow(/CEVARR_MODULES "tv,tv": duplicate/u);
  });

  test("takes the modules out of COMPOSE_PROFILES", () => {
    const cwd = tempDir();
    writeConfig(path.join(cwd, "data"), { modules: ["tv"] });
    const read = (env: Record<string, string>): ReturnType<typeof loadConfig> =>
      loadConfig({ cwd, env, moduleIds: ["tv", "music"] });

    expect(read({ COMPOSE_PROFILES: "music,jackett" })).toMatchObject({
      modules: ["music"],
      modulesSetBy: "COMPOSE_PROFILES",
      savedModules: ["tv"],
      composeProfiles: ["music", "jackett"],
    });
    expect(read({ COMPOSE_PROFILES: "jackett" })).toMatchObject({
      modules: ["tv"],
      modulesSetBy: null,
    });
    expect(read({ COMPOSE_PROFILES: "music", CEVARR_MODULES: "tv,music" })).toMatchObject({
      modules: ["tv", "music"],
      modulesSetBy: "CEVARR_MODULES",
    });
    expect(read({}).composeProfiles).toBeNull();
  });

  test("rejects an invalid port", () => {
    const cwd = tempDir();

    expect(() => loadConfig({ cwd, env: { CEVARR_PORT: "nope" } })).toThrow(ConfigError);
    expect(() => loadConfig({ cwd, env: { CEVARR_PORT: "70000" } })).toThrow(/CEVARR_PORT/u);
  });

  test("reads the trusted proxies and rejects a wrong one", () => {
    const cwd = tempDir();
    const read = (value?: string): ReturnType<typeof loadConfig> =>
      loadConfig({ cwd, env: { CEVARR_TRUSTED_PROXIES: value } });

    expect(read().trustedProxies.includes("127.0.0.1")).toBe(false);
    expect(read("10.0.0.0/8").trustedProxies.includes("10.1.2.3")).toBe(true);
    expect(() => read("caddy")).toThrow(/CEVARR_TRUSTED_PROXIES: "caddy"/u);
  });

  test("rejects an unknown log level", () => {
    const cwd = tempDir();

    expect(() => loadConfig({ cwd, env: { CEVARR_LOG_LEVEL: "trace" } })).toThrow(
      /CEVARR_LOG_LEVEL/u,
    );
  });

  test("rejects a malformed config file with its path in the message", () => {
    const cwd = tempDir();
    const dataDir = path.join(cwd, "data");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(path.join(dataDir, "cevarr.config.json"), "{ not json");

    expect(() => loadConfig({ cwd, env: {} })).toThrow(/cevarr\.config\.json/u);
  });

  test("rejects a config file without a modules array", () => {
    const cwd = tempDir();
    writeConfig(path.join(cwd, "data"), { modules: "tv" });

    expect(() => loadConfig({ cwd, env: {} })).toThrow(/modules/u);
  });

  test("rejects duplicate module ids", () => {
    const cwd = tempDir();
    writeConfig(path.join(cwd, "data"), { modules: ["tv", "tv"] });

    expect(() => loadConfig({ cwd, env: {} })).toThrow(/duplicate/iu);
  });
});

describe("writeModules", () => {
  test("writes the config atomically with private permissions", () => {
    const cwd = tempDir();
    const configPath = path.join(cwd, "data", "cevarr.config.json");

    expect(configFileExists(configPath)).toBe(false);
    writeModules(configPath, ["movies", "tv"]);

    expect(configFileExists(configPath)).toBe(true);
    expect(statSync(configPath).mode % 0o1000).toBe(0o600);
    const config = loadConfig({ cwd, env: {} });
    expect(config.modules).toEqual(["movies", "tv"]);
  });

  test("overwrites an existing config file", () => {
    const cwd = tempDir();
    const configPath = path.join(cwd, "data", "cevarr.config.json");
    writeModules(configPath, ["tv"]);
    writeModules(configPath, ["movies"]);

    expect(loadConfig({ cwd, env: {} }).modules).toEqual(["movies"]);
  });

  test("rejects an empty selection and duplicate ids", () => {
    const cwd = tempDir();
    const configPath = path.join(cwd, "data", "cevarr.config.json");

    expect(() => {
      writeModules(configPath, []);
    }).toThrow(ConfigError);
    expect(() => {
      writeModules(configPath, ["tv", "tv"]);
    }).toThrow(/duplicate/iu);
    expect(configFileExists(configPath)).toBe(false);
  });
});

describe("ensureDataDir", () => {
  test("creates the data dir with mode 0700", () => {
    const cwd = tempDir();
    const config = loadConfig({ cwd, env: {} });

    ensureDataDir(config);

    expect(statSync(config.dataDir).isDirectory()).toBe(true);
    expect(statSync(config.dataDir).mode % 0o1000).toBe(0o700);
  });

  test("tightens permissions on an existing data dir", () => {
    const cwd = tempDir();
    const config = loadConfig({ cwd, env: {} });
    mkdirSync(config.dataDir, { mode: 0o755 });

    ensureDataDir(config);

    expect(statSync(config.dataDir).mode % 0o1000).toBe(0o700);
  });

  // Root may change any folder, and these belong to the system.
  describe.skipIf(process.getuid?.() === 0)("on a folder of another user", () => {
    test("goes on when it can be written to", () => {
      expect(ensureDataDir({ dataDir: "/tmp" })).toBe(false);
    });

    test("says whose it is and what to do when it cannot", () => {
      expect(() => ensureDataDir({ dataDir: "/usr" })).toThrow(
        /cannot write to \/usr, which belongs to 0:0\. Give it the folder: chown -R \d+:\d+/u,
      );
    });
  });
});
