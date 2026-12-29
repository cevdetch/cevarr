import type { ImportMode } from "./import/types";
import { isMetadataLanguage } from "./metadata/languages";
import { APP_SETTINGS } from "./settings";
import type { SettingsService } from "./settings";

/** The settings of the application itself, ready to use. Secrets are read with `getSecret`. */
export interface CoreSettings {
  readonly appName: string;
  readonly timezone: string;
  /** Language of descriptions, by the code TMDB takes. */
  readonly metadataLanguage: string;
  readonly musicbrainzContact: string;
  readonly openLibraryContact: string;
  readonly importMode: ImportMode;
  /** Null for the built-in naming. */
  readonly importTemplate: string | null;
  readonly autoImport: boolean;
  readonly removeTorrentAfterImport: boolean;
  /** Null when none is chosen; the client may have been deleted since. */
  readonly defaultClientId: number | null;
  /** How long a release below the cutoff waits; 0 is no wait. */
  readonly delayMinutes: number;
  /** How long a torrent may make no progress before it is removed; 0 is never. */
  readonly stalledHours: number;
  readonly maxConcurrentSearches: number;
  readonly searchTimeoutMs: number;
}

const DEFAULTS = new Map(APP_SETTINGS.map((setting) => [setting.key, setting.default]));

const IMPORT_MODES: readonly ImportMode[] = ["hardlink", "copy", "move"];

function isTimezone(value: string): boolean {
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone: value }) instanceof Intl.DateTimeFormat;
  } catch {
    return false;
  }
}

function isPositiveInteger(value: string): boolean {
  return Number.isSafeInteger(Number(value)) && Number(value) > 0;
}

/** Reads the settings as they are now. A value that is empty or cannot be used counts as unset. */
export function readCoreSettings(settings: SettingsService): CoreSettings {
  function text(key: string, isUsable: (value: string) => boolean = () => true): string {
    const stored = settings.get(key)?.trim() ?? "";
    return stored !== "" && isUsable(stored) ? stored : (DEFAULTS.get(key) ?? "");
  }
  const count = (key: string): number => Number(text(key, isPositiveInteger));
  const isOn = (key: string): boolean => text(key, (value) => value === "true" || value === "false") === "true";

  const importMode = settings.get("imports.mode");
  return {
    appName: text("app.name"),
    timezone: text("general.timezone", isTimezone),
    metadataLanguage: text("metadata.language", isMetadataLanguage),
    musicbrainzContact: text("metadata.musicbrainzContact"),
    openLibraryContact: text("metadata.openLibraryContact"),
    importMode: IMPORT_MODES.find((mode) => mode === importMode) ?? "hardlink",
    importTemplate: text("imports.template") || null,
    autoImport: isOn("downloads.autoImport"),
    removeTorrentAfterImport: isOn("imports.removeTorrentAfterImport"),
    defaultClientId: count("downloads.defaultClient") || null,
    delayMinutes: count("downloads.delayMinutes"),
    stalledHours: Number(text("downloads.stalledHours", (value) => value === "0" || isPositiveInteger(value))),
    maxConcurrentSearches: count("indexers.maxConcurrentSearches"),
    searchTimeoutMs: count("indexers.searchTimeoutMs"),
  };
}
