import type { Database } from "bun:sqlite";
import { isLibraryModule } from "./libraries";
import type { LibraryModule } from "./libraries";
import { createVersionsRepository } from "./library/versions";
import type { ItemVersion } from "./library/versions";
import { VARIOUS_ARTISTS_ID, yearOf } from "./music/repository";
import { episodeWords } from "./releases/episode-words";
import { videoQuery } from "./releases/matching";
import { musicSearchQueries } from "./releases/music";
import { createWanted } from "./releases/wanted";
import type { MissingTarget } from "./releases/wanted";
import type { SettingsService } from "./settings";

interface EpisodePlace {
  readonly id: number;
  readonly seasonId: number;
  readonly seasonNumber: number;
  readonly episodeNumber: number;
  readonly title: string;
  readonly tvdbSeasonNumber: number | null;
  readonly tvdbEpisodeNumber: number | null;
}

/** A movie or album that is wanted, or an episode. */
export interface WantedEntry {
  readonly itemId: number;
  readonly module: LibraryModule;
  readonly title: string;
  readonly sortTitle: string;
  /** Null for a movie or album. */
  readonly episode: EpisodePlace | null;
  /** The further version it is wanted for; null for the title's own. */
  readonly version: Pick<ItemVersion, "id" | "name"> | null;
  /** Air or release date; empty when none is known. */
  readonly date: string;
  /** The words a manual search starts with. */
  readonly query: string;
}

interface ItemName {
  readonly id: number;
  readonly module: string;
  readonly title: string;
  readonly sortTitle: string;
  readonly releaseDate: string | null;
  readonly year: number | null;
  /** Null unless the item is an album. */
  readonly artistCredit: string | null;
  readonly artistProviderId: string | null;
}

const LISTED = "(SELECT value FROM json_each(?))";

function searchWords(item: ItemName, episode: EpisodePlace | null): string {
  const { title, artistCredit, releaseDate } = item;
  if (episode !== null) {
    return videoQuery(title, episodeWords(episode, episode.seasonNumber));
  }
  if (artistCredit === null) {
    return videoQuery(title, String(item.year ?? ""));
  }
  const [query = title] = musicSearchQueries({
    title,
    artistNames: [artistCredit],
    variousArtists: item.artistProviderId === VARIOUS_ARTISTS_ID,
    year: yearOf(releaseDate),
  });
  return query;
}

/** Everything wanted in these libraries, or what these targets name, in a fixed number of queries. */
export function wantedEntries(
  { db, settings }: { readonly db: Database; readonly settings: SettingsService },
  modules: readonly LibraryModule[],
  targets: readonly MissingTarget[] = createWanted({ db, settings }).missing(),
): readonly WantedEntry[] {
  const itemIds = JSON.stringify(targets.map((target) => target.itemId));
  const episodeIds = JSON.stringify(targets.flatMap(({ episodeId }) => episodeId ?? []));
  const items = new Map(
    db
      .query<ItemName, [string]>(
        `SELECT i.id, i.module, i.title, i.sort_title AS sortTitle, i.year,
                COALESCE(a.release_date, m.release_date) AS releaseDate,
                a.artist_credit AS artistCredit, r.provider_id AS artistProviderId
         FROM items i LEFT JOIN albums a ON a.item_id = i.id
         LEFT JOIN artists r ON r.id = a.artist_id
         LEFT JOIN movies m ON m.item_id = i.id
         WHERE i.id IN ${LISTED}`,
      )
      .all(itemIds)
      .map((item) => [item.id, item]),
  );
  const episodes = new Map(
    db
      .query<EpisodePlace & { readonly airDate: string | null }, [string]>(
        `SELECT e.id, e.season_id AS seasonId, s.season_number AS seasonNumber,
                e.episode_number AS episodeNumber, e.title, e.air_date AS airDate,
                e.tvdb_season_number AS tvdbSeasonNumber,
                e.tvdb_episode_number AS tvdbEpisodeNumber
         FROM episodes e JOIN seasons s ON s.id = e.season_id
         WHERE e.id IN ${LISTED}`,
      )
      .all(episodeIds)
      .map((episode) => [episode.id, episode]),
  );
  const versions = new Map(
    createVersionsRepository(db)
      .ofItems([...items.keys()])
      .map(({ id, name }) => [id, { id, name }]),
  );
  return targets.flatMap(({ itemId, episodeId, versionId }): readonly WantedEntry[] => {
    const item = items.get(itemId);
    const episode = episodeId === null ? null : episodes.get(episodeId);
    if (item === undefined || episode === undefined) {
      return [];
    }
    const { module, title, sortTitle } = item;
    if (!isLibraryModule(module) || !modules.includes(module)) {
      return [];
    }
    const date = episode === null ? item.releaseDate : episode.airDate;
    const query = searchWords(item, episode);
    const version = versionId === null ? null : (versions.get(versionId) ?? null);
    return [{ itemId, module, title, sortTitle, episode, version, date: date ?? "", query }];
  });
}

/** Whether these libraries hold anything at all. */
export function hasItems(db: Database, modules: readonly LibraryModule[]): boolean {
  const found = db
    .query<{ one: number }, [string]>(`SELECT 1 AS one FROM items WHERE module IN ${LISTED} LIMIT 1`)
    .get(JSON.stringify(modules));
  return found !== null;
}
