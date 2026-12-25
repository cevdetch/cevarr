import { namedEpisodes } from "../../core";
import { BadZipError, bytesSource, unzipEntry, zipEntries } from "../../core/zip";
import type { ZipEntry } from "../../core/zip";

/** Reads the one subtitle of a zip file, without unpacking the rest. */

const MAX_ENTRIES = 500;
const MAX_ENTRY_BYTES = 5 * 1024 * 1024;

export interface WantedEpisode {
  readonly season: number;
  readonly episode: number;
}

export type ZipSubtitle =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly reason: string };

function isSubtitle({ name }: ZipEntry): boolean {
  const parts = name.split(/[/\\]/u);
  return (
    /\.srt$/iu.test(name) && !parts.includes("__MACOSX") && parts.at(-1)?.startsWith(".") !== true
  );
}

function namedIn({ name }: ZipEntry): ReturnType<typeof namedEpisodes> {
  return namedEpisodes((name.split(/[/\\]/u).at(-1) ?? "").slice(0, -".srt".length));
}

/** Whether the name states this very episode. */
function isEpisode(entry: ZipEntry, { season, episode }: WantedEpisode): boolean {
  const named = namedIn(entry);
  return named?.season === season && named.episodes.includes(episode);
}

/** Whether the name states some other season or episode. */
function isAnother(entry: ZipEntry, { season, episode }: WantedEpisode): boolean {
  const named = namedIn(entry);
  return (
    named !== null &&
    (named.season !== season || (named.episodes.length > 0 && !named.episodes.includes(episode)))
  );
}

function choose(entries: readonly ZipEntry[], wanted: WantedEpisode | null): ZipEntry {
  const subtitles = entries.filter((entry) => isSubtitle(entry));
  const [only] = subtitles;
  if (only === undefined) {
    throw new BadZipError("The zip file has no subtitle");
  }
  if (subtitles.length === 1) {
    if (wanted !== null && isAnother(only, wanted)) {
      throw new BadZipError("The zip file holds another episode");
    }
    return only;
  }
  const matching = wanted === null ? [] : subtitles.filter((entry) => isEpisode(entry, wanted));
  const [match] = matching;
  if (matching.length !== 1 || match === undefined) {
    throw new BadZipError("The zip file holds several subtitles");
  }
  return match;
}

/** The single subtitle, or among several the one that names the wanted episode. */
export function subtitleFromZip(bytes: Uint8Array, wanted: WantedEpisode | null): ZipSubtitle {
  const source = bytesSource(bytes);
  try {
    const entry = choose(zipEntries(source, MAX_ENTRIES), wanted);
    const limit = { maxBytes: MAX_ENTRY_BYTES, tooLarge: "The subtitle file is over 5 MiB" };
    return { ok: true, bytes: unzipEntry(source, entry, limit) };
  } catch (error) {
    // Anything else is a read past the end or data that does not inflate.
    return {
      ok: false,
      reason: error instanceof BadZipError ? error.message : "The zip file is damaged",
    };
  }
}
