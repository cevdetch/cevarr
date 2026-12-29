import path from "node:path";
import type { AudioFile } from "../../../core/import/audio/read";
import { normalizeText } from "../../../core/import/audio/tags";
import type { FoundFile } from "../../../core/library/scan/files";
import type { FoundTitle } from "../../../core/library/scan/titles";

/** What files say about the album they are from. */
export interface AlbumNames {
  readonly title: string;
  readonly artist: string | null;
  readonly year: number | null;
}

export interface ReadFile {
  readonly file: FoundFile;
  readonly audio: AudioFile;
}

export interface FoundAlbum extends AlbumNames {
  readonly releaseGroupId: string | null;
  readonly files: readonly ReadFile[];
}

/** "CD1", "Disc 2 - Live" */
const DISC_FOLDER = /^(?:cd|dis[ck])[\s._-]*\d{1,2}(?![\p{L}\p{N}])/iu;
/** "Album (Disc 1)", "Album CD2" */
const DISC_AT_END = /[\s._\-,:([]+(?:cd|dis[ck])[\s._-]*\d{1,2}[)\]]?$/iu;
const TAG = /\{[^}]*\}|\[[^\]]*\]/gu;
const YEAR_IN_FRONT = /^\(?(?<year>(?:19|20)\d{2})\)?\s*(?:[-–.]\s*|(?<=\))\s*)(?=\S)/u;
const YEAR_BEHIND = /\s*\((?<year>(?:19|20)\d{2})\).*$/u;
const VARIOUS = "Various Artists";
const VARIOUS_NAME = /^(?:va|various|various artists?)$/iu;

/** The folder of an album, whose discs can have folders of their own. */
function albumFolder({ relativePath }: FoundFile): string {
  const folder = path.dirname(relativePath);
  const name = path.basename(folder);
  return DISC_FOLDER.test(name) ? path.dirname(folder) : path.join(path.dirname(folder), name.replace(DISC_AT_END, ""));
}

/** "Artist/Album (2004)", "Artist/2004 - Album" and "Artist - Album (2004) [FLAC]". */
function namesInFolder(folder: string): AlbumNames {
  const parts = folder.split(path.sep).filter((part) => part !== "." && part !== "");
  const own = (parts.at(-1) ?? "").replaceAll(TAG, " ").trim();
  const parent = parts.at(-2) ?? null;
  const year = Number((YEAR_IN_FRONT.exec(own) ?? YEAR_BEHIND.exec(own))?.groups?.year ?? "");
  const bare = own.replace(YEAR_IN_FRONT, "").replace(YEAR_BEHIND, "").trim();
  const cut = bare.indexOf(" - ");
  const front = cut > 0 ? bare.slice(0, cut).trim() : null;
  // Below the folder of the artist a dash only counts when the artist is in front of it.
  const split = front !== null && (parent === null || normalizeText(front) === normalizeText(parent));
  return {
    title: split ? bare.slice(cut + 3).trim() : bare,
    artist: split ? front : parent,
    year: year > 0 ? year : null,
  };
}

/** The files by the folder of their album. */
export function groupAlbums(files: readonly FoundFile[]): readonly FoundTitle[] {
  const folders = Map.groupBy(files, (file) => albumFolder(file));
  return [...folders].map(([folder, inside]) => {
    const { title, year } = namesInFolder(folder);
    return { title, year, files: inside };
  });
}

/** The value most of them have. */
function usual(values: readonly (string | null)[]): string | null {
  const known = values.filter((value) => value !== null);
  const [most] = [...Map.groupBy(known, (value) => normalizeText(value)).values()].toSorted(
    (left, right) => right.length - left.length,
  );
  return most?.[0] ?? null;
}

function withoutDisc(title: string): string {
  return title.replace(DISC_AT_END, "").trim() || title;
}

function artistOf(files: readonly ReadFile[], inFolder: string | null): string | null {
  const albumArtist = usual(files.map(({ audio }) => audio.tags.albumArtist));
  const artists = new Set(files.flatMap(({ audio }) => (audio.tags.artist === null ? [] : [audio.tags.artist])));
  const [only] = artists.size === 1 ? artists : [];
  const artist = albumArtist ?? only ?? inFolder ?? usual([...artists]);
  return artist !== null && VARIOUS_NAME.test(artist.trim()) ? VARIOUS : artist;
}

function albumOf(files: readonly ReadFile[]): FoundAlbum {
  const [first] = files;
  const named = namesInFolder(first === undefined ? "" : albumFolder(first.file));
  const title = usual(files.map(({ audio }) => audio.tags.album));
  return {
    title: title === null ? named.title : withoutDisc(title),
    artist: artistOf(files, named.artist),
    year: files.find(({ audio }) => audio.tags.year !== null)?.audio.tags.year ?? named.year,
    releaseGroupId: files.find(({ audio }) => audio.tags.releaseGroupId !== null)?.audio.tags.releaseGroupId ?? null,
    files,
  };
}

/** The albums the files of one folder are from, by their tags. */
export function splitAlbums(files: readonly ReadFile[]): readonly FoundAlbum[] {
  const named = ({ audio: { tags } }: ReadFile): string | null =>
    tags.album === null ? null : `${normalizeText(withoutDisc(tags.album))} ${normalizeText(tags.albumArtist ?? "")}`;
  const idsOf = new Map<string | null, Set<string>>();
  for (const read of files) {
    const { releaseGroupId } = read.audio.tags;
    if (releaseGroupId !== null) {
      idsOf.set(named(read), (idsOf.get(named(read)) ?? new Set()).add(releaseGroupId));
    }
  }
  const groups = Map.groupBy(files, (read) => {
    const name = named(read);
    const [id, ...others] = idsOf.get(name) ?? [];
    // A track without the id belongs to the album its name says.
    return read.audio.tags.releaseGroupId ?? (others.length === 0 ? id : undefined) ?? name;
  });
  const untagged = groups.get(null) ?? [];
  groups.delete(null);
  const [only, ...more] = groups.values();
  if (untagged.length === 0) {
    return [...groups.values()].map((group) => albumOf(group));
  }
  return only !== undefined && more.length === 0
    ? [albumOf([...only, ...untagged])]
    : [...groups.values(), untagged].map((group) => albumOf(group));
}
