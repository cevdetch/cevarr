import type { Database } from "bun:sqlite";
import { isLibraryModule, type LibraryModule } from "./libraries";
import { createWanted, type MissingTarget } from "./releases/wanted";
import type { SettingsService } from "./settings";

interface EpisodePlace {
  readonly id: number;
  readonly seasonId: number;
  readonly seasonNumber: number;
  readonly episodeNumber: number;
  readonly title: string;
}

/** A movie or album that is wanted, or an episode. */
export interface WantedEntry {
  readonly itemId: number;
  readonly module: LibraryModule;
  readonly title: string;
  readonly sortTitle: string;
  /** Null for a movie or album. */
  readonly episode: EpisodePlace | null;
  /** Air or release date; empty when none is known. */
  readonly date: string;
}

interface ItemName {
  readonly id: number;
  readonly module: string;
  readonly title: string;
  readonly sortTitle: string;
  readonly releaseDate: string | null;
}

const LISTED = "(SELECT value FROM json_each(?))";

/** Everything wanted in these libraries, in a fixed number of queries. */
export function wantedEntries(
  { db, settings }: { readonly db: Database; readonly settings: SettingsService },
  modules: readonly LibraryModule[],
): readonly WantedEntry[] {
  const targets: readonly MissingTarget[] = createWanted({ db, settings }).missing();
  const itemIds = JSON.stringify(targets.map((target) => target.itemId));
  const episodeIds = JSON.stringify(targets.flatMap(({ episodeId }) => episodeId ?? []));
  const items = new Map(
    db
      .query<ItemName, [string]>(
        `SELECT i.id, i.module, i.title, i.sort_title AS sortTitle,
                COALESCE(a.release_date, m.release_date) AS releaseDate
         FROM items i LEFT JOIN albums a ON a.item_id = i.id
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
                e.episode_number AS episodeNumber, e.title, e.air_date AS airDate
         FROM episodes e JOIN seasons s ON s.id = e.season_id
         WHERE e.id IN ${LISTED}`,
      )
      .all(episodeIds)
      .map((episode) => [episode.id, episode]),
  );
  return targets.flatMap(({ itemId, episodeId }): readonly WantedEntry[] => {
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
    return [{ itemId, module, title, sortTitle, episode, date: date ?? "" }];
  });
}

/** Whether these libraries hold anything at all. */
export function hasItems(db: Database, modules: readonly LibraryModule[]): boolean {
  const found = db
    .query<{ one: number }, [string]>(
      `SELECT 1 AS one FROM items WHERE module IN ${LISTED} LIMIT 1`,
    )
    .get(JSON.stringify(modules));
  return found !== null;
}
