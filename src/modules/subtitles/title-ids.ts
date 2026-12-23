import type { Database } from "bun:sqlite";
import type { MetadataProvider } from "../../core/metadata/types";
import type { VideoFile } from "./repository";

const LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

/** The ids the sources look a title up by. */
export interface TitleIds {
  readonly imdbId: string | null;
  readonly tvdbId: number | null;
}

export interface TitleIdLookup {
  readonly ids: TitleIds;
  /** Set when TMDB could not be asked; the ids are then those at hand. */
  readonly error: unknown;
}

export interface TitleIdOptions {
  readonly db: Database;
  readonly metadata: MetadataProvider | undefined;
  readonly now: () => number;
}

interface Row extends TitleIds {
  readonly fetchedAt: string;
}

async function ask(provider: MetadataProvider, video: VideoFile): Promise<TitleIds> {
  if (video.type === "series") {
    return provider.getSeriesExternalIds(video.providerId);
  }
  const { imdbId } = await provider.getMovieExternalIds(video.providerId);
  return { imdbId, tvdbId: null };
}

/** `mayAsk` false gives the ids at hand without asking TMDB. */
export function createTitleIds({
  db,
  metadata,
  now,
}: TitleIdOptions): (video: VideoFile, mayAsk?: boolean) => Promise<TitleIdLookup> {
  function save(itemId: number, { imdbId, tvdbId }: TitleIds): void {
    db.query(
      `INSERT OR REPLACE INTO subtitle_title_ids (item_id, imdb_id, tvdb_id, fetched_at)
        SELECT id, ?, ?, ? FROM items WHERE id = ?`,
    ).run(imdbId, tvdbId, new Date(now()).toISOString(), itemId);
  }

  return async (video, mayAsk = true) => {
    const row = db
      .query<Row, [number]>(
        `SELECT imdb_id AS imdbId, tvdb_id AS tvdbId, fetched_at AS fetchedAt
          FROM subtitle_title_ids WHERE item_id = ?`,
      )
      .get(video.itemId);
    let known: TitleIds = { imdbId: row?.imdbId ?? null, tvdbId: row?.tvdbId ?? null };
    let error: unknown = null;
    const fresh = row !== null && now() - Date.parse(row.fetchedAt) < LIFETIME_MS;
    if (mayAsk && !fresh && video.idProvider === "tmdb" && metadata !== undefined) {
      try {
        known = await ask(metadata, video);
        save(video.itemId, known);
      } catch (error_) {
        error = error_;
      }
    }
    return { ids: { imdbId: known.imdbId, tvdbId: video.tvdbId ?? known.tvdbId }, error };
  };
}
