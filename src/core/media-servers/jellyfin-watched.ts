import { fields } from "./http";
import type { MediaServerHttp } from "./http";
import { withoutSlash } from "./paths";
import { MediaServerError } from "./types";
import type { MediaServerLibrary, MediaServerWatched, WatchedAccount, WatchedMediaItem } from "./types";

const PAGE_SIZE = 500;
const MAX_PAGES = 200;

export function toJellyfinUser(value: unknown): WatchedAccount[] {
  const { Id: id, Name: name, Policy: policy } = fields(value);
  return typeof id === "string" && id !== "" && typeof name === "string" && fields(policy).IsDisabled !== true
    ? [{ id, name }]
    : [];
}

/** Reads every active (non-disabled) Jellyfin account from `/Users`. */
export async function listActiveJellyfinUsers(http: MediaServerHttp): Promise<readonly WatchedAccount[]> {
  const users = await http.json("/Users");
  if (!Array.isArray(users)) {
    throw http.foreign();
  }
  return users
    .flatMap((user) => toJellyfinUser(user))
    .toSorted((one, other) => one.name.localeCompare(other.name, undefined, { numeric: true }));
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

/** Reads accounts and per-account video watch state from Jellyfin. Never logs watch data. */
export function createJellyfinWatched(
  http: MediaServerHttp,
  libraries: () => Promise<readonly MediaServerLibrary[]>,
): MediaServerWatched {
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
      const users = await listActiveJellyfinUsers(http);
      return users;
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
          Fields: "Path,MediaSources",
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
          collected.push(...toWatchedItems(entry, folders));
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
