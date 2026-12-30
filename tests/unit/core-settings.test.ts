import { describe, expect, test } from "bun:test";
import { readCoreSettings } from "../../src/core/core-settings";
import type { SettingsService } from "../../src/core/settings";

function stored(values: Readonly<Record<string, string>>): SettingsService {
  const nothing = (key: string): string | undefined => values[`secret.${key}`];
  return {
    get: (key): string | undefined => values[key],
    set: (key): never => {
      throw new Error(`Reading must not write ${key}`);
    },
    getSecret: nothing,
    mask: nothing,
  };
}

const DEFAULTS = {
  appName: "Cevarr",
  timezone: "UTC",
  metadataLanguage: "en-US",
  musicbrainzContact: "",
  openLibraryContact: "",
  recycleDays: 7,
  importMode: "hardlink",
  importTemplate: null,
  autoImport: true,
  removeTorrent: "never",
  defaultClientId: null,
  delayMinutes: 0,
  stalledHours: 24,
  preferredProtocol: "usenet",
  openRequests: 10,
  maxConcurrentSearches: 3,
  searchTimeoutMs: 70_000,
} as const;

describe("readCoreSettings", () => {
  test("has a default for everything", () => {
    expect(readCoreSettings(stored({}))).toEqual(DEFAULTS);
  });

  test("returns stored values in their own types", () => {
    const settings = readCoreSettings(
      stored({
        "app.name": "Shelf",
        "general.timezone": "Europe/Berlin",
        "metadata.language": "de-DE",
        "metadata.musicbrainzContact": "https://example.org",
        "metadata.openLibraryContact": "books@example.org",
        "library.recycleDays": "0",
        "imports.mode": "copy",
        "imports.template": "{title}",
        "downloads.autoImport": "false",
        "imports.removeTorrentAfterImport": "true",
        "downloads.defaultClient": "7",
        "downloads.delayMinutes": "90",
        "downloads.stalledHours": "0",
        "downloads.preferredProtocol": "torrent",
        "requests.openLimit": "3",
        "indexers.maxConcurrentSearches": "5",
        "indexers.searchTimeoutMs": "1000",
      }),
    );

    expect(settings).toEqual({
      appName: "Shelf",
      timezone: "Europe/Berlin",
      metadataLanguage: "de-DE",
      musicbrainzContact: "https://example.org",
      openLibraryContact: "books@example.org",
      recycleDays: 0,
      importMode: "copy",
      importTemplate: "{title}",
      autoImport: false,
      removeTorrent: "atOnce",
      defaultClientId: 7,
      delayMinutes: 90,
      stalledHours: 0,
      preferredProtocol: "torrent",
      openRequests: 3,
      maxConcurrentSearches: 5,
      searchTimeoutMs: 1000,
    });
  });

  test("falls back to the default for a value it cannot use", () => {
    const settings = readCoreSettings(
      stored({
        "app.name": " ",
        "general.timezone": "Berlin",
        "metadata.language": "xx",
        "library.recycleDays": "-1",
        "imports.mode": "teleport",
        "downloads.autoImport": "yes",
        "imports.removeTorrentAfterImport": "yes",
        "downloads.defaultClient": "first",
        "downloads.delayMinutes": "-5",
        "downloads.stalledHours": "-5",
        "downloads.preferredProtocol": "both",
        "requests.openLimit": "0",
        "indexers.maxConcurrentSearches": "many",
        "indexers.searchTimeoutMs": "0",
      }),
    );

    expect(settings).toEqual(DEFAULTS);
  });
});
