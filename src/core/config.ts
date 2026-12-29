import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { readProfiles } from "./compose";
import { parseTrustedProxies } from "./auth/client-address";
import type { TrustedProxies } from "./auth/client-address";

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

/** The variable that chose the modules, so that setup and the config file cannot. */
export type ModulesSetBy = "CEVARR_MODULES" | "COMPOSE_PROFILES";

export interface AppConfig {
  readonly dataDir: string;
  readonly databasePath: string;
  readonly configPath: string;
  readonly host: string;
  readonly port: number;
  readonly logLevel: LogLevel;
  /** The reverse proxies whose X-Forwarded-For is believed. */
  readonly trustedProxies: TrustedProxies;
  /** The modules to run: of CEVARR_MODULES, else of COMPOSE_PROFILES, else of the config file. */
  readonly modules: readonly string[];
  /** Null while the config file decides. */
  readonly modulesSetBy: ModulesSetBy | null;
  /** The modules of the config file, also while a variable overrules them. */
  readonly savedModules: readonly string[];
  /** What the Compose file was told to start; null without it. */
  readonly composeProfiles: readonly string[] | null;
}

export interface LoadConfigOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  /** The modules there are, to tell them from the services in COMPOSE_PROFILES. */
  readonly moduleIds?: readonly string[];
}

export class ConfigError extends Error {
  public constructor(message: string, options?: ErrorOptions) {
    super(message, options);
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

export function readModules(configPath: string): string[] {
  return existsSync(configPath) ? parseModules(readFileSync(configPath, "utf8"), configPath) : [];
}

/** "movies, tv"; empty when unset, so that the config file decides. */
function parseModuleList(raw: string): string[] {
  const ids: string[] = [];
  for (const part of raw.split(",")) {
    const id = part.trim();
    if (ids.includes(id)) {
      throw new ConfigError(`Invalid CEVARR_MODULES "${raw}": duplicate module id "${id}"`);
    }
    if (id !== "") {
      ids.push(id);
    }
  }
  return ids;
}

function chooseModules(
  env: NonNullable<LoadConfigOptions["env"]>,
  moduleIds: readonly string[],
  savedModules: readonly string[],
): Pick<AppConfig, "modules" | "modulesSetBy" | "savedModules" | "composeProfiles"> {
  const composeProfiles = readProfiles(env.COMPOSE_PROFILES);
  const listed = parseModuleList(env.CEVARR_MODULES ?? "");
  if (listed.length > 0) {
    return { modules: listed, modulesSetBy: "CEVARR_MODULES", savedModules, composeProfiles };
  }
  const jobs = composeProfiles?.filter((name) => moduleIds.includes(name)) ?? [];
  if (jobs.length > 0) {
    return { modules: jobs, modulesSetBy: "COMPOSE_PROFILES", savedModules, composeProfiles };
  }
  return { modules: savedModules, modulesSetBy: null, savedModules, composeProfiles };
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
    ...chooseModules(env, options.moduleIds ?? [], readModules(configPath)),
  };
}

function isUsable(folder: string): boolean {
  try {
    for (const mode of [constants.R_OK, constants.W_OK, constants.X_OK]) {
      accessSync(folder, mode);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates the data folder and closes it to other users. False when it is usable
 * but belongs to someone else, so that its permissions stay as they are.
 */
export function ensureDataDir({ dataDir }: Pick<AppConfig, "dataDir">): boolean {
  mkdirSync(dataDir, { mode: 0o700, recursive: true });
  try {
    chmodSync(dataDir, 0o700);
    return true;
  } catch (error) {
    if (isUsable(dataDir)) {
      return false;
    }
    const { uid, gid } = statSync(dataDir);
    const user = `${String(process.getuid?.())}:${String(process.getgid?.())}`;
    throw new ConfigError(
      `Cevarr runs as user ${user} and cannot write to ${dataDir}, which belongs to ${String(uid)}:${String(gid)}. Give it the folder: chown -R ${user} <folder>. With Docker, that is the folder on the host that is mounted at ${dataDir}.`,
      { cause: error },
    );
  }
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
