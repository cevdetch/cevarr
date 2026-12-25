import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import path from "node:path";
import { isSampleOrExtra, namedEpisodes, parseRelease } from "../../core";
import type { Logger } from "../../core/logging";
import { languageMeets, toLanguageCode, toLanguageCodeByName } from "../../core/languages";
import type { SubtitleVariant } from "../../core/matroska";
import { SubtitleProviderError } from "./provider";
import type { SubtitleDownload, SubtitleProvider } from "./provider";
import { isVideoName } from "./sidecars";
import type { SubtitleCandidate, SubtitleWish } from "./types";

/** The subtitle files a release brings along, as one of the sources. */

export const RELEASE_SOURCE_ID = "release";
export const RELEASE_SOURCE_NAME = "Files in the download";

const MAX_FILES = 200;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
/** A file in the imported folder itself is at the first level. */
const MAX_DEPTH = 4;
const SEPARATORS = /[._\-\s()[\]{}]+/u;

export interface ImportedVideo {
  readonly mediaFileId: number;
  /** Where the import took the video from. */
  readonly sourcePath: string;
  readonly title: string;
  /** The release the video came with. */
  readonly releaseName: string;
}

/** What the download holds for one video; `provider` hands out the bytes read. */
export interface ReleaseSubtitles {
  readonly candidates: readonly SubtitleCandidate[];
  readonly provider: SubtitleProvider;
}

interface Found {
  readonly file: string;
  /** Folder names below the imported folder, then the name without its extension. */
  readonly folders: readonly string[];
  readonly stem: string;
  /** In lower case, with its dot. */
  readonly extension: string;
}

interface Tags {
  readonly language: string | null;
  readonly variant: SubtitleVariant;
}

interface Matched extends Found {
  readonly video: ImportedVideo;
  readonly tags: Tags & { readonly language: string };
}

function entriesOf(folder: string, logger: Logger): Dirent[] {
  try {
    return readdirSync(folder, { withFileTypes: true }).toSorted((left, right) =>
      left.name.localeCompare(right.name),
    );
  } catch (error) {
    logger.warn("download folder could not be read", { folder, error });
    return [];
  }
}

/** The files below a folder; symbolic links are neither files nor folders here. */
function findFiles(root: string, folders: readonly string[], logger: Logger): Found[] {
  const folder = path.join(root, ...folders);
  return entriesOf(folder, logger).flatMap((entry) => {
    if (entry.isDirectory()) {
      return folders.length + 1 < MAX_DEPTH
        ? findFiles(root, [...folders, entry.name], logger)
        : [];
    }
    const { name: stem, ext } = path.parse(entry.name);
    return entry.isFile()
      ? [{ file: path.join(folder, entry.name), folders, stem, extension: ext.toLowerCase() }]
      : [];
  });
}

function stemOf(file: string): string {
  return path.parse(file).name.toLowerCase();
}

/** Whether the name is the video's name, with or without more after it. */
function beginsWith(name: string, videoStem: string): boolean {
  const rest = name.toLowerCase().slice(videoStem.length);
  return (
    name.toLowerCase().startsWith(videoStem) && (rest === "" || SEPARATORS.test(rest.charAt(0)))
  );
}

/** Season and episodes a name states, as one comparable text. */
function coordinates(name: string): string | null {
  const named = namedEpisodes(name);
  return named === null || named.episodes.length === 0
    ? null
    : `${String(named.season)}:${named.episodes.toSorted((left, right) => left - right).join(",")}`;
}

function isExtra({ folders, stem }: Found, title: string): boolean {
  return [...folders, stem].some((name) => isSampleOrExtra(name, parseRelease(name), title));
}

/** Whether the download holds this one video and no other, such as a second film. */
function isAlone(files: readonly Found[], { sourcePath, title }: ImportedVideo): boolean {
  return !files.some(
    (found) =>
      isVideoName(found.file) &&
      path.basename(found.file) !== path.basename(sourcePath) &&
      !isExtra(found, title),
  );
}

/** The video a file belongs to; null when nothing says so. */
function videoFor(
  { folders, stem }: Found,
  videos: readonly ImportedVideo[],
  alone: boolean,
): ImportedVideo | null {
  // The longest first, so that a name that is the start of another does not take its files.
  const byLength = videos.toSorted(
    (left, right) => stemOf(right.sourcePath).length - stemOf(left.sourcePath).length,
  );
  const named = byLength.find((video) => beginsWith(stem, stemOf(video.sourcePath)));
  const housed = byLength.find((video) =>
    folders.some((folder) => folder.toLowerCase() === stemOf(video.sourcePath)),
  );
  if (named !== undefined || housed !== undefined) {
    return named ?? housed ?? null;
  }
  const stated = [stem, ...folders.toReversed()]
    .map((name) => coordinates(name))
    .find((entry) => entry !== null);
  const sameEpisode = videos.find(
    (video) => stated !== undefined && coordinates(stemOf(video.sourcePath)) === stated,
  );
  const [only, ...others] = videos;
  if (sameEpisode !== undefined || only === undefined || others.length > 0 || !alone) {
    return sameEpisode ?? null;
  }
  // A file for another episode of the download is not for this one.
  const isOther = stated !== undefined && coordinates(stemOf(only.sourcePath)) !== null;
  return isOther ? null : only;
}

/** A language written as two words, such as `pt-BR` or `Brazilian.Portuguese`. */
function pairedLanguage(first: string, second: string): string | null {
  const tag = /^(?:pt-(?:br|pt)|zh-(?:cn|tw))$/u.test(`${first}-${second}`)
    ? toLanguageCode(`${first}-${second}`)
    : null;
  return tag ?? toLanguageCodeByName(`${first} ${second}`);
}

