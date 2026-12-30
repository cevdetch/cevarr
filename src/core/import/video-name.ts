import { libraryFor } from "../libraries";
import type { LibraryModule } from "../libraries";
import type { EpisodeRow, ItemRow } from "../library/repository";
import { renderName, withVersion } from "./naming";

/** The episodes a file holds, in order, and the number of the season of the first. */
export interface HeldEpisodes {
  readonly linked: readonly [EpisodeRow, ...EpisodeRow[]];
  readonly seasonNumber: number;
}

interface VideoFacts {
  readonly item: ItemRow;
  readonly module: LibraryModule;
  /** Null for a movie. */
  readonly episodes: HeldEpisodes | null;
  readonly quality: string | null;
  readonly extension: string;
  readonly template: string | null;
  /** The name of a further version, null for the item's own. */
  readonly version: string | null;
}

/** Whether each episode follows the one before it in the same season. */
function isRun([first, ...rest]: HeldEpisodes["linked"]): boolean {
  return (
    rest.length > 0 &&
    rest.every(
      (episode, index) =>
        episode.seasonId === first.seasonId && episode.episodeNumber === first.episodeNumber + index + 1,
    )
  );
}

/** Orders episodes by season and number, as file names list them. */
export function inOrder(episodes: Iterable<EpisodeRow>, seasonNumbers: ReadonlyMap<number, number>): EpisodeRow[] {
  const seasonOf = (episode: EpisodeRow): number => seasonNumbers.get(episode.seasonId) ?? 0;
  return [...episodes].toSorted(
    (left, right) => seasonOf(left) - seasonOf(right) || left.episodeNumber - right.episodeNumber,
  );
}

/** Whether the names of this library say the quality. */
export function namesQuality(module: LibraryModule, template: string | null): boolean {
  return /\{\{\s*quality\b/u.test(template ?? libraryFor(module).namingTemplate);
}

/** The place of a video below its root folder, named by the first of its episodes or by their run. */
export function videoName({ item, module, episodes, quality, extension, template, version }: VideoFacts): string {
  const [first] = episodes?.linked ?? [];
  const last = episodes?.linked.at(-1);
  const name = renderName({
    item,
    module,
    ...(episodes === null || first === undefined
      ? {}
      : {
          season: { seasonNumber: episodes.seasonNumber },
          episode: {
            episodeNumber: first.episodeNumber,
            ...(last !== undefined && isRun(episodes.linked) ? { lastEpisodeNumber: last.episodeNumber } : {}),
            title: first.title,
          },
        }),
    quality,
    extension,
    template,
  });
  return withVersion(name, version);
}
