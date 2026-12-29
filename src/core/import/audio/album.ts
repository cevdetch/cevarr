/* eslint-disable import/max-dependencies -- joins files, tags, editions and covers */
import { constants } from "node:fs";
import { copyFile, readdir } from "node:fs/promises";
import path from "node:path";
import { IMPORT_WAITS } from "../../downloads/types";
import type { ItemRow, LibraryRepository } from "../../library/repository";
import type { Logger } from "../../logging";
import type { CoverArt } from "../../metadata/cover-art";
import { audioTrackCount, isCensored } from "../../metadata/musicbrainz";
import type { Edition, EditionDetails, MusicBrainzClient } from "../../metadata/musicbrainz";
import { editionLabel, loadAlbum } from "../../music/editions";
import type { AlbumRow, MusicRepository } from "../../music/repository";
import { musicQualityOf } from "../../releases/music-quality";
import { buildDestinationPath, clipName, renderName } from "../naming";
import type { Placement, PlacementPlan } from "../planner";
import type { ImportMode } from "../types";
import { collectAudio } from "./collect";
import { bestEdition, matchTracks } from "./match";
import type { EditionTrack, MatchResult } from "./match";
import { readAudio } from "./read";
import type { AudioFile } from "./read";
import { canWriteTags, tagsNeedCorrection, writeTags } from "./tags";
import type { WantedTags } from "./tags";

/** Every try costs a second at MusicBrainz, and most pressings share their tracks. */
const MOST_EDITIONS = 8;

/** The import needs a decision by the admin. Trying it again changes nothing. */
export class ImportWaitsError extends Error {
  public override readonly name: string = "ImportWaitsError";
  public readonly reasons: readonly string[];

  public constructor(reasons: readonly string[]) {
    super(`${IMPORT_WAITS} ${reasons.join(" ")}`);
    this.reasons = reasons;
  }
}

interface ComparedEdition {
  readonly id: string;
  readonly label: string;
  readonly tracks: readonly EditionTrack[];
}

/** A file of the library and the track it holds. */
interface TrackLink {
  readonly fileId: number;
  readonly track: EditionTrack;
}

export interface AlbumFile {
  /** From the download folder. */
  readonly relativePath: string;
  readonly audio: AudioFile;
}

export interface AlbumInspection {
  readonly files: readonly AlbumFile[];
  readonly edition: ComparedEdition;
  readonly result: MatchResult;
}

/** What the admin decided: an edition, and the track of each file by its relative path. */
export interface AlbumChoice {
  readonly editionId: string;
  readonly tracks: ReadonlyMap<string, string>;
}

export interface AlbumImporter {
  /** Compares files with the album, or with one edition when it is given. */
  readonly inspect: (itemId: number, sourcePath: string, editionId?: string) => Promise<AlbumInspection>;
  /** The same for files that were read already. */
  readonly inspectFiles: (itemId: number, files: readonly AlbumFile[], editionId?: string) => Promise<AlbumInspection>;
  /** Makes the edition the one of the album and gives its tracks their files. */
  readonly saveFiles: (
    itemId: number,
    edition: ComparedEdition,
    files: { readonly links: readonly TrackLink[]; readonly pinned: boolean },
  ) => void;
  readonly plan: (input: {
    readonly item: ItemRow;
    readonly sourcePath: string;
    readonly rootFolder: string;
    readonly mode: ImportMode;
    readonly choice?: AlbumChoice;
  }) => Promise<PlacementPlan>;
}

export interface AlbumImporterDeps {
  readonly library: LibraryRepository;
  readonly music: MusicRepository;
  readonly musicbrainz: MusicBrainzClient;
  readonly coverArt?: CoverArt;
  readonly logger?: Logger;
}

/** Names a track within an edition, in forms and in choices. */
export function trackKey(track: Pick<EditionTrack, "disc" | "position">): string {
  return `${String(track.disc)}-${String(track.position)}`;
}

function compared(details: EditionDetails): ComparedEdition {
  return { id: details.id, label: editionLabel(details), tracks: details.tracks };
}

/** The quality of a file as Cevarr names it; null when it has none of those. */
export function audioQuality(file: AudioFile): string | null {
  const { codec } = file.format;
  const quality =
    codec === null
      ? null
      : musicQualityOf({
          ...file.format,
          codec,
          extension: path.extname(file.name).slice(1),
        });
  return quality === null ? null : `${quality.resolution} ${quality.source}`;
}

