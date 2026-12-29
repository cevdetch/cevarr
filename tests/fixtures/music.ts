/* eslint-disable eslint/require-await -- each answer is a promise that is passed on */
import type { Database } from "bun:sqlite";
import { createLibraryRepository } from "../../src/core/library/repository";
import { createMusicRepository } from "../../src/core/music/repository";
import type {
  Artist,
  Edition,
  EditionDetails,
  MusicBrainzClient,
  ReleaseGroup,
  ReleaseGroupDetails,
  Track,
} from "../../src/core/metadata/musicbrainz";

export const ARTIST_ID = "8538e728-ca0b-4321-b7e5-cff6565dd4c0";

export function releaseGroup(id: string, title: string, extra: Partial<ReleaseGroup> = {}): ReleaseGroup {
  return {
    id,
    title,
    disambiguation: "",
    primaryType: "Album",
    secondaryTypes: [],
    firstReleaseDate: "1990-03-19",
    ...extra,
  };
}

export function track(position: number, title: string, extra: Partial<Track> = {}): Track {
  return {
    disc: 1,
    position,
    title,
    artistCredit: "Depeche Mode",
    lengthMs: 200_000 + position * 1000,
    recordingId: `recording-${title}`,
    trackId: `track-${title}`,
    ...extra,
  };
}

export function edition(id: string, tracks: readonly Track[], extra: Partial<EditionDetails> = {}): EditionDetails {
  return {
    id,
    title: "Violator",
    disambiguation: "",
    status: "Official",
    date: "1990-03-19",
    country: "GB",
    barcode: null,
    media: [{ position: 1, format: "CD", trackCount: tracks.length }],
    artistCredit: "Depeche Mode",
    tracks: [...tracks],
    ...extra,
  };
}

export interface FakeMusicBrainz extends MusicBrainzClient {
  readonly requests: string[];
}

/** MusicBrainz with one artist. Every album has the same editions. */
export function fakeMusicBrainz(data: {
  readonly artist?: Partial<Artist>;
  readonly groups: () => readonly ReleaseGroup[];
  readonly editions: readonly EditionDetails[];
}): FakeMusicBrainz {
  const requests: string[] = [];
  const artist: Artist = {
    id: ARTIST_ID,
    name: "Depeche Mode",
    sortName: "Depeche Mode",
    disambiguation: "",
    type: "Group",
    country: "GB",
    aliases: ["DM"],
    ...data.artist,
  };
  const answer = async <Value>(request: string, value: Value | undefined): Promise<Value> => {
    requests.push(request);
    await Promise.resolve();
    if (value === undefined) {
      throw new Error(`Unknown: ${request}`);
    }
    return value;
  };
  const credited = (group: ReleaseGroup): ReleaseGroupDetails => ({
    ...group,
    artistCredit: artist.name,
    artists: [{ id: artist.id, name: artist.name }],
  });
  return {
    requests,
    searchArtists: async (query) =>
      answer(`search ${query}`, [{ ...artist, area: "Basildon", activeFrom: "1980", activeTo: null, score: 100 }]),
    getArtist: async (id) => answer(`artist ${id}`, id === artist.id ? artist : undefined),
    listReleaseGroups: async (id) => answer(`groups ${id}`, [...data.groups()]),
    searchReleaseGroups: async ({ title, artist: by }) =>
      answer(
        `albums ${title} by ${by ?? "anyone"}`,
        data
          .groups()
          .filter((entry) => entry.title.toLowerCase() === title.toLowerCase())
          .map((entry) => credited(entry)),
      ),
    searchAlbums: async (words) =>
      answer(
        `albums named ${words}`,
        data
          .groups()
          .filter(({ title }) => [title, artist.name].some((name) => name.toLowerCase() === words.toLowerCase()))
          .map((entry) => credited(entry)),
      ),
    getReleaseGroup: async (id): Promise<ReleaseGroupDetails> => {
      const group = data.groups().find((entry) => entry.id === id);
      return answer(`group ${id}`, group === undefined ? undefined : credited(group));
    },
    listEditions: async (id) => answer<Edition[]>(`editions ${id}`, [...data.editions]),
    getEdition: async (id) =>
      answer(
        `edition ${id}`,
        data.editions.find((entry) => entry.id === id),
      ),
  };
}

/** A wanted album of Depeche Mode; the artist is added with the first one. */
export function seedAlbum(
  db: Database,
  title: string,
  options: { readonly releaseDate?: string; readonly rootFolderId?: number } = {},
): number {
  const { releaseDate = "1990-03-19", rootFolderId = null } = options;
  const music = createMusicRepository(db);
  const artist =
    music.findArtistByProvider(ARTIST_ID) ??
    music.addArtist({
      providerId: ARTIST_ID,
      name: "Depeche Mode",
      sortName: "Depeche Mode",
      disambiguation: "",
      aliases: [],
      follow: "none",
      qualityProfileId: null,
      rootFolderId: null,
    });
  const { id } = createLibraryRepository(db).upsertItem({
    module: "music",
    type: "album",
    title,
    sortTitle: title,
    year: Number(releaseDate.slice(0, 4)),
    overview: "",
    posterPath: "",
    provider: "musicbrainz",
    providerId: `group-${title}`,
    monitor: true,
    rootFolderId,
    folderPath: "",
  });
  music.saveAlbum(id, {
    artistId: artist.id,
    artistCredit: "Depeche Mode",
    artistIds: [ARTIST_ID],
    primaryType: "Album",
    secondaryTypes: [],
    releaseDate,
  });
  return id;
}
