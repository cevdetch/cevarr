import type { SettingDefinition, SettingsService } from "../settings";
import { audiobookshelf } from "./audiobookshelf";
import { emby } from "./emby";
import { jellyfin } from "./jellyfin";
import { navidrome } from "./navidrome";
import { plex } from "./plex";
import type { MediaServerAdapter, MediaServerConnection } from "./types";

/** In the order the page shows them. */
export const MEDIA_SERVERS: readonly MediaServerAdapter[] = [jellyfin, emby, plex, navidrome, audiobookshelf];

/** Media servers that were modules once; a config file may still name them. */
export const FORMER_MODULE_IDS: readonly string[] = [jellyfin.id, audiobookshelf.id];

export const WATCHED_MIN_AGE_KEY = "watched.minAgeDays";
export const DEFAULT_WATCHED_MIN_AGE_DAYS = 30;
export const MAX_WATCHED_MIN_AGE_DAYS = 3650;

export interface MediaServerKeys {
  /** "true" or "false"; empty until a connection is saved. */
  readonly enabled: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  /** What a server with a sign-in knows this Cevarr by; empty until the first one. */
  readonly clientId: string;
}

export interface WatchedServerKeys {
  readonly enabled: string;
  readonly users: string;
}

export function mediaServerKeys(serverId: string): MediaServerKeys {
  return {
    enabled: `${serverId}.enabled`,
    baseUrl: `${serverId}.baseUrl`,
    apiKey: `${serverId}.apiKey`,
    clientId: `${serverId}.clientId`,
  };
}

export function watchedServerKeys(serverId: string): WatchedServerKeys {
  return {
    enabled: `${serverId}.watched.enabled`,
    users: `${serverId}.watched.users`,
  };
}

export const MEDIA_SERVER_SETTINGS: readonly SettingDefinition[] = [
  { key: WATCHED_MIN_AGE_KEY, default: String(DEFAULT_WATCHED_MIN_AGE_DAYS) },
  ...MEDIA_SERVERS.flatMap(({ id, signIn, supportsWatched }) => {
    const { enabled, baseUrl, apiKey, clientId } = mediaServerKeys(id);
    const definitions: SettingDefinition[] = [
      { key: enabled, default: "" },
      { key: baseUrl, default: "" },
      { key: apiKey, default: "", secret: true },
    ];
    if (signIn !== undefined) {
      definitions.push({ key: clientId, default: "" });
    }
    if (supportsWatched === true) {
      const watched = watchedServerKeys(id);
      definitions.push({ key: watched.enabled, default: "false" }, { key: watched.users, default: "[]" });
    }
    return definitions;
  }),
];

/** The saved connection, also of a server that is off; null until address and key are set. */
export function savedConnection(settings: SettingsService, serverId: string): MediaServerConnection | null {
  const keys = mediaServerKeys(serverId);
  const baseUrl = settings.get(keys.baseUrl) ?? "";
  const apiKey = settings.getSecret(keys.apiKey) ?? "";
  return baseUrl === "" || apiKey === "" ? null : { baseUrl, apiKey };
}

export function isSwitchedOff(settings: SettingsService, serverId: string): boolean {
  return settings.get(mediaServerKeys(serverId).enabled) === "false";
}

/**
 * Gives a server that was a module its switch, as the config file had it: left out
 * of the modules, it stays off although its connection is still saved.
 */
export function adoptFormerModules(settings: SettingsService, modules: readonly string[]): void {
  for (const id of FORMER_MODULE_IDS) {
    const { enabled } = mediaServerKeys(id);
    if (settings.get(enabled) === "" && savedConnection(settings, id) !== null) {
      settings.set(enabled, String(modules.includes(id)));
    }
  }
}
