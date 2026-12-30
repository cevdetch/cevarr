import type { Database } from "bun:sqlite";
import path from "node:path";
import { qualityName } from "../../releases/known-qualities";
import { findNumbered, numberedEpisodes } from "../../releases/numbered-episodes";
import { parseRelease } from "../../releases/parser";
import { videoFileQuality } from "../../releases/video-file";
import { loadSeries } from "../../releases/wanted";
import type { ItemRow, LibraryRepository } from "../repository";
import { versionOfFile } from "../version-names";
import { createVersionsRepository } from "../versions";
import type { FoundFile } from "./files";
import { titleIn } from "./titles";
import type { ScannedType } from "./titles";

export interface FilesToPlace {
  readonly type: ScannedType;
  readonly year: number | null;
  readonly files: readonly FoundFile[];
  /** The further version all the files are of; by their names when left out. */
  readonly versionId?: number;
}

interface StoredFile {
  readonly id: number;
  readonly byHand: number;
  readonly linked: number;
}

interface FileDeps {
  readonly db: Database;
  readonly library: LibraryRepository;
  /** The library file at a path. */
  readonly stored: (path: string) => StoredFile | null;
}

type NewEpisode = Parameters<LibraryRepository["upsertSeries"]>[1]["seasons"][number]["episodes"][number];

/** Whether more than the name of an item is known. */
export function hasDetails(library: LibraryRepository, item: ItemRow | null): boolean {
  if (item === null || (item.overview === "" && item.posterPath === "")) {
    return false;
  }
  // The seasons are fetched after the rest, and can fail by themselves.
  return item.type !== "series" || library.findSeasonsBySeries(item.id).length > 0;
}

/** What the name of a file says about it, with its folder for what is missing. */
export function fileFacts(
  relativePath: string,
  type: ScannedType,
): Record<"quality" | "codec" | "hdr" | "releaseGroup", string | null> {
  const { dir, name } = path.parse(relativePath);
  // A movie can be called "Cam" or "Web", so its title is left out.
  const [file, folder] = [name, path.basename(dir)].map((text) => (type === "movie" ? titleIn(text).rest : text));
  const own = parseRelease(file ?? "");
  const around = parseRelease(folder ?? "");
  const quality = videoFileQuality(own, folder ?? "");
  // The end of "Spider-Man" is no group, so a name has to tell what the video is like first.
  const [group] = [own, around].flatMap(({ releaseGroup, resolution, source, codec, title }) =>
    releaseGroup !== null && (resolution ?? source ?? codec ?? (title.startsWith("[") ? title : null)) !== null
      ? [releaseGroup]
      : [],
  );
  return {
    quality: quality === null ? null : qualityName(quality),
    codec: own.codec ?? around.codec,
    hdr: own.hdr ?? around.hdr,
    releaseGroup: group ?? null,
  };
}

function addFiles({ db, stored }: FileDeps, itemId: number, { files, type, versionId }: FilesToPlace): void {
  const versions = createVersionsRepository(db).ofItems([itemId]);
  const insert = db.prepare(
    `INSERT INTO media_files (item_id, path, relative_path, size, quality, codec, hdr, release_group, version_id, imported_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const now = new Date().toISOString();
  for (const { path: place, relativePath, size, told } of files) {
    if (stored(place) === null) {
      const { quality, codec, hdr, releaseGroup } = fileFacts(relativePath, type);
      insert.run(
        itemId,
        place,
        relativePath,
        size,
        told?.quality ?? quality,
        codec,
        hdr,
        told?.releaseGroup ?? releaseGroup,
        versionId ?? versionOfFile(place, versions)?.id ?? null,
        now,
      );
    }
  }
}

/** The episodes the names of these files give and the series does not have, by season. */
function namedEpisodes(
  { library, stored }: FileDeps,
  itemId: number,
  files: readonly FoundFile[],
): ReadonlyMap<number, ReadonlyMap<number, NewEpisode>> {
  const { episodes, seasonNumbers } = loadSeries(library, itemId);
  const known = new Set(
    episodes.map(({ seasonId, episodeNumber }) => `${String(seasonNumbers.get(seasonId))}:${String(episodeNumber)}`),
  );
  const bySeason = new Map<number, Map<number, NewEpisode>>();
  for (const { path: place } of files) {
    const title = path.basename(place);
    // The name of a file set by hand is not read.
    const named = stored(place)?.byHand === 1 ? null : numberedEpisodes(title, null);
    if (typeof named?.season !== "number") {
      continue;
    }
    const inSeason = bySeason.get(named.season) ?? new Map<number, NewEpisode>();
    for (const episodeNumber of named.episodes) {
      // S00E00 is no episode.
      if (named.season + episodeNumber > 0 && !known.has(`${String(named.season)}:${String(episodeNumber)}`)) {
        inSeason.set(episodeNumber, {
          episodeNumber,
          absoluteNumber: null,
          title,
          airDate: null,
          overview: "",
          stillPath: "",
          monitored: true,
        });
        bySeason.set(named.season, inSeason);
      }
    }
  }
  return bySeason;
}

/** Stands in for the details of a series that could not be fetched. */
function addNamedEpisodes(deps: FileDeps, itemId: number, { files, year }: FilesToPlace): void {
  const { library } = deps;
  const known = new Map(library.findSeasonsBySeries(itemId).map((season) => [season.seasonNumber, season]));
  library.upsertSeries(itemId, {
    itemId,
    network: "",
    firstAirDate: year === null ? null : `${String(year)}-01-01`,
    status: "",
    tvdbId: null,
    seasons: [...namedEpisodes(deps, itemId, files)].map(([seasonNumber, episodes]) => {
      const { title, overview, posterPath } = known.get(seasonNumber) ?? {
        title: `Season ${String(seasonNumber)}`,
        overview: "",
        posterPath: "",
      };
      return { seasonNumber, title, overview, posterPath, monitored: true, episodes: [...episodes.values()] };
    }),
  });
}

function linkFiles({ db, library, stored }: FileDeps, itemId: number, files: readonly FoundFile[]): void {
  const link = db.prepare("INSERT OR IGNORE INTO episode_files (media_file_id, episode_id) VALUES (?, ?)");
  const series = loadSeries(library, itemId);
  for (const { path: place } of files) {
    const file = stored(place);
    // A file that has links, or was set by hand, keeps exactly those.
    if (file === null || file.byHand === 1 || file.linked === 1) {
      continue;
    }
    const named = numberedEpisodes(path.basename(place), series.counted);
    for (const number of named?.episodes ?? []) {
      const episode = findNumbered(series, named?.season ?? null, number);
      if (episode !== null) {
        link.run(file.id, episode.id);
      }
    }
  }
}

/** Puts files in the library as those of the item; what it has already stays as it is. */
export function placeFiles({ db, library }: Omit<FileDeps, "stored">, itemId: number, title: FilesToPlace): void {
  const row = db.prepare<StoredFile, [string]>(
    `SELECT id, episodes_by_hand AS byHand,
            EXISTS (SELECT 1 FROM episode_files WHERE media_file_id = media_files.id) AS linked
     FROM media_files WHERE path = ?`,
  );
  const deps: FileDeps = { db, library, stored: (place) => row.get(place) };
  db.transaction(() => {
    addFiles(deps, itemId, title);
    if (title.type === "series") {
      if (!hasDetails(library, library.findItemById(itemId))) {
        addNamedEpisodes(deps, itemId, title);
      }
      linkFiles(deps, itemId, title.files);
    }
  })();
}
