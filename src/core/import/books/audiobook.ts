import path from "node:path";
import type { BookFacts } from "../../releases/books";
import { qualityName } from "../../releases/known-qualities";
import { findQuality } from "../../releases/quality";
import type { Quality, QualityProfile } from "../../releases/types";
import { ImportWaitsError } from "../audio/album";
import { ConfirmableImportError } from "../audio/confirmable-import-error";
import { readAudio } from "../audio/read";
import type { DownloadFile } from "./collect";
import type { ChosenFile } from "./ebook";
import { capped } from "./limits";
import { copiesAmong } from "./copies";
import { discOf, inOrder, withMarkedDiscs } from "./order";
import type { Part } from "./order";
import { fitsByName, namesBook, tagContradiction } from "./verify";

export const AUDIOBOOK_EXTENSIONS: ReadonlySet<string> = new Set(["m4b", "m4a", "mp3", "flac", "ogg", "opus", "aac"]);

const SHORTEST_MS = 10 * 60 * 1000;
const SAMPLE_NAME = /^sample(?:[-._]|$)|[^ ][-._]sample$/iu;
const SAMPLE_FOLDER = /^samples?$/iu;
/** The number of a part or disc, in digits, words or Roman numerals. */
const NUMBER = String.raw`(?:\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|iv|ix|v?i{1,3}|v|x)(?![a-z\d])`;
/** What tells the parts of one album apart. */
const PART_OF_ALBUM = new RegExp(
  String.raw`(?:[([]\s*|\b)(?:dis[ck]|cd|part|chapter)\s*${NUMBER}(?:\s*of\s*${NUMBER})?(?:\s*[)\]])?`,
  "giu",
);
/** A number at the end of an album that counts its files, as in "Title - 01". */
const TRAILING_NUMBER = /(?<!\s)\s*[-–_,]\s*\d{2,3}\s*$/u;
/** The end of a folder name that only numbers a disc. */
const DISC_FOLDER = new RegExp(
  String.raw`(?:(?:^|[\s._\-([])(?:cd|dis[ck]|part)[\s._-]*${NUMBER}[)\]]?|^\d{1,3})$`,
  "iu",
);
function isSample({ name, relativePath }: DownloadFile): boolean {
  return (
    SAMPLE_NAME.test(path.basename(name, path.extname(name))) ||
    relativePath
      .split("/")
      .slice(0, -1)
      .some((folder) => SAMPLE_FOLDER.test(folder))
  );
}

const FORMATS: ReadonlyMap<string, string> = new Map([
  ["m4b", "M4B"],
  ["m4a", "M4B"],
  ["mp3", "MP3"],
  ["flac", "FLAC"],
]);

function qualityOf({ extension }: Pick<DownloadFile, "extension">): Quality {
  return { resolution: FORMATS.get(extension) ?? "Unstated", source: "Audiobook" };
}

/** The quality of a file by its extension, as Cevarr names it. */
export function audiobookQuality(extension: string): string {
  return qualityName(qualityOf({ extension }));
}

function skips(numbers: ReadonlySet<number>): boolean {
  return numbers.size > 0 && Math.max(...numbers) - Math.min(...numbers) + 1 > numbers.size;
}

/** Whether a disc, or a track between others, is not there. */
function hasGap(parts: readonly Part[]): boolean {
  const discs = new Set(parts.flatMap(({ audio }) => audio.tags.disc ?? []));
  const groups = Map.groupBy(parts, ({ audio, folder }) => `${String(audio.tags.disc ?? 1)}/${folder}`);
  return (
    skips(discs) ||
    [...groups.values()].some((group) => {
      const tracks = group.flatMap(({ audio }) => audio.tags.track ?? []);
      return tracks.length === group.length && skips(new Set(tracks));
    })
  );
}

/** The album of a part without what numbers it among the others. */
export function albumName({ audio }: Pick<Part, "audio">): string {
  return capped(audio.tags.album ?? "")
    .replace(PART_OF_ALBUM, "")
    .replace(TRAILING_NUMBER, "")
    .replace(/(?<![\s,:_-])[\s,:_-]+$/u, "")
    .replaceAll(/\s+/gu, " ");
}

function albumsOf(parts: readonly Part[]): ReadonlySet<string> {
  return new Set(parts.map((part) => albumName(part).toLowerCase()));
}

/** The folder of the book a file is in: disc folders count as the one around them. */
export function bookFolder({ folder }: Pick<Part, "folder">): string {
  const name = path.posix.basename(folder);
  const disc = DISC_FOLDER.exec(name);
  return disc === null ? folder : path.posix.join(path.posix.dirname(folder), name.slice(0, disc.index).trim());
}

function copyable(parts: readonly Part[]): Parameters<typeof copiesAmong>[0] {
  return parts.map((part) => ({
    file: part.file,
    folder: part.folder,
    place: `${String(part.audio.tags.disc ?? discOf(part))}.${String(part.audio.tags.track ?? "?")}`,
  }));
}

