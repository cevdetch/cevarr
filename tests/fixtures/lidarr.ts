import { startOldApp } from "./old-app";
import type { FakeOldApp } from "./old-app";

export interface LidarrAlbum {
  /** At MusicBrainz. */
  readonly id: string;
  readonly title: string;
  readonly monitored?: boolean;
  /** The release Lidarr has chosen. */
  readonly release?: string;
  /** The files by their path below the root, each with the MusicBrainz track it holds. */
  readonly files?: Readonly<Record<string, string | null>>;
}

export interface LidarrArtist {
  readonly id: string;
  readonly name: string;
  readonly monitored?: boolean;
  readonly newItems?: "all" | "new" | "none";
  readonly albums?: readonly LidarrAlbum[];
}

type Row = Readonly<Record<string, unknown>>;

const PROFILES = [
  {
    id: 2,
    name: "Hi-res",
    items: [
      { allowed: true, quality: { id: 21, name: "FLAC 24bit" }, items: [] },
      { allowed: true, quality: { id: 6, name: "FLAC" }, items: [] },
      { allowed: false, quality: { id: 4, name: "MP3-320" }, items: [] },
    ],
  },
];

/** Lidarr with these artists, all below "/music". */
export function startLidarr(artists: readonly LidarrArtist[]): FakeOldApp {
  const [albums, files, tracks]: [Row[], Row[], Row[]] = [[], [], []];
  for (const [index, artist] of artists.entries()) {
    const artistId = index + 1;
    for (const { id, title, monitored = true, release = "cd", files: held = {} } of artist.albums ?? []) {
      const albumId = albums.length + 1;
      albums.push({
        id: albumId,
        artistId,
        foreignAlbumId: id,
        title,
        monitored,
        releaseDate: "1990-03-19T00:00:00Z",
        releases: [
          { foreignReleaseId: "another", monitored: false },
          { foreignReleaseId: release, monitored: true },
        ],
      });
      for (const [path, track] of Object.entries(held)) {
        const fileId = files.length + 1;
        files.push({
          id: fileId,
          artistId,
          albumId,
          path: `/music/${path}`,
          releaseGroup: "GROUP",
          quality: { quality: { name: "FLAC" } },
        });
        tracks.push({ artistId, albumId, foreignTrackId: track, trackFileId: track === null ? 0 : fileId });
      }
    }
  }
  const of =
    (rows: readonly Row[]) =>
    (query: URLSearchParams): readonly Row[] =>
      rows.filter(({ artistId }) => String(artistId) === query.get("artistId"));
  return startOldApp(
    "Lidarr",
    {
      qualityprofile: () => PROFILES,
      artist: () =>
        artists.map(({ id, name, monitored = true, newItems = "all" }, index) => ({
          id: index + 1,
          foreignArtistId: id,
          artistName: name,
          monitored,
          monitorNewItems: newItems,
          path: `/music/${name}`,
          rootFolderPath: "/music/",
          qualityProfileId: 2,
        })),
      album: of(albums),
      trackfile: of(files),
      track: of(tracks),
    },
    "v1",
  );
}
