import type { Database } from "bun:sqlite";
import type { EditionDetails, ReleaseGroup, Track } from "../metadata/musicbrainz";
import type { AlbumFacts } from "../releases/music";

export const MUSIC_PROVIDER = "musicbrainz";

/** The MusicBrainz artist that stands for various artists. */
export const VARIOUS_ARTISTS_ID = "89ad4ac3-39f7-470e-963a-56509c546377";

export type Follow = "none" | "new";

export interface ArtistRow {
  readonly id: number;
  readonly providerId: string;
  readonly name: string;
  readonly sortName: string;
  readonly disambiguation: string;
  readonly aliases: readonly string[];
  readonly follow: Follow;
  readonly qualityProfileId: number | null;
  readonly rootFolderId: number | null;
  readonly refreshedAt: string | null;
}

export type ArtistInput = Omit<ArtistRow, "id" | "refreshedAt">;

export interface ArtistSummary extends ArtistRow {
  readonly albums: number;
  /** Albums with files. */
  readonly owned: number;
}

export interface CatalogueRow {
  readonly providerId: string;
  readonly title: string;
  readonly disambiguation: string;
  readonly primaryType: string | null;
  readonly secondaryTypes: readonly string[];
  readonly releaseDate: string | null;
  /** The item, once the album is in the library. */
  readonly itemId: number | null;
}

export interface AlbumRow {
  readonly itemId: number;
  readonly artistId: number;
  readonly artistCredit: string;
  readonly artistIds: readonly string[];
  readonly primaryType: string | null;
  readonly secondaryTypes: readonly string[];
  readonly releaseDate: string | null;
  readonly editionId: string | null;
  readonly editionLabel: string;
  readonly editionPinned: boolean;
  readonly editionYears: readonly number[];
}

export type AlbumInput = Omit<AlbumRow, "itemId" | "editionId" | "editionLabel" | "editionPinned" | "editionYears">;

export interface TrackRow extends Omit<Track, "trackId"> {
  readonly id: number;
  readonly trackId: string;
  readonly mediaFileId: number | null;
}

export interface ReleasedAlbum {
  readonly itemId: number;
  readonly title: string;
  readonly artistCredit: string;
  readonly releaseDate: string;
}

export interface MusicRepository {
  readonly addArtist: (input: ArtistInput) => ArtistRow;
  readonly findArtist: (id: number) => ArtistRow | null;
  readonly findArtistByProvider: (providerId: string) => ArtistRow | null;
  readonly listArtists: () => readonly ArtistSummary[];
  /** Artists whose catalogue was last read before a time, the oldest first. */
  readonly artistsReadBefore: (time: string) => readonly ArtistRow[];
  readonly updateArtist: (id: number, changes: Partial<ArtistInput>) => void;
  /** The artist and its catalogue; false while it still has albums. */
  readonly deleteArtist: (id: number) => boolean;
  /** Replaces the catalogue, but for albums of the library, and returns the ids that were not in it. */
  readonly saveCatalogue: (artistId: number, groups: readonly ReleaseGroup[]) => readonly string[];
  /** Adds one entry the catalogue may not have. */
  readonly addToCatalogue: (artistId: number, group: ReleaseGroup) => void;
  readonly listCatalogue: (artistId: number) => readonly CatalogueRow[];
  readonly saveAlbum: (itemId: number, album: AlbumInput) => void;
  readonly findAlbum: (itemId: number) => AlbumRow | null;
  readonly listAlbums: () => readonly AlbumRow[];
  readonly saveEditionYears: (itemId: number, years: readonly number[]) => void;
  /** Makes an edition the one the album is checked against. */
  readonly saveEdition: (
    itemId: number,
    edition: Pick<EditionDetails, "id" | "tracks">,
    choice: { readonly label: string; readonly pinned: boolean },
  ) => void;
  readonly unpinEdition: (itemId: number) => void;
  /** Albums whose exact release day is known and lies between two days. */
  readonly albumsReleased: (options: {
    readonly from: string;
    readonly to: string;
    readonly monitored: boolean;
  }) => readonly ReleasedAlbum[];
  readonly listTracks: (itemId: number) => readonly TrackRow[];
  readonly linkTrack: (mediaFileId: number, trackId: number) => void;
  /** What release titles are compared with, or null without an album. */
  readonly albumFacts: (itemId: number) => AlbumFacts | null;
}