function chosenPairs(
  inspection: AlbumInspection,
  choice: AlbumChoice,
): { readonly file: AudioFile; readonly track: EditionTrack }[] {
  const { files, edition } = inspection;
  const tracks = new Map(edition.tracks.map((track) => [trackKey(track), track]));
  const pairs = files.flatMap(({ relativePath, audio }) => {
    const track = tracks.get(choice.tracks.get(relativePath) ?? "");
    return track === undefined ? [] : [{ file: audio, track }];
  });
  if (pairs.length === 0) {
    throw new Error("No file was given to a track.");
  }
  if (new Set(pairs.map((pair) => pair.track)).size < pairs.length) {
    throw new Error("Two files were given to the same track.");
  }
  return pairs;
}

async function readFiles(sourcePath: string): Promise<AlbumFile[]> {
  const { files } = await collectAudio(sourcePath);
  if (files.length === 0) {
    throw new Error(`No audio files found in ${sourcePath}`);
  }
  const read: AlbumFile[] = [];
  for (const { path: file, relativePath } of files) {
    // eslint-disable-next-line no-await-in-loop -- one file at a time is easier on the disk
    read.push({ relativePath, audio: await readAudio(file) });
  }
  return read;
}

export function createAlbumImporter(deps: AlbumImporterDeps): AlbumImporter {
  const { library, music, musicbrainz, coverArt, logger } = deps;
  /** Imports that wait, with what they looked like: only a change is worth another look. */
  const waiting = new Map<string, { readonly state: string; readonly error: ImportWaitsError }>();

  function albumOf(itemId: number): AlbumRow {
    const album = music.findAlbum(itemId);
    if (album === null) {
      throw new Error(`Item ${String(itemId)} is not an album`);
    }
    return album;
  }

  async function storedEdition(itemId: number): Promise<ComparedEdition> {
    if (albumOf(itemId).editionId === null) {
      await loadAlbum({ library, music, musicbrainz }, itemId, { urgent: true });
    }
    const album = albumOf(itemId);
    return {
      id: album.editionId ?? "",
      label: album.editionLabel,
      tracks: music.listTracks(itemId),
    };
  }

  /** The files may be another edition than the one the album follows. */
  async function provenEdition(
    itemId: number,
    files: readonly AudioFile[],
    stored: ComparedEdition,
  ): Promise<ComparedEdition> {
    const providerId = library.findItemById(itemId)?.providerId ?? "";
    const editions = await musicbrainz.listEditions(providerId, { urgent: true });
    const tagged = new Set(files.map((file) => file.tags.releaseId));
    const rank = (edition: Edition): number =>
      (tagged.has(edition.id) ? 0 : 4) + (edition.status === "Official" ? 0 : 2) + (isCensored(edition) ? 1 : 0);
    const candidates = editions
      .filter((edition) => edition.id !== stored.id)
      .filter((edition) => tagged.has(edition.id) || audioTrackCount(edition) === files.length)
      .toSorted((left, right) => rank(left) - rank(right))
      .slice(0, MOST_EDITIONS);
    const seen = [stored];
    for (const candidate of candidates) {
      // eslint-disable-next-line no-await-in-loop -- the first edition that fits ends the search
      const edition = compared(await musicbrainz.getEdition(candidate.id, { urgent: true }));
      if (matchTracks(files, edition.tracks).clear) {
        return edition;
      }
      seen.push(edition);
    }
    return bestEdition(files, seen)?.edition ?? stored;
  }

  async function inspectFiles(
    itemId: number,
    files: readonly AlbumFile[],
    editionId?: string,
  ): Promise<AlbumInspection> {
    const audio = files.map((file) => file.audio);
    const stored = await storedEdition(itemId);
    let edition = stored;
    if (editionId !== undefined && editionId !== stored.id) {
      edition = compared(await musicbrainz.getEdition(editionId, { urgent: true }));
    } else if (editionId === undefined && !albumOf(itemId).editionPinned && !matchTracks(audio, stored.tracks).clear) {
      edition = await provenEdition(itemId, audio, stored);
    }
    return { files, edition, result: matchTracks(audio, edition.tracks) };
  }

  async function inspect(itemId: number, sourcePath: string, editionId?: string): Promise<AlbumInspection> {
    const inspection = await inspectFiles(itemId, await readFiles(sourcePath), editionId);
    return inspection;
  }

  const saveFiles: AlbumImporter["saveFiles"] = (itemId, edition, { links, pinned }) => {
    if (albumOf(itemId).editionId !== edition.id) {
      music.saveEdition(itemId, { id: edition.id, tracks: [...edition.tracks] }, { label: edition.label, pinned });
    }
    const rows = new Map(music.listTracks(itemId).map((row) => [trackKey(row), row.id]));
    for (const { fileId, track } of links) {
      const trackId = rows.get(trackKey(track));
      if (trackId !== undefined) {
        music.linkTrack(fileId, trackId);
      }
    }
  };

  /** Everything the outcome of an import depends on, read without opening a file. */
  async function stateOf(itemId: number, sourcePath: string): Promise<string> {
    const { files } = await collectAudio(sourcePath);
    const { editionId, editionPinned } = albumOf(itemId);
    return JSON.stringify([editionId, editionPinned, files.map((file) => [file.relativePath, file.size])]);
  }

  async function inspectOrWait(itemId: number, sourcePath: string): Promise<AlbumInspection> {
    const key = `${String(itemId)}:${sourcePath}`;
    const before = waiting.get(key);
    if (before !== undefined && before.state === (await stateOf(itemId, sourcePath))) {
      throw before.error;
    }
    const inspection = await inspect(itemId, sourcePath);
    if (!inspection.result.clear) {
      const error = new ImportWaitsError(inspection.result.reasons);
      waiting.set(key, { state: await stateOf(itemId, sourcePath), error });
      throw error;
    }
    waiting.delete(key);
    return inspection;
  }

  function wantedTags(item: ItemRow, edition: ComparedEdition, track: EditionTrack): WantedTags {
    const album = albumOf(item.id);
    const artist = track.artistCredit === "" ? album.artistCredit : track.artistCredit;
    return {
      album: item.title,
      albumArtist: album.artistCredit,
      artist,
      title: track.title,
      track: track.position,
      trackTotal: edition.tracks.filter((other) => other.disc === track.disc).length,
      disc: track.disc,
      discTotal: new Set(edition.tracks.map((other) => other.disc)).size,
      date: album.releaseDate,
      releaseId: edition.id,
      releaseGroupId: item.providerId,
      recordingId: track.recordingId,
      trackId: track.trackId,
      // The artists of a track with guests are not known by id.
      artistIds: artist === album.artistCredit ? album.artistIds : [],
      albumArtistIds: album.artistIds,
    };
  }

  function relativeName(
    item: ItemRow,
    file: AudioFile,
    wanted: WantedTags,
  ): { readonly name: string; readonly quality: string | null } {
    const quality = audioQuality(file);
    const artist = music.findArtist(albumOf(item.id).artistId)?.name ?? wanted.albumArtist;
    const name = renderName({
      item,
      module: "music",
      quality,
      extension: path.extname(file.name).slice(1).toLowerCase(),
      extra: {
        artist: clipName(artist),
        album: clipName(item.title),
        title: clipName(wanted.title),
        disc: wanted.discTotal > 1 ? `${String(wanted.disc)}-` : null,
        track: wanted.track,
      },
    });
    return { name: item.year === null ? name.replace(" ()/", "/") : name, quality };
  }

  async function addCover(item: ItemRow, editionId: string, folder: string): Promise<void> {
    try {
      const names = await readdir(folder);
      if (names.some((name) => /^(?:cover|folder)\.\w+$/iu.test(name))) {
        return;
      }
      const cover = await coverArt?.coverFor({ editionId, releaseGroupId: item.providerId });
      if (cover !== undefined && cover !== null) {
        const target = path.join(folder, `cover${path.extname(cover)}`);
        await copyFile(cover, target, constants.COPYFILE_EXCL);
      }
    } catch (error) {
      logger?.warn("album cover not added", {
        itemId: item.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async function plan(input: Parameters<AlbumImporter["plan"]>[0]): Promise<PlacementPlan> {
    const { item, sourcePath, rootFolder, mode, choice } = input;
    const inspection =
      choice === undefined
        ? await inspectOrWait(item.id, sourcePath)
        : await inspect(item.id, sourcePath, choice.editionId);
    const { edition, result } = inspection;
    const pairs = choice === undefined ? result.pairs : chosenPairs(inspection, choice);
    const trackOf = new Map<Placement, EditionTrack>();
    for (const { file, track } of pairs) {
      const wanted = wantedTags(item, edition, track);
      const { name, quality } = relativeName(item, file, wanted);
      const placement: Placement = {
        sourcePath: file.path,
        destinationPath: buildDestinationPath(rootFolder, name),
        relativePath: name,
        mode,
        quality,
        episodeIds: [],
        ...(canWriteTags(file.name) && tagsNeedCorrection(file, wanted)
          ? {
              correct: async (copyPath: string): Promise<void> => {
                await writeTags(copyPath, wanted);
              },
            }
          : {}),
      };
      trackOf.set(placement, track);
    }
    const placements = [...trackOf.keys()];

    return {
      placements,
      record: (fileIds): void => {
        const links = [...trackOf].flatMap(([placement, track]) => {
          const fileId = fileIds.get(placement);
          return fileId === undefined ? [] : [{ fileId, track }];
        });
        saveFiles(item.id, edition, { links, pinned: choice !== undefined });
      },
      finish: async (): Promise<void> => {
        const [first] = placements;
        if (first !== undefined) {
          await addCover(item, edition.id, path.dirname(first.destinationPath));
        }
      },
    };
  }

  return { inspect, inspectFiles, saveFiles, plan };
}
