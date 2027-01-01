import { fields } from "./http";
import type { MediaServerHttp } from "./http";
import { withoutSlash } from "./paths";
import { MediaServerError } from "./types";
import type { MediaServerLibrary, MediaServerWatched, WatchedAccount, WatchedMediaItem } from "./types";

const PAGE_SIZE = 500;
const MAX_ITEM_PAGES = 200;
const MAX_USER_PAGES = 20;

export interface MediaBrowserWatchedOptions {
  readonly serverName: string;
  readonly http: MediaServerHttp;
  readonly libraries: () => Promise<readonly MediaServerLibrary[]>;
  readonly usersEndpoint: "users" | "users-query";
  readonly itemsPath: (accountId: string, query: URLSearchParams) => string;
}

export function toMediaBrowserUser(value: unknown): WatchedAccount[] {
  const { Id: id, Name: name, Policy: policy } = fields(value);
  return typeof id === "string" && id !== "" && typeof name === "string" && fields(policy).IsDisabled !== true
    ? [{ id, name }]
    : [];
}

function uniqueSortedUsers(users: readonly WatchedAccount[]): readonly WatchedAccount[] {
  const seen = new Set<string>();
  const unique: WatchedAccount[] = [];
  for (const user of users) {
    if (!seen.has(user.id)) {
      seen.add(user.id);
      unique.push(user);
    }
  }
  return unique.toSorted((one, other) => one.name.localeCompare(other.name, undefined, { numeric: true }));
}

async function paginateQueryResult<T>(options: {
  readonly http: MediaServerHttp;
  readonly serverName: string;
  readonly noun: string;
  readonly maxPages: number;
  readonly pathFor: (startIndex: number, limit: number) => string;
  readonly mapEntry: (entry: unknown) => readonly T[];
}): Promise<readonly T[]> {
  const { http, serverName, noun, maxPages, pathFor, mapEntry } = options;
  const collected: T[] = [];
  let startIndex = 0;
  for (let page = 0; page < maxPages; page += 1) {
    // eslint-disable-next-line eslint/no-await-in-loop -- sequential pagination over media server pages
    const body = fields(await http.json(pathFor(startIndex, PAGE_SIZE)));
    const rawItems = body.Items;
    if (!Array.isArray(rawItems)) {
      throw http.foreign();
    }
    for (const entry of rawItems) {
      collected.push(...mapEntry(entry));
    }
    startIndex += rawItems.length;
    const total =
      typeof body.TotalRecordCount === "number" && Number.isFinite(body.TotalRecordCount)
        ? body.TotalRecordCount
        : null;
    if (total !== null) {
      if (startIndex >= total) {
        return collected;
      }
      if (rawItems.length === 0) {
        throw new MediaServerError(`${serverName} stopped returning ${noun} before finishing the list.`);
      }
    } else if (rawItems.length === 0 || rawItems.length < PAGE_SIZE) {
      return collected;
    }
  }
  throw new MediaServerError(`${serverName} returned too many ${noun} to read safely.`);
}

/** Reads every active (non-disabled) Jellyfin account from `/Users`. */
export async function listActiveJellyfinUsers(http: MediaServerHttp): Promise<readonly WatchedAccount[]> {
  const users = await http.json("/Users");
  if (!Array.isArray(users)) {
    throw http.foreign();
  }
  return uniqueSortedUsers(users.flatMap((user) => toMediaBrowserUser(user)));
}

/** Reads every active (non-disabled) Emby account from paginated `/Users/Query`. */
async function listActiveEmbyUsers(http: MediaServerHttp, serverName: string): Promise<readonly WatchedAccount[]> {
  const users = await paginateQueryResult({
    http,
    serverName,
    noun: "accounts",
    maxPages: MAX_USER_PAGES,
    pathFor: (startIndex, limit) => {
      const query = new URLSearchParams({
        IsDisabled: "false",
        StartIndex: String(startIndex),
        Limit: String(limit),
      });
      return `/Users/Query?${query.toString()}`;
    },
    mapEntry: (entry) => toMediaBrowserUser(entry),
  });
  return uniqueSortedUsers(users);
}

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

function parsePlayedAt(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") {
    return null;
  }
  const parsed = Date.parse(value);
  // Ignore pre-epoch placeholders such as .NET DateTime.MinValue ("0001-01-01T00:00:00Z").
  return Number.isFinite(parsed) && parsed > 0 ? new Date(parsed).toISOString() : null;
}

function collectItemPaths(record: Readonly<Record<string, unknown>>): readonly string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  const add = (candidate: unknown): void => {
    if (typeof candidate !== "string" || candidate.trim() === "") {
      return;
    }
    const normalized = withoutSlash(candidate);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      paths.push(normalized);
    }
  };
  add(record.Path);
  if (Array.isArray(record.MediaSources)) {
    for (const source of record.MediaSources) {
      add(fields(source).Path);
    }
  }
  return paths;
}

function toWatchedItems(value: unknown, folders: readonly string[]): WatchedMediaItem[] {
  const record = fields(value);
  const paths = collectItemPaths(record);
  if (paths.length === 0) {
    return [];
  }
  const userData = fields(record.UserData);
  const played = typeof userData.Played === "boolean" ? userData.Played : null;
  const ticks = userData.PlaybackPositionTicks;
  const inProgress = played !== null && typeof ticks === "number" && Number.isFinite(ticks) && ticks > 0;
  const lastPlayedAt = played === null ? null : parsePlayedAt(userData.LastPlayedDate);
  return paths.map((itemPath) => ({
    path: itemPath,
    relPath: relativeToFolders(itemPath, folders),
    played,
    inProgress,
    lastPlayedAt,
  }));
}

/** Reads accounts and per-account video watch state from Jellyfin or Emby. Never logs watch data. */
export function createMediaBrowserWatched(options: MediaBrowserWatchedOptions): MediaServerWatched {
  const { serverName, http, libraries, usersEndpoint, itemsPath } = options;
  let pendingFolders: Promise<readonly string[]> | null = null;

  async function loadFolders(): Promise<readonly string[]> {
    try {
      const found = await libraries();
      return found.flatMap((library) => library.folders.map((folder) => normalizeSeparators(folder)));
    } catch (error) {
      pendingFolders = null;
      throw error;
    }
  }

  async function serverFolders(): Promise<readonly string[]> {
    pendingFolders ??= loadFolders();
    const folders = await pendingFolders;
    return folders;
  }

  return {
    async accounts(): Promise<readonly WatchedAccount[]> {
      const users =
        usersEndpoint === "users-query"
          ? await listActiveEmbyUsers(http, serverName)
          : await listActiveJellyfinUsers(http);
      return users;
    },

    async itemsForAccount(accountId): Promise<readonly WatchedMediaItem[]> {
      const folders = await serverFolders();
      const collected = await paginateQueryResult({
        http,
        serverName,
        noun: "items",
        maxPages: MAX_ITEM_PAGES,
        pathFor: (startIndex, limit) => {
          const query = new URLSearchParams({
            Recursive: "true",
            IncludeItemTypes: "Movie,Episode",
            EnableUserData: "true",
            Fields: "Path,MediaSources",
            StartIndex: String(startIndex),
            Limit: String(limit),
          });
          return itemsPath(accountId, query);
        },
        mapEntry: (entry) => toWatchedItems(entry, folders),
      });
      return collected;
    },
  };
}
