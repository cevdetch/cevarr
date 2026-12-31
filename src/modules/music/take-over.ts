import { createMediaFilesRepository } from "../../core/import/repository";
import { libraryFor } from "../../core/libraries";
import { ScanMatchError } from "../../core/library/scan/scanner";
import type { TakenTitle, TakeOver, TitleToTake } from "../../core/library/migrate/take-over";
import type { OldMusic } from "../../core/library/migrate/types";
import { MusicBrainzError } from "../../core/metadata/musicbrainz";
import { createPatience } from "../../core/metadata/patience";
import { createMusicRepository, MUSIC_PROVIDER, VARIOUS_ARTISTS_ID } from "../../core/music/repository";
import { addAlbum, addArtist, addWantedAlbum, isGone } from "./scan/add";
import type { AddAlbumDeps } from "./scan/add";

interface OwnArtist {
  readonly id: number;
  readonly isNew: boolean;
}

/** The artist as the old app has it; one that is in the library keeps its settings. */
async function takeArtist(
  deps: AddAlbumDeps,
  { providerId, follows }: OldMusic["artist"],
  { rootFolderId, qualityProfileId }: Pick<TitleToTake, "rootFolderId" | "qualityProfileId">,
): Promise<OwnArtist> {
  const known = createMusicRepository(deps.db).findArtistByProvider(providerId);
  if (known !== null) {
    return { id: known.id, isNew: false };
  }
  const { artist, isNew } = await addArtist(deps, providerId, {
    follow: follows && providerId !== VARIOUS_ARTISTS_ID ? "new" : "none",
    qualityProfileId: qualityProfileId ?? null,
    rootFolderId,
  });
  return { id: artist.id, isNew };
}

async function takeAlbum(deps: AddAlbumDeps, taken: TitleToTake, releaseId: string | null): Promise<number> {
  const { old, files, rootFolderId, qualityProfileId } = taken;
  const album = {
    providerId: old.providerId ?? "",
    title: old.title,
    year: old.year,
    files,
    rootFolderId,
    monitor: old.monitored,
    qualityProfileId,
    editionId: releaseId ?? undefined,
  };
  const itemId = await (files.length === 0 ? addWantedAlbum(deps, album) : addAlbum(deps, album));
  return itemId;
}

async function take(deps: AddAlbumDeps, taken: TitleToTake, music: OldMusic): Promise<TakenTitle> {
  const { album, artist } = music;
  const own = await takeArtist(deps, artist, taken);
  if (album === null) {
    return { itemId: null, note: null };
  }
  try {
    return { itemId: await takeAlbum(deps, taken, album.releaseId), note: null };
  } catch (error) {
    if (own.isNew && !artist.follows) {
      createMusicRepository(deps.db).deleteArtist(own.id);
    }
    throw error;
  }
}

/** Takes over albums with the files, the edition and the artist another app has for them. */
export function musicTakeOver(
  deps: () => AddAlbumDeps,
  { db, library }: Pick<AddAlbumDeps, "db" | "library">,
): TakeOver {
  const patience = createPatience();
  return {
    lookUp: ({ providerId, music }) => {
      if (music?.album === null) {
        const artist = createMusicRepository(db).findArtistByProvider(music.artist.providerId);
        return artist === null ? null : { itemId: null, hasFiles: false };
      }
      const item = library.findItemByProvider(MUSIC_PROVIDER, providerId ?? "", libraryFor("music").itemType);
      return item === null
        ? null
        : { itemId: item.id, hasFiles: createMediaFilesRepository(db).findMediaFilesByItem(item.id).length > 0 };
    },
    add: async (taken) => {
      const { music } = taken.old;
      if (music === undefined) {
        throw new Error("Only music can be taken over here");
      }
      try {
        return await patience(async () => {
          const title = await take(deps(), taken, music);
          return title;
        });
      } catch (error) {
        if (isGone(error)) {
          throw new ScanMatchError("MusicBrainz does not have it any more.");
        }
        throw error instanceof MusicBrainzError ? new ScanMatchError(error.message) : error;
      }
    },
  };
}
