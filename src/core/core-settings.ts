import type { ImportMode } from "./import/types";
import type { IndexerProtocol } from "./indexers/types";
import { isMetadataLanguage } from "./metadata/languages";
import { APP_SETTINGS } from "./settings";
import type { SettingsService } from "./settings";

/** When the torrent of an imported download is removed: when seeded enough, or as soon as it is imported. */
export type RemoveTorrent = "never" | "seeded" | "atOnce";

/** As stored. The first two are from when it was a switch. */
export const REMOVE_TORRENT: ReadonlyMap<string, RemoveTorrent> = new Map([
  ["false", "never"],
  ["true", "atOnce"],
  ["seeded", "seeded"],
]);

/** The settings of the application itself, ready to use. Secrets are read with `getSecret`. */
export interface CoreSettings {
  readonly appName: string;
  readonly timezone: string;
  /** Language of descriptions, by the code TMDB takes. */
  readonly metadataLanguage: string;
  readonly musicbrainzContact: string;
  readonly openLibraryContact: string;
  /** How long deleted and replaced files wait in the recycle folder; 0 deletes them at once. */
  readonly recycleDays: number;
  readonly importMode: ImportMode;
  /** Null for the built-in naming. */
  readonly importTemplate: string | null;
  readonly autoImport: boolean;
  readonly removeTorrent: RemoveTorrent;
  /** Null when none is chosen; the client may have been deleted since. */
  readonly defaultClientId: number | null;
  /** How long a release below the cutoff waits; 0 is no wait. */
  readonly delayMinutes: number;
  /** How long a torrent may make no progress before it is removed; 0 is never. */
  readonly stalledHours: number;
  /** Which of two releases of the same quality is taken, when one is a torrent and one is on usenet. */
  readonly preferredProtocol: IndexerProtocol;
  /** How many requests of one member may wait for the admin. */
  readonly openRequests: number;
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
  const countOrNone = (key: string): number => Number(text(key, (value) => value === "0" || isPositiveInteger(value)));
  const isOn = (key: string): boolean => text(key, (value) => value === "true" || value === "false") === "true";

  const importMode = settings.get("imports.mode");
  return {
    appName: text("app.name"),
    timezone: text("general.timezone", isTimezone),
    metadataLanguage: text("metadata.language", isMetadataLanguage),
    musicbrainzContact: text("metadata.musicbrainzContact"),
    openLibraryContact: text("metadata.openLibraryContact"),
    recycleDays: countOrNone("library.recycleDays"),
    importMode: IMPORT_MODES.find((mode) => mode === importMode) ?? "hardlink",
    importTemplate: text("imports.template") || null,
    autoImport: isOn("downloads.autoImport"),
    removeTorrent: REMOVE_TORRENT.get(settings.get("imports.removeTorrentAfterImport") ?? "") ?? "never",
    defaultClientId: count("downloads.defaultClient") || null,
    delayMinutes: count("downloads.delayMinutes"),
    stalledHours: countOrNone("downloads.stalledHours"),
    preferredProtocol: settings.get("downloads.preferredProtocol") === "torrent" ? "torrent" : "usenet",
    openRequests: count("requests.openLimit"),
    maxConcurrentSearches: count("indexers.maxConcurrentSearches"),
    searchTimeoutMs: count("indexers.searchTimeoutMs"),
  };
}
