import { fields } from "./http";
import type { MediaServerHttp } from "./http";
import { withoutSlash } from "./paths";
import { MediaServerError } from "./types";
import type { MediaServerLibrary, MediaServerWatched, WatchedAccount, WatchedMediaItem } from "./types";

const PAGE_SIZE = 500;
const MAX_PAGES = 200;

function normalizeSeparators(value: string): string {
  return value.replaceAll("\\", "/").replace(/\/+$/u, "");
}

function relativeToFolders(itemPath: string, folders: readonly string[]): string | null {
  const normalized = normalizeSeparators(itemPath);
  let best: string | null = null;
  for (const folder of folders) {
    if (folder === "") {
      continue;
    }
    const prefix = `${folder}/`;
    if (normalized.startsWith(prefix) && (best === null || folder.length > best.length)) {
      best = folder;
    }
  }
  return best === null ? null : normalized.slice(best.length + 1);
}

function toAccount(value: unknown): WatchedAccount[] {
  const { Id: id, Name: name, Policy: policy } = fields(value);
  return typeof id === "string" && id !== "" && typeof name === "string" && fields(policy).IsDisabled !== true
    ? [{ id, name }]
    : [];
}

function parsePlayedAt(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function toWatchedItem(value: unknown, folders: readonly string[]): WatchedMediaItem[] {
  const { Path: rawPath, UserData: rawUserData } = fields(value);
  if (typeof rawPath !== "string" || rawPath.trim() === "") {
    return [];
  }
  const userData = fields(rawUserData);
  // Require explicit Played boolean so omitted UserData is never misread as unwatched/not-in-progress.
  if (typeof userData.Played !== "boolean") {
    return [];
  }
  const ticks = userData.PlaybackPositionTicks;
  const inProgress = typeof ticks === "number" && Number.isFinite(ticks) && ticks > 0;
  return [
    {
      path: withoutSlash(rawPath),
      relPath: relativeToFolders(rawPath, folders),
      played: userData.Played,
      inProgress,
      lastPlayedAt: parsePlayedAt(userData.LastPlayedDate),
    },
  ];
}

/** Reads accounts and per-account video watch state from Jellyfin. Never logs watch data. */
export function createJellyfinWatched(
  http: MediaServerHttp,
  libraries: () => Promise<readonly MediaServerLibrary[]>,
): MediaServerWatched {
  let cachedFolders: readonly string[] | null = null;

  async function serverFolders(): Promise<readonly string[]> {
    if (cachedFolders !== null) {
      return cachedFolders;
    }
    const found = await libraries();
    cachedFolders = found.flatMap((library) => library.folders.map((folder) => normalizeSeparators(folder)));
    return cachedFolders;
  }

  return {
    async accounts(): Promise<readonly WatchedAccount[]> {
      const body = await http.json("/Users");
      if (!Array.isArray(body)) {
        throw http.foreign();
      }
      return body
        .flatMap((entry) => toAccount(entry))
        .toSorted((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }));
    },

    async itemsForAccount(accountId): Promise<readonly WatchedMediaItem[]> {
      const folders = await serverFolders();
      const collected: WatchedMediaItem[] = [];
      let startIndex = 0;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const query = new URLSearchParams({
          userId: accountId,
          Recursive: "true",
          IncludeItemTypes: "Movie,Episode",
          EnableUserData: "true",
          Fields: "Path",
          StartIndex: String(startIndex),
          Limit: String(PAGE_SIZE),
        });
        // eslint-disable-next-line eslint/no-await-in-loop -- sequential pagination over Jellyfin pages
        const body = fields(await http.json(`/Items?${query.toString()}`));
        const rawItems = body.Items;
        if (!Array.isArray(rawItems)) {
          throw http.foreign();
        }
        for (const entry of rawItems) {
          collected.push(...toWatchedItem(entry, folders));
        }
        startIndex += rawItems.length;
        const total = typeof body.TotalRecordCount === "number" ? body.TotalRecordCount : null;
        if (total !== null) {
          if (startIndex >= total) {
            return collected;
          }
          if (rawItems.length === 0) {
            throw new MediaServerError("Jellyfin stopped returning items before finishing the list.");
          }
        } else if (rawItems.length === 0 || rawItems.length < PAGE_SIZE) {
          return collected;
        }
      }
      throw new MediaServerError("Jellyfin returned too many items to read safely.");
    },
  };
}
