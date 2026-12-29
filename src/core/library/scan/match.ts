import type { MetadataProvider } from "../../metadata/types";
import { normalizeTitle } from "../../releases/matcher";
import type { NamedTitle, ScannedType } from "./titles";

export interface TitleMatch {
  readonly providerId: string;
  readonly title: string;
  readonly year: number | null;
  /** Who made it, where that tells titles apart. */
  readonly by?: string;
  /** One title fits the name, and nothing else could be meant. */
  readonly sure: boolean;
}

type Hit = Omit<TitleMatch, "sure">;

async function moviesNamed(metadata: MetadataProvider, { title, year }: NamedTitle): Promise<readonly Hit[]> {
  const inYear = year === null ? [] : await metadata.searchMovies(title, year);
  // A folder can give the year a movie came to one country, which finds nothing here.
  const movies = inYear.length > 0 ? inYear : await metadata.searchMovies(title);
  return movies.map((movie) => ({ providerId: movie.id, title: movie.title, year: movie.year }));
}

async function seriesNamed(metadata: MetadataProvider, { title }: NamedTitle): Promise<readonly Hit[]> {
  const series = await metadata.searchSeries(title);
  return series.map(({ id, name, firstAirDate }) => ({
    providerId: id,
    title: name,
    year: firstAirDate === null ? null : new Date(firstAirDate).getUTCFullYear(),
  }));
}

/** The title on TMDB that a name most likely means; null when there is none. */
export async function matchTitle(
  metadata: MetadataProvider,
  type: ScannedType,
  named: NamedTitle,
): Promise<TitleMatch | null> {
  if (named.title === "") {
    return null;
  }
  const hits = type === "movie" ? await moviesNamed(metadata, named) : await seriesNamed(metadata, named);
  const wanted = normalizeTitle(named.title);
  const sameName = wanted === "" ? [] : hits.filter(({ title }) => normalizeTitle(title) === wanted);
  const fitting = sameName.filter(({ year }) => named.year === null || year === named.year);
  const best = fitting[0] ?? sameName[0] ?? hits[0];
  if (best === undefined) {
    return null;
  }
  // Series folders often leave the year out; a movie without one can be any of its remakes.
  const told = named.year !== null || type === "series";
  return { ...best, sure: told && fitting.length === 1 };
}
