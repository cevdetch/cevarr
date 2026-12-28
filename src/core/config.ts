import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseTrustedProxies } from "./auth/client-address";
import type { TrustedProxies } from "./auth/client-address";

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

export interface AppConfig {
  readonly dataDir: string;
  readonly databasePath: string;
  readonly configPath: string;
  readonly host: string;
  readonly port: number;
  readonly logLevel: LogLevel;
  /** The reverse proxies whose X-Forwarded-For is believed. */
  readonly trustedProxies: TrustedProxies;
  readonly modules: readonly string[];
}

export interface LoadConfigOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
}

export class ConfigError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const DEFAULT_DATA_DIR = "./data";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 3000;
const DEFAULT_LOG_LEVEL: LogLevel = "info";

function parsePort(raw: string | undefined): number {
  if (raw === undefined) {
    return DEFAULT_PORT;
  }
  if (!/^\d+$/u.test(raw)) {
    throw new ConfigError(`Invalid CEVARR_PORT "${raw}": expected an integer between 1 and 65535`);
  }
  const port = Math.trunc(Number(raw));
  if (port < 1 || port > 65_535) {
    throw new ConfigError(`Invalid CEVARR_PORT "${raw}": expected an integer between 1 and 65535`);
  }
  return port;
}

function isLogLevel(value: string): value is LogLevel {
  return (LOG_LEVELS as readonly string[]).includes(value);
}

function parseLogLevel(raw: string | undefined): LogLevel {
  if (raw === undefined) {
    return DEFAULT_LOG_LEVEL;
  }
  if (!isLogLevel(raw)) {
    throw new ConfigError(
      `Invalid CEVARR_LOG_LEVEL "${raw}": expected one of ${LOG_LEVELS.join(", ")}`,
    );
  }
  return raw;
}

function readTrustedProxies(raw: string): TrustedProxies {
  try {
    return parseTrustedProxies(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Invalid CEVARR_TRUSTED_PROXIES: ${message}`);
  }
}

/** The module ids of a config file; `configPath` is for the error messages. */
export function parseModules(text: string, configPath: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Invalid config file ${configPath}: ${message}`);
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ConfigError(`Invalid config file ${configPath}: expected a JSON object`);
  }

  const { modules } = parsed as { modules?: unknown };
  if (!Array.isArray(modules)) {
    throw new ConfigError(
      `Invalid config file ${configPath}: "modules" must be an array of module ids`,
    );
  }

  const ids: string[] = [];
  for (const value of modules) {
    if (typeof value !== "string" || value.trim() === "") {
      throw new ConfigError(
        `Invalid config file ${configPath}: every module id must be a non-empty string`,
      );
    }
    if (ids.includes(value)) {
      throw new ConfigError(`Invalid config file ${configPath}: duplicate module id "${value}"`);
    }
    ids.push(value);
  }
  return ids;
}

function readModules(configPath: string): string[] {
  return existsSync(configPath) ? parseModules(readFileSync(configPath, "utf8"), configPath) : [];
}

export function loadConfig(options: LoadConfigOptions = {}): AppConfig {
  const env = options.env ?? Bun.env;
  const cwd = options.cwd ?? process.cwd();
  const dataDir = path.resolve(cwd, env.CEVARR_DATA_DIR ?? DEFAULT_DATA_DIR);
  const configPath = path.join(dataDir, "cevarr.config.json");

  const trimmedHost = env.CEVARR_HOST?.trim();
  const host = trimmedHost === undefined || trimmedHost === "" ? DEFAULT_HOST : trimmedHost;

  return {
    dataDir,
    databasePath: path.join(dataDir, "cevarr.db"),
    configPath,
    host,
    port: parsePort(env.CEVARR_PORT),
    logLevel: parseLogLevel(env.CEVARR_LOG_LEVEL),
    trustedProxies: readTrustedProxies(env.CEVARR_TRUSTED_PROXIES ?? ""),
    modules: readModules(configPath),
  };
}

export function ensureDataDir(config: AppConfig): void {
  mkdirSync(config.dataDir, { mode: 0o700, recursive: true });
  chmodSync(config.dataDir, 0o700);
}

export function configFileExists(configPath: string): boolean {
  return existsSync(configPath);
}

export function writeModules(configPath: string, modules: readonly string[]): void {
  const ids: string[] = [];
  for (const value of modules) {
    const id = value.trim();
    if (id === "") {
      throw new ConfigError("Module ids must be non-empty strings");
    }
    if (ids.includes(id)) {
      throw new ConfigError(`Duplicate module id "${id}"`);
    }
    ids.push(id);
  }
  if (ids.length === 0) {
    throw new ConfigError("At least one module must be selected");
  }

  const directory = path.dirname(configPath);
  mkdirSync(directory, { mode: 0o700, recursive: true });
  chmodSync(directory, 0o700);
  const temporaryPath = `${configPath}.tmp-${crypto.randomUUID()}`;
  writeFileSync(temporaryPath, `${JSON.stringify({ modules: ids }, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporaryPath, configPath);
  chmodSync(configPath, 0o600);
}
