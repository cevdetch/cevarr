import { audioQuality, createAlbumImporter } from "../../../core/import/audio/album";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { AlbumFile, AlbumInspection } from "../../../core/import/audio/album";
import { isUnsplit } from "../../../core/import/audio/match";
import { readAudio } from "../../../core/import/audio/read";
import { createMediaFilesRepository } from "../../../core/import/repository";
import { libraryFor } from "../../../core/libraries";
import { usualProfileId } from "../../../core/library/scan/add";
import type { FoundFile } from "../../../core/library/scan/files";
import { ScanMatchError } from "../../../core/library/scan/scanner";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { MatchToAdd } from "../../../core/library/scan/scanner";
import type { MusicBrainzClient, ReleaseGroupDetails } from "../../../core/metadata/musicbrainz";
import type { MusicDeps } from "../../../core/modules";
import { createMusicRepository, MUSIC_PROVIDER, VARIOUS_ARTISTS_ID, yearOf } from "../../../core/music/repository";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { ArtistRow, MusicRepository } from "../../../core/music/repository";

export interface AddAlbumDeps extends Pick<MusicDeps, "db" | "library" | "releases"> {
  readonly musicbrainz: MusicBrainzClient;
}

interface AddedArtist {
  readonly artist: ArtistRow;
  /** The scan brought the artist. */
  readonly isNew: boolean;
}

interface AddedAlbum extends AddedArtist {
  readonly id: number;
}

interface Tools extends AddAlbumDeps {
  readonly music: MusicRepository;
}

/** The artist of an album, added without following it when the library does not have one of them. */
async function artistFor(
  { music, musicbrainz, releases }: Tools,
  group: ReleaseGroupDetails,
  rootFolderId: number | null,
): Promise<AddedArtist> {
  const known = (): ArtistRow | undefined =>
    group.artists.map(({ id }) => music.findArtistByProvider(id)).find((artist) => artist !== null);
  const [first] = group.artists;
  const before = known();
  if (before !== undefined) {
    return { artist: before, isNew: false };
  }
  if (first === undefined) {
    throw new ScanMatchError(`MusicBrainz names no artist for "${group.title}".`);
  }
  const details = await musicbrainz.getArtist(first.id);
  // Various artists have more albums than can be listed.
  const groups = first.id === VARIOUS_ARTISTS_ID ? [] : await musicbrainz.listReleaseGroups(first.id);
  // Another album of the scan can have brought the artist meanwhile.
  const meanwhile = known();
  if (meanwhile !== undefined) {
    return { artist: meanwhile, isNew: false };
  }
  const artist = music.addArtist({
    providerId: first.id,
    name: details.name,
    sortName: details.sortName,
    disambiguation: details.disambiguation,
    aliases: details.aliases,
    follow: "none",
    qualityProfileId: usualProfileId(releases, "music"),
    rootFolderId,
  });
  music.saveCatalogue(artist.id, groups);
  return { artist, isNew: true };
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
  { files, edition, result, saveFiles }: AlbumInspection & Pick<ReturnType<typeof createAlbumImporter>, "saveFiles">,
): void {
  const mediaFiles = createMediaFilesRepository(db);
  const placed = new Set(
    music.listTracks(itemId).flatMap((row) => (row.mediaFileId === null ? [] : [`${row.disc}-${row.position}`])),
  );
  const isFree = ({ disc, position }: { readonly disc: number; readonly position: number }): boolean =>
    !placed.has(`${disc}-${position}`);
  const free = result.pairs.filter(({ track }) => isFree(track));
  const readable = files.filter(({ audio }) => audio.error === null);
  const whole =
    placed.size === 0 &&
    isUnsplit(
      readable.map(({ audio }) => audio),
      edition.tracks,
    );
  if (!whole && free.length === 0) {
    throw new ScanMatchError(
      result.pairs.length === 0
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
        releaseGroup: null,
        sourceDownloadId: null,
      });
    const pair = whole ? undefined : free.find(({ file }) => file === audio);
    return pair === undefined ? [] : [{ fileId: id, track: pair.track }];
  });
  saveFiles(itemId, edition, { links, pinned: false });
}

/** Adds the album when the library does not have it; null when it has. */
async function addMissing(tools: Tools, { providerId, rootFolderId }: MatchToAdd): Promise<AddedAlbum | null> {
  const isKnown = (): boolean => tools.library.findItemByProvider(MUSIC_PROVIDER, providerId) !== null;
  if (isKnown()) {
    return null;
  }
  const group = await tools.musicbrainz.getReleaseGroup(providerId);
  const added = await artistFor(tools, group, rootFolderId);
  return isKnown() ? null : { ...added, id: addItem(tools, group, added.artist) };
}

/** Takes back what the scan added for an album whose files did not go in. */
function takeBack({ db, music }: Tools, { id, artist, isNew }: AddedAlbum): void {
  db.query("DELETE FROM items WHERE id = ?").run(id);
  if (isNew) {
    music.deleteArtist(artist.id);
  }
}

/** Puts an album and its files in the library and returns the item. */
export async function addAlbum(deps: AddAlbumDeps, match: MatchToAdd): Promise<number> {
  const { db, library, musicbrainz } = deps;
  const music = createMusicRepository(db);
  const tools: Tools = { ...deps, music };
  const importer = createAlbumImporter({ library, music, musicbrainz });
  const files = await readAll(match.files);
  const added = await addMissing(tools, match);
  const id = added?.id ?? library.findItemByProvider(MUSIC_PROVIDER, match.providerId)?.id;
  if (id === undefined) {
    throw new ScanMatchError(`"${match.title}" was removed meanwhile.`);
  }
  try {
    // Files the album has prove its edition.
    const hasFiles = music.listTracks(id).some(({ mediaFileId }) => mediaFileId !== null);
    const editionId = hasFiles ? (music.findAlbum(id)?.editionId ?? undefined) : undefined;
    const inspection = await importer.inspectFiles(id, files, editionId);
    db.transaction((): void => {
      placeFiles(tools, id, { ...inspection, saveFiles: importer.saveFiles });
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