interface ArtistDbRow {
  readonly id: number;
  readonly provider_id: string;
  readonly name: string;
  readonly sort_name: string;
  readonly disambiguation: string;
  readonly aliases: string;
  readonly follow: string;
  readonly quality_profile_id: number | null;
  readonly root_folder_id: number | null;
  readonly refreshed_at: string | null;
}

interface AlbumDbRow {
  readonly item_id: number;
  readonly artist_id: number;
  readonly artist_credit: string;
  readonly artist_ids: string;
  readonly primary_type: string | null;
  readonly secondary_types: string;
  readonly release_date: string | null;
  readonly edition_id: string | null;
  readonly edition_label: string;
  readonly edition_pinned: number;
  readonly edition_years: string;
}

function strings(json: string): readonly string[] {
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed) ? parsed.filter((entry) => typeof entry === "string") : [];
}

function numbers(json: string): readonly number[] {
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed) ? parsed.filter((entry) => typeof entry === "number") : [];
}

function toArtist(row: ArtistDbRow): ArtistRow {
  return {
    id: row.id,
    providerId: row.provider_id,
    name: row.name,
    sortName: row.sort_name,
    disambiguation: row.disambiguation,
    aliases: strings(row.aliases),
    follow: row.follow === "new" ? "new" : "none",
    qualityProfileId: row.quality_profile_id,
    rootFolderId: row.root_folder_id,
    refreshedAt: row.refreshed_at,
  };
}

function toAlbum(row: AlbumDbRow): AlbumRow {
  return {
    itemId: row.item_id,
    artistId: row.artist_id,
    artistCredit: row.artist_credit,
    artistIds: strings(row.artist_ids),
    primaryType: row.primary_type,
    secondaryTypes: strings(row.secondary_types),
    releaseDate: row.release_date,
    editionId: row.edition_id,
    editionLabel: row.edition_label,
    editionPinned: row.edition_pinned !== 0,
    editionYears: numbers(row.edition_years),
  };
}

export function yearOf(date: string | null): number | null {
  const year = Number(date?.slice(0, 4) ?? "");
  return Number.isInteger(year) && year > 0 ? year : null;
}

/** Where a recording stands on an edition. */
function place(track: Pick<Track, "disc" | "position" | "recordingId">): string {
  return `${track.disc}-${track.position}-${track.recordingId}`;
}

