import { audioQuality, createAlbumImporter } from "../../../core/import/audio/album";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { AlbumFile, AlbumImporter, AlbumInspection } from "../../../core/import/audio/album";
import { isUnsplit } from "../../../core/import/audio/match";
import { readAudio } from "../../../core/import/audio/read";
import { createMediaFilesRepository } from "../../../core/import/repository";
import { libraryFor } from "../../../core/libraries";
import { usualProfileId } from "../../../core/library/scan/add";
import type { FoundFile } from "../../../core/library/scan/files";
import { ScanMatchError } from "../../../core/library/scan/scanner";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { MatchToAdd } from "../../../core/library/scan/scanner";
import { MusicBrainzError } from "../../../core/metadata/musicbrainz";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { MusicBrainzClient, ReleaseGroupDetails } from "../../../core/metadata/musicbrainz";
import type { MusicDeps } from "../../../core/modules";
import { loadAlbum } from "../../../core/music/editions";
import { createMusicRepository, MUSIC_PROVIDER, VARIOUS_ARTISTS_ID, yearOf } from "../../../core/music/repository";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { ArtistRow, MusicRepository } from "../../../core/music/repository";

export interface AddAlbumDeps extends Pick<MusicDeps, "db" | "library" | "logger" | "releases"> {
  readonly musicbrainz: MusicBrainzClient;
}

export interface AlbumToAdd extends MatchToAdd {
  /** That of its artist when left out. */
  readonly qualityProfileId?: number;
  /** The edition another app has the files for. */
  readonly editionId?: string;
}

interface AddedArtist {
  readonly artist: ArtistRow;
  /** The scan brought the artist. */
  readonly isNew: boolean;
}

interface AddedAlbum extends AddedArtist {
  readonly id: number;
}

type FilePair = Pick<AlbumInspection["result"]["pairs"][number], "file" | "track">;

interface FilesToPlace extends Pick<AlbumInspection, "files" | "edition"> {
  readonly pairs: readonly FilePair[];
  readonly saveFiles: ReturnType<typeof createAlbumImporter>["saveFiles"];
  /** The release groups by path, when another app knew them. */
  readonly groups: ReadonlyMap<string, string | null>;
}

interface Tools extends AddAlbumDeps {
  readonly music: MusicRepository;
}

/** Adds an artist with the catalogue, when the library does not have it. */
export async function addArtist(
  { db, musicbrainz }: Pick<AddAlbumDeps, "db" | "musicbrainz">,
  artistId: string,
  settings: Pick<ArtistRow, "follow" | "qualityProfileId" | "rootFolderId">,
): Promise<AddedArtist> {
  const music = createMusicRepository(db);
  const details = await musicbrainz.getArtist(artistId);
  // Various artists have more albums than can be listed.
  const groups = details.id === VARIOUS_ARTISTS_ID ? [] : await musicbrainz.listReleaseGroups(details.id);
  // Another album can have brought the artist meanwhile, or MusicBrainz knows it by another id now.
  const known = music.findArtistByProvider(details.id);
  if (known !== null) {
    return { artist: known, isNew: false };
  }
  const artist = music.addArtist({
    providerId: details.id,
    name: details.name,
    sortName: details.sortName,
    disambiguation: details.disambiguation,
    aliases: details.aliases,
    ...settings,
  });
  music.saveCatalogue(artist.id, groups);
  return { artist, isNew: true };
}

/** The artist of an album, added without following it when the library does not have one of them. */
async function artistFor(tools: Tools, group: ReleaseGroupDetails, rootFolderId: number | null): Promise<AddedArtist> {
  const { music, releases } = tools;
  const known = group.artists.map(({ id }) => music.findArtistByProvider(id)).find((artist) => artist !== null);
  const [first] = group.artists;
  if (known !== undefined) {
    return { artist: known, isNew: false };
  }
  if (first === undefined) {
    throw new ScanMatchError(`MusicBrainz names no artist for "${group.title}".`);
  }
  const added = await addArtist(tools, first.id, {
    follow: "none",
    qualityProfileId: usualProfileId(releases, "music"),
    rootFolderId,
  });
  return added;
}

