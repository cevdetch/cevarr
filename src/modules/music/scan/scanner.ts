import { isAudioName, isSampleName } from "../../../core/import/audio/collect";
import { readAudio } from "../../../core/import/audio/read";
import { createMediaFilesRepository } from "../../../core/import/repository";
import { libraryFor } from "../../../core/libraries";
import type { TitleMatch } from "../../../core/library/scan/match";
import type { LibraryScanner } from "../../../core/library/scan/scanner";
import { MusicBrainzError } from "../../../core/metadata/musicbrainz";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { MusicBrainzClient } from "../../../core/metadata/musicbrainz";
import type { MusicDeps } from "../../../core/modules";
import { MUSIC_PROVIDER } from "../../../core/music/repository";
import { musicTakeOver } from "../take-over";
import { addAlbum } from "./add";
import { groupAlbums, splitAlbums } from "./albums";
import type { ReadFile } from "./albums";
import { matchAlbum } from "./match";

/** Reads albums by the tags of their files. */
export function albumScanner(context: MusicDeps): LibraryScanner {
  const { db, library } = context;

  function musicbrainz(): MusicBrainzClient {
    if (context.musicbrainz === undefined) {
      throw new Error("MusicBrainz is not available");
    }
    return context.musicbrainz;
  }

  /** An album that has files is one to look at: these can be a second copy. */
  function hasFiles(providerId: string): boolean {
    const item = library.findItemByProvider(MUSIC_PROVIDER, providerId, libraryFor("music").itemType);
    return item !== null && createMediaFilesRepository(db).findMediaFilesByItem(item.id).length > 0;
  }

  return {
    source: {
      name: "MusicBrainz",
      files: "audio files",
      failure: (error) =>
        error instanceof MusicBrainzError ? error.message : "MusicBrainz could not be reached. Try again later.",
      link: (providerId) => `https://musicbrainz.org/release-group/${encodeURIComponent(providerId)}`,
    },
    kinds: {
      isWanted: (name) => isAudioName(name) && !name.startsWith("."),
      isExtra: (relativePath) => relativePath.split("/").some((part) => isSampleName(part) || part.startsWith(".")),
    },
    group: (files) => groupAlbums(files),
    open: async ({ files }) => {
      const read: ReadFile[] = [];
      for (const file of files) {
        // eslint-disable-next-line no-await-in-loop -- one file at a time is easier on the disk
        read.push({ file, audio: await readAudio(file.path) });
      }
      return splitAlbums(read).map((album) => ({
        title: album.title,
        files: album.files.map(({ file }) => file),
        match: async (): Promise<TitleMatch | null> => {
          const match = await matchAlbum(musicbrainz(), album);
          return match === null ? null : { ...match, sure: match.sure && !hasFiles(match.providerId) };
        },
      }));
    },
    add: async (match) => {
      const itemId = await addAlbum({ ...context, musicbrainz: musicbrainz() }, match);
      return itemId;
    },
    takeOver: musicTakeOver(() => ({ ...context, musicbrainz: musicbrainz() }), context),
  };
}
