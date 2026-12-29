import { connectArr, listOf, numberOf, readProfiles, rootOf, textOf } from "../../core/library/migrate/arr";
import type { ReadList } from "../../core/library/migrate/arr";
import { oldPath } from "../../core/library/migrate/paths";
import type { OldApp, OldFile, OldLibrary, OldTitle } from "../../core/library/migrate/types";
import { forEachLimited } from "../../core/limited";
import { fields } from "../../core/media-servers/http";
import { yearOf } from "../../core/music/repository";
import { parseMusicQuality } from "../../core/releases/music-quality";
import type { Quality } from "../../core/releases/types";

/** Artists read together; each takes three requests. */
const READS = 4;

/** What Lidarr calls a quality where the names differ by more than their signs. */
const QUALITY_NAMES: Readonly<Record<string, string>> = {
  FLAC: "FLAC 16bit",
  ALAC: "ALAC 16bit",
  WAV: "WAV 16bit",
  APE: "APE 16bit",
  WavPack: "WavPack 16bit",
  WMA: "WMA Unstated",
  "MP3-VBR-V0": "MP3 V0",
  "MP3-VBR-V2": "MP3 V2",
  "OGG Vorbis Q10": "Vorbis 500",
  "OGG Vorbis Q9": "Vorbis 320",
  "OGG Vorbis Q8": "Vorbis 256",
  "OGG Vorbis Q7": "Vorbis 224",
  "OGG Vorbis Q6": "Vorbis 192",
  "OGG Vorbis Q5": "Vorbis 160",
};

/** The quality Lidarr calls by this name, such as "MP3-320"; null for "Unknown". */
export function oldMusicQuality(name: string): Quality | null {
  return parseMusicQuality(QUALITY_NAMES[name] ?? name.replace("-", " "));
}

/** The files by album, each with the tracks Lidarr has it for. */
function filesByAlbum(files: readonly unknown[], tracks: readonly unknown[]): ReadonlyMap<number | null, OldFile[]> {
  const holders = Map.groupBy(tracks, (track) => numberOf(fields(track).trackFileId));
  const byAlbum = new Map<number | null, OldFile[]>();
  for (const value of files) {
    const { id, albumId, path, releaseGroup } = fields(value);
    const place = textOf(path);
    if (place !== null) {
      const album = numberOf(albumId);
      const held = holders.get(numberOf(id)) ?? [];
      const file: OldFile = {
        path: oldPath(place),
        // The file itself tells its quality.
        quality: null,
        releaseGroup: textOf(releaseGroup),
        tracks: held.flatMap((track) => textOf(fields(track).foreignTrackId) ?? []),
      };
      byAlbum.set(album, [...(byAlbum.get(album) ?? []), file]);
    }
  }
  return byAlbum;
}

/** An artist's albums that are wanted or have files, or else the artist alone. The others are in the catalogue. */
async function readArtist(list: ReadList, value: unknown): Promise<readonly OldTitle[]> {
  const artist = fields(value);
  const name = textOf(artist.artistName);
  const providerId = textOf(artist.foreignArtistId);
  const place = textOf(artist.path);
  if (typeof artist.id !== "number" || name === null || providerId === null || place === null) {
    return [];
  }
  const own = `artistId=${String(artist.id)}`;
  const [albums, files, tracks] = await Promise.all([
    list(`album?${own}`),
    list(`trackfile?${own}`),
    list(`track?${own}`),
  ]);
  const isMonitored = artist.monitored === true;
  // Older versions have no such choice and take new albums.
  const music = { artist: { providerId, name, follows: isMonitored && artist.monitorNewItems !== "none" } };
  const shared = {
    library: "music",
    root: rootOf(oldPath(place), artist.rootFolderPath),
    profileId: numberOf(artist.qualityProfileId),
  } as const;
  const byAlbum = filesByAlbum(files, tracks);
  const titles = albums.flatMap((entry): OldTitle[] => {
    const { id, foreignAlbumId, title, releaseDate, monitored, releases } = fields(entry);
    const held = byAlbum.get(numberOf(id)) ?? [];
    const isWanted = isMonitored && monitored === true;
    if (!isWanted && held.length === 0) {
      return [];
    }
    const release = listOf(releases).find((one) => fields(one).monitored === true);
    return [
      {
        ...shared,
        providerId: textOf(foreignAlbumId),
        title: textOf(title) ?? "Unknown album",
        year: yearOf(textOf(releaseDate)),
        monitored: isWanted,
        files: held,
        music: { ...music, album: { releaseId: textOf(fields(release).foreignReleaseId) } },
      },
    ];
  });
  if (titles.length > 0) {
    return titles;
  }
  const alone: OldTitle = {
    ...shared,
    providerId,
    title: name,
    year: null,
    monitored: isMonitored,
    files: [],
    music: { ...music, album: null },
  };
  return [music.artist.follows ? alone : { ...alone, leftOut: "None of its albums is monitored or has a file." }];
}

export const lidarr: OldApp = {
  id: "lidarr",
  name: "Lidarr",
  exampleAddress: "http://lidarr:8686",
  connect: async (connection) => {
    const list = await connectArr("Lidarr", connection, "v1");
    return async (): Promise<OldLibrary> => {
      const [artists, profiles] = await Promise.all([list("artist"), readProfiles(list, oldMusicQuality)]);
      const read = new Map<unknown, readonly OldTitle[]>();
      await forEachLimited(artists, READS, async (artist) => {
        read.set(artist, await readArtist(list, artist));
      });
      return { titles: artists.flatMap((artist) => read.get(artist) ?? []), profiles };
    };
  },
};