/** Adds the item unmonitored, so that nothing is searched before its files are in place. */
function addItem({ db, library, music, releases }: Tools, group: ReleaseGroupDetails, artist: ArtistRow): number {
  return db.transaction((): number => {
    const { id } = library.upsertItem({
      module: "music",
      type: libraryFor("music").itemType,
      title: group.title,
      sortTitle: group.title,
      year: yearOf(group.firstReleaseDate),
      overview: "",
      posterPath: "",
      provider: MUSIC_PROVIDER,
      providerId: group.id,
      monitor: false,
      rootFolderId: artist.rootFolderId,
      folderPath: "",
    });
    music.addToCatalogue(artist.id, group);
    music.saveAlbum(id, {
      artistId: artist.id,
      artistCredit: group.artistCredit,
      artistIds: group.artists.map((entry) => entry.id),
      primaryType: group.primaryType,
      secondaryTypes: group.secondaryTypes,
      releaseDate: group.firstReleaseDate,
    });
    releases.setItemQualityProfile(id, artist.qualityProfileId);
    return id;
  })();
}

/** The pairs the other app had the files for, and for other files those that fit. */
function pairsOf(inspection: AlbumInspection, files: readonly FoundFile[]): readonly FilePair[] {
  const { files: read, edition, result } = inspection;
  const told = new Map(files.map(({ path, told: known }) => [path, known?.tracks ?? []]));
  const sure = read
    .filter(({ audio }) => audio.error === null)
    .flatMap(({ audio }) => {
      const track = edition.tracks.find(({ trackId }) => (told.get(audio.path) ?? []).includes(trackId));
      return track === undefined ? [] : [{ file: audio, track }];
    });
  return [
    ...sure,
    ...result.pairs.filter((pair) => !sure.some(({ file, track }) => file === pair.file || track === pair.track)),
  ];
}

async function readAll(files: readonly FoundFile[]): Promise<readonly AlbumFile[]> {
  const read: AlbumFile[] = [];
  for (const { path, relativePath } of files) {
    // eslint-disable-next-line no-await-in-loop -- one file at a time is easier on the disk
    read.push({ relativePath, audio: await readAudio(path) });
  }
  return read;
}

/** Stores the files and gives the tracks that have none yet the files that fit them. */
function placeFiles(
  { db, music }: Tools,
  itemId: number,
  { files, edition, pairs, saveFiles, groups }: FilesToPlace,
): void {
  const mediaFiles = createMediaFilesRepository(db);
  const placed = new Set(
    music.listTracks(itemId).flatMap((row) => (row.mediaFileId === null ? [] : [`${row.disc}-${row.position}`])),
  );
  const isFree = ({ disc, position }: { readonly disc: number; readonly position: number }): boolean =>
    !placed.has(`${disc}-${position}`);
  const free = pairs.filter(({ track }) => isFree(track));
  const readable = files.filter(({ audio }) => audio.error === null);
  const whole =
    placed.size === 0 &&
    isUnsplit(
      readable.map(({ audio }) => audio),
      edition.tracks,
    );
  if (!whole && free.length === 0) {
    throw new ScanMatchError(
      pairs.length === 0
        ? "None of these files is a track of this album."
        : "The tracks of this album have files already.",
    );
  }
  const links = readable.flatMap(({ relativePath, audio }) => {
    const { id } =
      mediaFiles.findMediaFileByPath(audio.path) ??
      mediaFiles.createMediaFile({
        itemId,
        path: audio.path,
        relativePath,
        size: audio.size,
        quality: audioQuality(audio),
        codec: null,
        hdr: null,
        language: null,
        releaseGroup: groups.get(audio.path) ?? null,
        sourceDownloadId: null,
      });
    const pair = whole ? undefined : free.find(({ file }) => file === audio);
    return pair === undefined ? [] : [{ fileId: id, track: pair.track }];
  });
  saveFiles(itemId, edition, { links, pinned: false });
}

