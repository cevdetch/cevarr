import { libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";
import type { MediaServer } from "../media-servers/servers";
import {
  DEFAULT_WATCHED_MIN_AGE_DAYS,
  isSwitchedOff,
  MAX_WATCHED_MIN_AGE_DAYS,
  savedConnection,
  WATCHED_MIN_AGE_KEY,
  watchedServerKeys,
} from "../media-servers/settings";
import type { SettingsService } from "../settings";

export {
  DEFAULT_WATCHED_MIN_AGE_DAYS,
  MAX_WATCHED_MIN_AGE_DAYS,
  WATCHED_MIN_AGE_KEY,
  watchedServerKeys,
} from "../media-servers/settings";

export function hasVideoLibrary(modules: readonly LibraryModule[]): boolean {
  return modules.some((module) => libraryFor(module).media === "video");
}

/** True only when the server itself is configured and on, and watched suggestions are enabled for it. */
export function isWatchedServerOn(settings: SettingsService, serverId: string): boolean {
  return (
    savedConnection(settings, serverId) !== null &&
    !isSwitchedOff(settings, serverId) &&
    settings.get(watchedServerKeys(serverId).enabled) === "true"
  );
}

/** Active media servers that can and should report watched titles right now. */
export function enabledWatchedServers(
  settings: SettingsService,
  servers: readonly MediaServer[],
  activeModules: readonly LibraryModule[],
): readonly MediaServer[] {
  if (!hasVideoLibrary(activeModules)) {
    return [];
  }
  return servers.filter(({ adapter }) => adapter.supportsWatched === true && isWatchedServerOn(settings, adapter.id));
}

/** Reads ticked account IDs safely without throwing on malformed stored data. */
export function watchedAccountIds(settings: SettingsService, serverId: string): readonly string[] {
  const raw = settings.get(watchedServerKeys(serverId).users);
  if (raw === undefined || raw === "") {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const entry of parsed) {
      if (typeof entry === "string" && entry !== "" && !seen.has(entry)) {
        seen.add(entry);
        ids.push(entry);
      }
    }
    return ids;
  } catch {
    return [];
  }
}

export function setWatchedAccountIds(settings: SettingsService, serverId: string, ids: readonly string[]): void {
  const unique = [...new Set(ids.filter((id) => id !== ""))];
  settings.set(watchedServerKeys(serverId).users, JSON.stringify(unique));
}

/** Strict form parser for minimum wait days (0..3650 whole numbers only). */
export function parseWatchedMinAgeDays(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= MAX_WATCHED_MIN_AGE_DAYS ? parsed : null;
}

export function watchedMinAgeDays(settings: SettingsService): number {
  return parseWatchedMinAgeDays(settings.get(WATCHED_MIN_AGE_KEY)) ?? DEFAULT_WATCHED_MIN_AGE_DAYS;
}