/**
 * Language and kind from the words of a name, read from its end. With
 * `trailingOnly` the first other word ends the reading, as it is part of a title.
 */
function readTags(words: readonly string[], trailingOnly: boolean): Tags {
  let language: string | null = null;
  let forced = false;
  let sdh = false;
  let hi = false;
  for (let at = words.length - 1; at >= 0; at -= 1) {
    const word = words[at] ?? "";
    const pair = at > 0 ? pairedLanguage(words[at - 1] ?? "", word) : null;
    const single = pair ?? toLanguageCodeByName(word) ?? toLanguageCode(word);
    if (word === "forced" || word === "foreign") {
      forced = true;
    } else if (word === "sdh" || word === "cc") {
      sdh = true;
    } else if (word === "hi") {
      hi = true;
    } else if (single !== null) {
      language ??= single;
      at -= pair === null ? 0 : 1;
    } else if (trailingOnly && !/^\d+$/u.test(word)) {
      break;
    }
  }
  // "hi" is Hindi on its own and the SDH mark beside a language.
  if (hi && language === null) {
    language = "hi";
    hi = false;
  }
  let variant: SubtitleVariant = "normal";
  if (forced) {
    variant = "forced";
  } else if (sdh || hi) {
    variant = "sdh";
  }
  return { language, variant };
}

/** Only what follows the video's name counts. */
function tagsOf(stem: string, video: ImportedVideo): Tags {
  const videoStem = stemOf(video.sourcePath);
  const follows = beginsWith(stem, videoStem);
  const words = stem
    .toLowerCase()
    .slice(follows ? videoStem.length : 0)
    .split(SEPARATORS)
    .filter((word) => word !== "");
  return readTags(words, !follows);
}

function matchFile(
  found: Found,
  { videos, alone }: { readonly videos: readonly ImportedVideo[]; readonly alone: boolean },
  languages: readonly SubtitleWish[],
): Matched[] {
  const video = videoFor(found, videos, alone);
  if (video === null || isExtra(found, video.title)) {
    return [];
  }
  const { language, variant } = tagsOf(found.stem, video);
  return language !== null && languages.some((wish) => languageMeets(language, wish.language))
    ? [{ ...found, video, tags: { language, variant } }]
    : [];
}

function providerOf(files: ReadonlyMap<string, Uint8Array>): SubtitleProvider {
  return {
    id: RELEASE_SOURCE_ID,
    name: RELEASE_SOURCE_NAME,
    enabled: () => true,
    state: () => ({ status: "ready", remaining: null }),
    // eslint-disable-next-line eslint/require-await -- nothing is asked of anyone
    search: async () => null,
    // eslint-disable-next-line eslint/require-await -- the bytes were read during the import
    download: async (fileId): Promise<SubtitleDownload> => {
      const bytes = files.get(fileId);
      if (bytes === undefined) {
        throw new SubtitleProviderError("notFound", "The file was not read");
      }
      return { bytes, remaining: null, resetAt: null };
    },
  };
}

/** Its id is a hash of the content, so that a blocked file stays blocked. */
function candidateOf({ video, tags }: Matched, bytes: Uint8Array): SubtitleCandidate {
  return {
    provider: RELEASE_SOURCE_ID,
    fileId: createHash("sha256").update(bytes).digest("hex"),
    language: tags.language,
    forced: tags.variant === "forced",
    hearingImpaired: tags.variant === "sdh",
    aiTranslated: false,
    machineTranslated: false,
    fileCount: 1,
    season: null,
    episode: null,
    releaseName: video.releaseName,
    // It comes with the video, which is as exact as a match gets.
    hashMatch: true,
    // Among files of one language and kind the largest comes first.
    downloadCount: bytes.byteLength,
    url: "",
  };
}

/**
 * Reads the subtitle files of a downloaded folder for the wanted languages, by
 * video. Synchronous: the download may be removed right after the import.
 * A single file gives nothing, as its folder is shared by all downloads.
 */
export function readReleaseFiles(
  sourcePath: string,
  {
    videos,
    languages,
    logger,
  }: {
    readonly videos: readonly ImportedVideo[];
    readonly languages: readonly SubtitleWish[];
    readonly logger: Logger;
  },
): ReadonlyMap<number, ReleaseSubtitles> {
  const perVideo = new Map<
    number,
    { candidates: SubtitleCandidate[]; files: Map<string, Uint8Array> }
  >();
  if (lstatSync(sourcePath, { throwIfNoEntry: false })?.isDirectory() === true) {
    let count = 0;
    let total = 0;
    const files = findFiles(sourcePath, [], logger);
    const alone = videos.every((video) => isAlone(files, video));
    const matched = files
      .filter((found) => found.extension === ".srt")
      .flatMap((found) => matchFile(found, { videos, alone }, languages));
    for (const match of matched) {
      if (count >= MAX_FILES) {
        break;
      }
      try {
        const { size } = lstatSync(match.file);
        if (size > MAX_FILE_BYTES || total + size > MAX_TOTAL_BYTES) {
          continue;
        }
        const bytes = readFileSync(match.file);
        count += 1;
        total += bytes.byteLength;
        const candidate = candidateOf(match, bytes);
        const entry = perVideo.get(match.video.mediaFileId) ?? {
          candidates: [],
          files: new Map<string, Uint8Array>(),
        };
        entry.candidates.push(candidate);
        entry.files.set(candidate.fileId, bytes);
        perVideo.set(match.video.mediaFileId, entry);
      } catch (error) {
        logger.warn("subtitle file in the download could not be read", { file: match.file, error });
      }
    }
  }
  return new Map(
    [...perVideo].map(([mediaFileId, { candidates, files }]) => [
      mediaFileId,
      { candidates, provider: providerOf(files) },
    ]),
  );
}