/** The album in the library, and what was added for it; null when it was there. */
interface AlbumItem {
  readonly id: number;
  readonly added: AddedAlbum | null;
}

async function itemFor(tools: Tools, { providerId, rootFolderId, qualityProfileId }: AlbumToAdd): Promise<AlbumItem> {
  const find = (id: string): number | undefined =>
    tools.library.findItemByProvider(MUSIC_PROVIDER, id, libraryFor("music").itemType)?.id;
  const known = find(providerId);
  if (known !== undefined) {
    return { id: known, added: null };
  }
  const group = await tools.musicbrainz.getReleaseGroup(providerId);
  const artist = await artistFor(tools, group, rootFolderId);
  // It can have come meanwhile, or MusicBrainz knows it by another id now.
  const meanwhile = find(group.id);
  if (meanwhile !== undefined) {
    return { id: meanwhile, added: null };
  }
  const id = addItem(tools, group, artist.artist);
  if (qualityProfileId !== undefined) {
    tools.releases.setItemQualityProfile(id, qualityProfileId);
  }
  return { id, added: { ...artist, id } };
}

/** MusicBrainz does not have this id, or not any more. */
export function isGone(error: unknown): boolean {
  return error instanceof MusicBrainzError && (error.status === 404 || error.status === 400);
}

/** Takes back what the scan added for an album whose files did not go in. */
function takeBack({ db, music }: Tools, { id, artist, isNew }: AddedAlbum): void {
  db.query("DELETE FROM items WHERE id = ?").run(id);
  if (isNew) {
    music.deleteArtist(artist.id);
  }
}

/** Compares the files with the edition that is known for them, or else with those that can fit. */
async function inspect(
  { inspectFiles }: AlbumImporter,
  id: number,
  { files, editionId }: { readonly files: readonly AlbumFile[]; readonly editionId: string | undefined },
): Promise<AlbumInspection> {
  try {
    return await inspectFiles(id, files, editionId);
  } catch (error) {
    if (editionId !== undefined && isGone(error)) {
      return inspectFiles(id, files);
    }
    throw error;
  }
}

/** Puts an album and its files in the library and returns the item. */
export async function addAlbum(deps: AddAlbumDeps, match: AlbumToAdd): Promise<number> {
  const { db, library, musicbrainz } = deps;
  const music = createMusicRepository(db);
  const tools: Tools = { ...deps, music };
  const importer = createAlbumImporter({ library, music, musicbrainz });
  const files = await readAll(match.files);
  const { id, added } = await itemFor(tools, match);
  try {
    // Files the album has prove its edition.
    const hasFiles = music.listTracks(id).some(({ mediaFileId }) => mediaFileId !== null);
    const editionId = hasFiles ? (music.findAlbum(id)?.editionId ?? undefined) : match.editionId;
    const inspection = await inspect(importer, id, { files, editionId });
    db.transaction((): void => {
      placeFiles(tools, id, {
        ...inspection,
        pairs: pairsOf(inspection, match.files),
        saveFiles: importer.saveFiles,
        groups: new Map(match.files.map(({ path, told }) => [path, told?.releaseGroup ?? null])),
      });
      if (added !== null) {
        library.updateItemRootFolder(id, match.rootFolderId);
        library.updateItemMonitor(id, match.monitor);
      }
    })();
  } catch (error) {
    if (added !== null) {
      takeBack(tools, added);
    }
    throw error;
  }
  return id;
}

/** Puts an album without files in the library and returns the item. */
export async function addWantedAlbum(deps: AddAlbumDeps, wanted: AlbumToAdd): Promise<number> {
  const { db, library, logger, musicbrainz } = deps;
  const music = createMusicRepository(db);
  const { id, added } = await itemFor({ ...deps, music }, wanted);
  if (added !== null) {
    try {
      await loadAlbum({ library, music, musicbrainz }, id);
    } catch (error) {
      // The hourly refresh reads what is missing.
      logger.warn("album details not read", { itemId: id, error });
    }
    library.updateItemRootFolder(id, wanted.rootFolderId);
    library.updateItemMonitor(id, wanted.monitor);
  }
  return id;
}
