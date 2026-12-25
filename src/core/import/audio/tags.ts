import { lstat } from "node:fs/promises";
import nodePath from "node:path";
import { MediaFile, parseFile, updateFile } from "music-metadata/node";
import type { IAudioMetadata } from "music-metadata/node";
import { normalizeTitle } from "../../releases/matcher";
import type { AudioFile } from "./read";

/** The tags of one track as the edition has them. A null or empty value is left as it is. */
export interface WantedTags {
  readonly album: string;
  readonly albumArtist: string;
  readonly artist: string;
  readonly title: string;
  readonly track: number;
  readonly trackTotal: number;
  readonly disc: number;
  readonly discTotal: number;
  readonly date: string | null;
  readonly releaseId: string | null;
  readonly releaseGroupId: string | null;
  readonly recordingId: string | null;
  readonly trackId: string | null;
  readonly artistIds: readonly string[];
  readonly albumArtistIds: readonly string[];
}

const WRITABLE_EXTENSIONS: ReadonlySet<string> = new Set([".flac", ".mp3", ".m4a"]);

/** Whether tags can be written to a file of this name. */
export function canWriteTags(name: string): boolean {
  return WRITABLE_EXTENSIONS.has(nodePath.extname(name).toLowerCase());
}

/** Text as compared between tags and edition: case, accents and punctuation do not count. */
export function normalizeText(value: string): string {
  // A title can be punctuation only, such as "!!!".
  return normalizeTitle(value) || value.trim().toLowerCase();
}

function agrees(tag: string | null, wanted: string): boolean {
  return tag !== null && normalizeText(tag) === normalizeText(wanted);
}

/** Whether album, album artist, title or a number differs from the edition. */
export function tagsNeedCorrection(file: AudioFile, wanted: WantedTags): boolean {
  const { tags, fromName } = file;
  // Numbers read from names are not in the file. A lone disc needs no number.
  const track = fromName.track ? null : tags.track;
  const disc = fromName.disc ? null : tags.disc;
  return !(
    agrees(tags.album, wanted.album) &&
    agrees(tags.albumArtist, wanted.albumArtist) &&
    agrees(tags.title, wanted.title) &&
    track === wanted.track &&
    (disc ?? (wanted.discTotal === 1 ? 1 : null)) === wanted.disc
  );
}

type Value = string | number | string[];

/** The wanted values under the names the tag library uses; it drops unknown names silently. */
function patchOf(wanted: WantedTags, { common }: IAudioMetadata): Record<string, Value> {
  const values: Record<string, Value | null> = {
    album: wanted.album,
    albumArtist: wanted.albumArtist,
    artist: wanted.artist,
    title: wanted.title,
    trackNumber: wanted.track,
    trackTotal: wanted.trackTotal,
    discNumber: wanted.disc,
    discTotal: wanted.discTotal,
    date: wanted.date,
    mbReleaseId: wanted.releaseId,
    mbReleaseGroupId: wanted.releaseGroupId,
    mbRecordingId: wanted.recordingId,
    mbReleaseTrackId: wanted.trackId,
    mbArtistId: [...wanted.artistIds],
    mbAlbumArtistId: [...wanted.albumArtistIds],
    // Lists of names that are already there would otherwise keep the old names.
    artists: common.artists === undefined ? null : [wanted.artist],
    albumArtists: common.albumArtists === undefined ? null : [wanted.albumArtist],
  };
  return Object.fromEntries(
    Object.entries(values).filter(
      (entry): entry is [string, Value] => entry[1] !== null && String(entry[1]) !== "",
    ),
  );
}

async function save(
  path: string,
  before: IAudioMetadata,
  patch: Record<string, Value>,
): Promise<void> {
  const { tagTypes } = before.format;
  if (tagTypes.includes("ID3v2.2")) {
    // Version 2.2 can only be replaced; a loaded file keeps what it held.
    const file = await MediaFile.open(path);
    Object.assign(file.metadata.common, patch);
    await file.save({ replaceId3: true });
    return;
  }
  const older = tagTypes.includes("ID3v2.3");
  await updateFile(path, patch, older ? { id3Version: 3, id3v23Separator: "; " } : {});
}

function arrived(found: unknown, wanted: Value): boolean {
  if (Array.isArray(wanted)) {
    // Version 2.3 joins several values into one.
    const list = Array.isArray(found) ? found.join("; ") : "";
    return list === wanted.join("; ");
  }
  return found === wanted;
}

/**
 * Corrects the tags of a copy and keeps every other tag and picture. A file with
 * other hard links is refused: writing would change the download being seeded.
 * Which formats can be written is up to the caller, see `canWriteTags`.
 */
export async function writeTags(copyPath: string, wanted: WantedTags): Promise<void> {
  const info = await lstat(copyPath);
  if (!info.isFile() || info.nlink > 1) {
    throw new Error("Tags are only written to a copy, not to a link.");
  }
  const before = await parseFile(copyPath, { skipCovers: true });
  const patch = patchOf(wanted, before);
  await save(copyPath, before, patch);
  const { common } = await parseFile(copyPath, { skipCovers: true });
  const found = new Map<string, unknown>(Object.entries(common));
  const lost = Object.keys(patch).filter((key) => !arrived(found.get(key), patch[key] ?? ""));
  if (lost.length > 0) {
    throw new Error(`These tags were not written: ${lost.join(", ")}.`);
  }
}
