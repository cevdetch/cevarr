import path from "node:path";
import type { EpisodeRow, SeasonRow } from "../../core/library/repository";
import { namedEpisodes } from "../../core/releases/parser";

const AIR_DATE = /(?<!\d)(?<year>(?:19|20)\d{2})[ ._-](?<month>\d{2})[ ._-](?<day>\d{2})(?!\d)/u;
const ABSOLUTE_NUMBER = /[\s_]-[\s_]+(?<number>\d{1,4})(?:v\d)?(?=[\s_.[(]|$)/u;
const PLACEHOLDER_TITLE = /^episode \d+$/u;
const SHORTEST_TITLE = 4;

function words(value: string): string {
  return value
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export interface SuggestionInput {
  readonly relativePath: string;
  readonly seriesTitle: string;
  readonly seasons: readonly SeasonRow[];
  readonly episodes: readonly EpisodeRow[];
}

/** The episodes a file name most likely means; empty when nothing can be read. */
export function suggestedEpisodes(input: SuggestionInput): readonly number[] {
  const { episodes } = input;
  const file = path.basename(input.relativePath);
  const stem = file.slice(0, file.length - path.extname(file).length);
  const named = namedEpisodes(stem);
  const seasonNumbers = new Map(input.seasons.map((season) => [season.id, season.seasonNumber]));
  const ids = (matches: (episode: EpisodeRow) => boolean): readonly number[] =>
    episodes.filter((episode) => matches(episode)).map((episode) => episode.id);

  const byNumber = ids(
    (episode) =>
      named !== null &&
      named.season !== 0 &&
      seasonNumbers.get(episode.seasonId) === named.season &&
      named.episodes.includes(episode.episodeNumber),
  );
  if (byNumber.length > 0) {
    return byNumber;
  }

  const date = AIR_DATE.exec(stem)?.groups;
  if (date !== undefined) {
    const aired = `${date.year ?? ""}-${date.month ?? ""}-${date.day ?? ""}`;
    const byDate = ids((episode) => episode.airDate === aired);
    if (byDate.length > 0) {
      return byDate;
    }
  }

  const name = ` ${words(stem).replace(words(input.seriesTitle), " ")} `;
  const titled = episodes
    .map((episode) => ({ id: episode.id, title: words(episode.title) }))
    .filter(
      ({ title }) => title.length >= SHORTEST_TITLE && !PLACEHOLDER_TITLE.test(title) && name.includes(` ${title} `),
    );
  const longest = Math.max(0, ...titled.map(({ title }) => title.length));
  if (longest > 0) {
    return titled.filter(({ title }) => title.length === longest).map(({ id }) => id);
  }

  const dashed = ABSOLUTE_NUMBER.exec(stem)?.groups?.number;
  const absolute = dashed === undefined ? (named?.episodes ?? []) : [Number(dashed)];
  // Names that count straight through keep season 1 or give the real season; any other season is a different episode.
  const seasonFits = (episode: EpisodeRow): boolean =>
    dashed !== undefined || named?.season === 1 || seasonNumbers.get(episode.seasonId) === named?.season;
  return ids(
    (episode) => episode.absoluteNumber !== null && absolute.includes(episode.absoluteNumber) && seasonFits(episode),
  );
}
