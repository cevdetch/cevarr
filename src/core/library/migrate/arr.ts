import { createMediaServerHttp, fields } from "../../media-servers/http";
import type { Quality } from "../../releases/types";
import { movedPath, oldPath } from "./paths";
import type { OldAppConnection, OldFile, OldProfile } from "./types";
import { oldVideoQuality, oldVideoQualityName } from "./video-quality";

/** What Radarr, Sonarr and Lidarr have in common. */

/** A library of thousands of titles comes in one answer. */
const READ_TIMEOUT_MS = 120_000;

export function textOf(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** A number above zero; the apps write 0 for none. */
export function numberOf(value: unknown): number | null {
  return typeof value === "number" && value > 0 ? value : null;
}

export function listOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

export type ReadList = (path: string) => Promise<readonly unknown[]>;

/** Checks that this app answers and takes the key, and returns what reads its lists. */
export async function connectArr(
  name: string,
  { baseUrl, apiKey }: OldAppConnection,
  version: "v1" | "v3" = "v3",
): Promise<ReadList> {
  const http = createMediaServerHttp({
    name,
    baseUrl,
    authorization: { "X-Api-Key": apiKey },
    signal: new AbortController().signal,
    timeoutMs: READ_TIMEOUT_MS,
  });
  const { appName } = fields(await http.json(`/api/${version}/system/status`));
  if (appName !== name) {
    throw http.foreign();
  }
  return async (path) => {
    const answer: unknown = await http.json(`/api/${version}/${path}`);
    if (!Array.isArray(answer)) {
      throw http.foreign();
    }
    return answer as readonly unknown[];
  };
}

function parentOf(place: string): string {
  return place.slice(0, Math.max(place.lastIndexOf("/"), 1));
}

/** The root folder of a title; one that was moved by hand is in none of the app's. */
export function rootOf(folder: string, rootFolderPath: unknown): string {
  const root = oldPath(textOf(rootFolderPath) ?? "");
  return root !== "" && movedPath(folder, root, "/") !== null ? root : parentOf(folder);
}

/** A video file of the title in this folder; null for what is none. */
export function videoFileOf(value: unknown, folder: string): OldFile | null {
  const { path, relativePath, quality, releaseGroup } = fields(value);
  const relative = textOf(relativePath);
  const place = textOf(path) ?? (relative === null ? null : `${folder}/${relative}`);
  const name = textOf(fields(fields(quality).quality).name);
  return place === null
    ? null
    : {
        path: oldPath(place),
        quality: name === null ? null : oldVideoQualityName(name),
        releaseGroup: textOf(releaseGroup),
      };
}

/** The quality an app calls by this name; null for none. */
type ReadQuality = (name: string) => Quality | null;

/** The qualities a profile takes; some stand in groups. */
function allowedIn(items: readonly unknown[], read: ReadQuality): Quality[] {
  return items.flatMap((entry) => {
    const { allowed, quality, items: inside } = fields(entry);
    if (allowed !== true) {
      return [];
    }
    const members = listOf(inside);
    const names = members.length > 0 ? members.map((member) => fields(member).quality) : [quality];
    return names.flatMap((named) => read(textOf(fields(named).name) ?? "") ?? []);
  });
}

export async function readProfiles(list: ReadList, read: ReadQuality): Promise<readonly OldProfile[]> {
  const profiles = await list("qualityprofile");
  return profiles.flatMap((value) => {
    const { id, name, items } = fields(value);
    return typeof id === "number"
      ? [{ id, name: textOf(name) ?? `Profile ${String(id)}`, qualities: allowedIn(listOf(items), read) }]
      : [];
  });
}

export async function readVideoProfiles(list: ReadList): Promise<readonly OldProfile[]> {
  const profiles = await readProfiles(list, oldVideoQuality);
  return profiles;
}
