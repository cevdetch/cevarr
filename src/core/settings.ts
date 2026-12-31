import type { Database } from "bun:sqlite";
import { TRAKT_CLIENT_ID_KEY } from "./lists/trakt";

export interface SettingDefinition {
  readonly key: string;
  readonly default: string;
  readonly secret?: boolean;
}

export const APP_SETTINGS: readonly SettingDefinition[] = [
  { key: "app.name", default: "Cevarr" },
  { key: "general.timezone", default: "UTC" },
  { key: "access.api", default: "", secret: true },
  { key: "access.calendar", default: "", secret: true },
  { key: "metadata.language", default: "en-US" },
  { key: "metadata.tmdbApiKey", default: "", secret: true },
  { key: "metadata.tvdbApiKey", default: "", secret: true },
  { key: "metadata.tvdbPin", default: "", secret: true },
  { key: "metadata.musicbrainzContact", default: "" },
  { key: "metadata.openLibraryContact", default: "" },
  { key: "library.recycleDays", default: "7" },
  { key: "imports.mode", default: "hardlink" },
  { key: "imports.template", default: "" },
  { key: "imports.removeTorrentAfterImport", default: "false" },
  { key: "downloads.defaultClient", default: "" },
  { key: "downloads.autoImport", default: "true" },
  { key: "downloads.delayMinutes", default: "0" },
  { key: "downloads.stalledHours", default: "24" },
  { key: "downloads.preferredProtocol", default: "usenet" },
  { key: "requests.openLimit", default: "10" },
  { key: TRAKT_CLIENT_ID_KEY, default: "", secret: true },
  { key: "indexers.maxConcurrentSearches", default: "3" },
  // Jackett gives FlareSolverr 55 seconds for a challenge.
  { key: "indexers.searchTimeoutMs", default: "70000" },
  { key: "indexers.jackettUrl", default: "" },
  { key: "indexers.jackettApiKey", default: "", secret: true },
  { key: "indexers.prowlarrUrl", default: "" },
  { key: "indexers.prowlarrApiKey", default: "", secret: true },
];

export interface SettingsService {
  readonly get: (key: string) => string | undefined;
  readonly set: (key: string, value: string) => void;
  readonly getSecret: (key: string) => string | undefined;
  readonly mask: (key: string) => string | undefined;
}

const MASK_CHAR = "*";
const MASK_TAIL = 4;

function maskSecret(value: string): string {
  if (value.length <= MASK_TAIL) {
    return MASK_CHAR.repeat(value.length);
  }
  return `${MASK_CHAR.repeat(value.length - MASK_TAIL)}${value.slice(-MASK_TAIL)}`;
}

export function createSettingsService(db: Database, definitions: readonly SettingDefinition[]): SettingsService {
  const keys = new Set(definitions.map((definition) => definition.key));
  const defaults = new Map(definitions.map((definition) => [definition.key, definition.default]));
  const secrets = new Set<string>();
  for (const definition of definitions) {
    if (definition.secret === true) {
      secrets.add(definition.key);
    }
  }

  return {
    get(key: string): string | undefined {
      if (!keys.has(key)) {
        return undefined;
      }
      const row = db.prepare<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?").get(key);
      return row?.value ?? defaults.get(key) ?? undefined;
    },

    set(key: string, value: string): void {
      if (!keys.has(key)) {
        throw new Error(`Unknown setting key "${key}"`);
      }
      const now = new Date().toISOString();
      db.prepare(
        "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) " +
          "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      ).run(key, value, now);
    },

    getSecret(key: string): string | undefined {
      if (!secrets.has(key)) {
        return undefined;
      }
      const row = db.prepare<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?").get(key);
      return row?.value ?? defaults.get(key) ?? undefined;
    },

    mask(key: string): string | undefined {
      if (!secrets.has(key)) {
        return undefined;
      }
      const value = this.getSecret(key);
      if (value === undefined || value === "") {
        return undefined;
      }
      return maskSecret(value);
    },
  };
}