/** Why the files are not one whole book. Nothing here can be confirmed. */
function problemsOf(parts: readonly Part[]): readonly string[] {
  const problems: string[] = [...copiesAmong(copyable(parts)).certain];
  const albums = albumsOf(parts);
  const named = albums.difference(new Set([""]));
  if (named.size <= 1 && albums.has("") && new Set(parts.map((part) => bookFolder(part))).size > 1) {
    problems.push("The files are in several folders that are not discs, and may be several books.");
  }
  const lengths = parts.map(({ audio }) => audio.format.durationMs);
  const total = lengths.reduce<number>((sum, length) => sum + (length ?? 0), 0);
  if (!lengths.includes(null) && total < SHORTEST_MS) {
    problems.push("All files together are under 10 minutes long.");
  }
  return problems;
}

/** The values the tags state, each once. */
function said(values: readonly (string | null | undefined)[]): readonly string[] {
  return [
    ...new Set(
      values.flatMap((value) => (value === null || value === undefined || value === "" ? [] : [capped(value)])),
    ),
  ];
}

/** Files without an album or title tag have only names to go by. */
function namelessDoubt(parts: readonly Part[], { facts, releaseTitle }: AudiobookWanted): string | null {
  const isNamed = parts.some(({ audio }) => (audio.tags.album ?? audio.tags.title ?? null) !== null);
  const fits = parts.some(({ file, folder }) => {
    const stem = path.basename(file.name, path.extname(file.name));
    return (
      fitsByName({ file: stem, release: releaseTitle }, facts, file.size) ||
      folder.split("/").some((name) => namesBook(name, facts, file.size))
    );
  });
  return isNamed || fits
    ? null
    : "The files state no title, and neither their names nor the download's name this book.";
}

/** Why the set may not be this book whole, which the admin can know better. */
function doubtsOf(parts: readonly Part[], wanted: AudiobookWanted): readonly string[] {
  const { facts } = wanted;
  const nameless = namelessDoubt(parts, wanted);
  const tags = parts.map(({ audio }) => audio.tags);
  const against = tagContradiction(
    {
      albums: said(parts.map((part) => albumName(part))),
      people: said(tags.flatMap((tag) => [tag.artist, tag.albumArtist, tag.composer])),
      titles: said(tags.flatMap((tag) => [tag.album, tag.title])),
    },
    facts,
  );
  const isMixed = albumsOf(parts).difference(new Set([""])).size > 1;
  return [
    ...(isMixed ? ["The files have different album tags, so they may be several books."] : []),
    ...copiesAmong(copyable(parts)).possible,
    ...(hasGap(parts) ? ["A part in the middle of the book is missing."] : []),
    ...(against === null ? [] : [against]),
    ...(nameless === null ? [] : [nameless]),
  ];
}

/** The files of the best format the profile allows; one book is not heard twice. */
function bestFormat(files: readonly DownloadFile[], profile: QualityProfile): readonly DownloadFile[] {
  const rank = (file: DownloadFile): number => findQuality(profile, qualityOf(file));
  const allowed = files.filter((file) => rank(file) >= 0);
  const best = Math.min(...allowed.map((file) => rank(file)));
  if (allowed.length === 0) {
    throw new ImportWaitsError(["The quality profile allows none of the formats in this download."]);
  }
  return allowed.filter((file) => rank(file) === best);
}

async function readParts(files: readonly DownloadFile[]): Promise<readonly Part[]> {
  const parts: Part[] = [];
  for (const file of files) {
    // eslint-disable-next-line no-await-in-loop -- one file at a time is easier on the disk
    const audio = await readAudio(file.path);
    if (audio.locked === true) {
      throw new ImportWaitsError([`"${file.relativePath}" is protected with DRM. Protection is not removed.`]);
    }
    parts.push({ file, audio, folder: path.posix.dirname(file.relativePath) });
  }
  return parts;
}

export interface AudiobookWanted {
  readonly facts: BookFacts;
  readonly profile: QualityProfile;
  /** The download's name. */
  readonly releaseTitle: string;
  /** The admin has seen the doubts and wants the files. */
  readonly confirmed: boolean;
}

/** The audio files of one format, in the order they are heard. */
export async function chooseAudiobook(
  files: readonly DownloadFile[],
  wanted: AudiobookWanted,
): Promise<readonly ChosenFile[]> {
  const { profile, confirmed } = wanted;
  const sample = files.find((file) => isSample(file));
  if (sample !== undefined) {
    throw new ImportWaitsError([`The download holds a sample: "${sample.relativePath}".`]);
  }
  // A protected file of any format refuses the download.
  const every = await readParts(files);
  const best = new Set(bestFormat(files, profile));
  const parts = withMarkedDiscs(every.filter(({ file }) => best.has(file)));
  const unread = parts.find(({ audio }) => audio.error !== null);
  if (unread !== undefined) {
    throw new ImportWaitsError([`"${unread.file.relativePath}" could not be read as audio.`]);
  }
  const problems = problemsOf(parts);
  if (problems.length > 0) {
    throw new ImportWaitsError(problems);
  }
  const ordered = inOrder(parts);
  const doubts = confirmed ? [] : [...doubtsOf(parts, wanted), ...ordered.doubts];
  if (doubts.length > 0) {
    throw new ConfirmableImportError(doubts);
  }
  return ordered.parts.map(({ file }) => ({ file, quality: qualityName(qualityOf(file)) }));
}