export function createMusicRepository(db: Database): MusicRepository {
  function findArtist(id: number): ArtistRow | null {
    const row = db.query<ArtistDbRow, [number]>("SELECT * FROM artists WHERE id = ?").get(id);
    return row === null ? null : toArtist(row);
  }

  function findArtistByProvider(providerId: string): ArtistRow | null {
    const row = db
      .query<ArtistDbRow, [string, string]>("SELECT * FROM artists WHERE provider = ? AND provider_id = ?")
      .get(MUSIC_PROVIDER, providerId);
    return row === null ? null : toArtist(row);
  }

  function addArtist(input: ArtistInput): ArtistRow {
    db.query(
      `INSERT INTO artists (provider, provider_id, name, sort_name, disambiguation, aliases, follow,
                            quality_profile_id, root_folder_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      MUSIC_PROVIDER,
      input.providerId,
      input.name,
      input.sortName,
      input.disambiguation,
      JSON.stringify(input.aliases),
      input.follow,
      input.qualityProfileId,
      input.rootFolderId,
      new Date().toISOString(),
    );
    const artist = findArtistByProvider(input.providerId);
    if (artist === null) {
      throw new Error(`Artist "${input.name}" was not saved`);
    }
    return artist;
  }

  function updateArtist(id: number, changes: Partial<ArtistInput>): void {
    const current = findArtist(id);
    if (current === null) {
      return;
    }
    const next = { ...current, ...changes };
    db.query(
      `UPDATE artists SET name = ?, sort_name = ?, disambiguation = ?, aliases = ?, follow = ?,
              quality_profile_id = ?, root_folder_id = ? WHERE id = ?`,
    ).run(
      next.name,
      next.sortName,
      next.disambiguation,
      JSON.stringify(next.aliases),
      next.follow,
      next.qualityProfileId,
      next.rootFolderId,
      id,
    );
  }

  function addToCatalogue(artistId: number, group: ReleaseGroup): void {
    db.query(
      `INSERT OR REPLACE INTO artist_releases
         (artist_id, provider_id, title, disambiguation, primary_type, secondary_types, release_date)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      artistId,
      group.id,
      group.title,
      group.disambiguation,
      group.primaryType,
      JSON.stringify(group.secondaryTypes),
      group.firstReleaseDate,
    );
  }

  function saveCatalogue(artistId: number, groups: readonly ReleaseGroup[]): readonly string[] {
    const known = new Set(
      db
        .query<{ provider_id: string }, [number]>("SELECT provider_id FROM artist_releases WHERE artist_id = ?")
        .all(artistId)
        .map((row) => row.provider_id),
    );
    db.transaction((): void => {
      db.query(
        `DELETE FROM artist_releases WHERE artist_id = ? AND NOT EXISTS (
           SELECT 1 FROM items i WHERE i.provider = ? AND i.provider_id = artist_releases.provider_id)`,
      ).run(artistId, MUSIC_PROVIDER);
      for (const group of groups) {
        addToCatalogue(artistId, group);
      }
      db.query("UPDATE artists SET refreshed_at = ? WHERE id = ?").run(new Date().toISOString(), artistId);
    })();
    return groups.map((group) => group.id).filter((id) => !known.has(id));
  }

  function listCatalogue(artistId: number): readonly CatalogueRow[] {
    return db
      .query<
        {
          provider_id: string;
          title: string;
          disambiguation: string;
          primary_type: string | null;
          secondary_types: string;
          release_date: string | null;
          item_id: number | null;
        },
        [string, number]
      >(
        `SELECT r.*, i.id AS item_id FROM artist_releases r
         LEFT JOIN items i ON i.provider = ? AND i.provider_id = r.provider_id
         WHERE r.artist_id = ?
         ORDER BY r.release_date IS NULL, r.release_date DESC, r.title`,
      )
      .all(MUSIC_PROVIDER, artistId)
      .map((row) => ({
        providerId: row.provider_id,
        title: row.title,
        disambiguation: row.disambiguation,
        primaryType: row.primary_type,
        secondaryTypes: strings(row.secondary_types),
        releaseDate: row.release_date,
        itemId: row.item_id,
      }));
  }

  function findAlbum(itemId: number): AlbumRow | null {
    const row = db.query<AlbumDbRow, [number]>("SELECT * FROM albums WHERE item_id = ?").get(itemId);
    return row === null ? null : toAlbum(row);
  }

  function listTracks(itemId: number): readonly TrackRow[] {
    return db
      .query<TrackRow, [number]>(
        `SELECT t.id, t.disc, t.position, t.title, t.artist_credit AS artistCredit,
                t.length_ms AS lengthMs, t.recording_id AS recordingId, t.track_id AS trackId,
                (SELECT MAX(f.media_file_id) FROM track_files f WHERE f.track_id = t.id) AS mediaFileId
         FROM album_tracks t WHERE t.item_id = ? ORDER BY t.disc, t.position`,
      )
      .all(itemId);
  }

  function saveEdition(
    itemId: number,
    edition: Pick<EditionDetails, "id" | "tracks">,
    choice: { readonly label: string; readonly pinned: boolean },
  ): void {
    db.transaction((): void => {
      db.query("UPDATE albums SET edition_id = ?, edition_label = ?, edition_pinned = ? WHERE item_id = ?").run(
        edition.id,
        choice.label,
        choice.pinned ? 1 : 0,
        itemId,
      );
      // A recording that stays in its place keeps its row, and with it the file it has.
      const kept = new Set(edition.tracks.map((track) => place(track)));
      for (const old of listTracks(itemId)) {
        if (!kept.has(place(old))) {
          db.query("DELETE FROM album_tracks WHERE id = ?").run(old.id);
        }
      }
      for (const track of edition.tracks) {
        db.query(
          `INSERT INTO album_tracks
             (item_id, disc, position, title, artist_credit, length_ms, recording_id, track_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(item_id, disc, position) DO UPDATE SET
             title = excluded.title, artist_credit = excluded.artist_credit,
             length_ms = excluded.length_ms, recording_id = excluded.recording_id,
             track_id = excluded.track_id`,
        ).run(
          itemId,
          track.disc,
          track.position,
          track.title,
          track.artistCredit,
          track.lengthMs,
          track.recordingId,
          track.trackId,
        );
      }
    })();
  }

  function albumFacts(itemId: number): AlbumFacts | null {
    const album = findAlbum(itemId);
    const artist = album === null ? null : findArtist(album.artistId);
    const title = db.query<{ title: string }, [number]>("SELECT title FROM items WHERE id = ?").get(itemId)?.title;
    if (album === null || artist === null || title === undefined) {
      return null;
    }
    return {
      title,
      artistNames: [...new Set([album.artistCredit, artist.name, ...artist.aliases])],
      variousArtists: artist.providerId === VARIOUS_ARTISTS_ID,
      year: yearOf(album.releaseDate),
      editionYears: album.editionYears,
      primaryType: album.primaryType,
      secondaryTypes: album.secondaryTypes,
      otherTitles: listCatalogue(album.artistId)
        .filter((entry) => entry.itemId !== itemId)
        .map((entry) => entry.title),
    };
  }

  return {
    addArtist,
    findArtist,
    findArtistByProvider,
    updateArtist,
    saveCatalogue,
    addToCatalogue,
    listCatalogue,
    findAlbum,
    saveEdition,
    listTracks,
    albumFacts,

    listArtists: (): readonly ArtistSummary[] =>
      db
        .query<ArtistDbRow & { albums: number; owned: number }, []>(
          `SELECT a.*, COUNT(b.item_id) AS albums,
                  COUNT(CASE WHEN EXISTS (SELECT 1 FROM media_files f WHERE f.item_id = b.item_id)
                        THEN 1 END) AS owned
           FROM artists a LEFT JOIN albums b ON b.artist_id = a.id
           GROUP BY a.id ORDER BY a.sort_name COLLATE NOCASE, a.id`,
        )
        .all()
        .map(({ albums, owned, ...row }) => Object.assign(toArtist(row), { albums, owned })),

    artistsReadBefore: (time: string): readonly ArtistRow[] =>
      db
        .query<ArtistDbRow, [string]>(
          `SELECT * FROM artists WHERE refreshed_at IS NULL OR refreshed_at < ?
           ORDER BY refreshed_at IS NOT NULL, refreshed_at`,
        )
        .all(time)
        .map((row) => toArtist(row)),

    deleteArtist: (id: number): boolean =>
      db.query("DELETE FROM artists WHERE id = ? AND NOT EXISTS (SELECT 1 FROM albums WHERE artist_id = ?)").run(id, id)
        .changes > 0,

    saveAlbum: (itemId: number, album: AlbumInput): void => {
      db.query(
        `INSERT INTO albums (item_id, artist_id, artist_credit, artist_ids, primary_type,
                             secondary_types, release_date)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(item_id) DO UPDATE SET
           artist_credit = excluded.artist_credit, artist_ids = excluded.artist_ids,
           primary_type = excluded.primary_type, secondary_types = excluded.secondary_types,
           release_date = excluded.release_date`,
      ).run(
        itemId,
        album.artistId,
        album.artistCredit,
        JSON.stringify(album.artistIds),
        album.primaryType,
        JSON.stringify(album.secondaryTypes),
        album.releaseDate,
      );
    },

    listAlbums: (): readonly AlbumRow[] =>
      db
        .query<AlbumDbRow, []>("SELECT * FROM albums ORDER BY item_id")
        .all()
        .map((row) => toAlbum(row)),

    saveEditionYears: (itemId: number, years: readonly number[]): void => {
      db.query("UPDATE albums SET edition_years = ? WHERE item_id = ?").run(
        JSON.stringify([...new Set(years)].toSorted((left, right) => left - right)),
        itemId,
      );
    },

    unpinEdition: (itemId: number): void => {
      db.query("UPDATE albums SET edition_pinned = 0 WHERE item_id = ?").run(itemId);
    },

    albumsReleased: ({ from, to, monitored }): readonly ReleasedAlbum[] =>
      db
        .query<ReleasedAlbum, [string, string, number]>(
          `SELECT a.item_id AS itemId, i.title, a.artist_credit AS artistCredit,
                  a.release_date AS releaseDate
           FROM albums a JOIN items i ON i.id = a.item_id
           WHERE length(a.release_date) = 10 AND a.release_date BETWEEN ? AND ? AND i.monitor >= ?
           ORDER BY a.release_date, i.title`,
        )
        .all(from, to, monitored ? 1 : 0),

    linkTrack: (mediaFileId: number, trackId: number): void => {
      db.query("INSERT OR IGNORE INTO track_files (media_file_id, track_id) VALUES (?, ?)").run(mediaFileId, trackId);
    },
  };
}
