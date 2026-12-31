export interface MovieSearchResult {
  readonly id: string;
  readonly title: string;
  readonly year: number | null;
  readonly overview: string;
  readonly posterPath: string | null;
}

export interface SeriesSearchResult {
  readonly id: string;
  readonly name: string;
  readonly firstAirDate: string | null;
  readonly overview: string;
  readonly posterPath: string | null;
}

export interface SeasonDetails {
  readonly seasonNumber: number;
  readonly title: string;
  readonly overview: string;
  readonly posterPath: string | null;
}

export interface EpisodeDetails {
  readonly seasonNumber: number;
  readonly episodeNumber: number;
  readonly title: string;
  readonly airDate: string | null;
  /** In minutes, null when unknown. */
  readonly runtime: number | null;
  readonly overview: string;
  readonly stillPath: string | null;
}

/** What an item is called in one language, by its code without a region. */
export interface ItemTitle {
  readonly language: string;
  readonly title: string;
}

export interface OriginalAndTitles {
  /** The language it was made in, by its code without a region; null when unknown. */
  readonly originalLanguage: string | null;
  readonly titles: readonly ItemTitle[];
}

export interface MovieDetails extends OriginalAndTitles {
  readonly id: string;
  readonly title: string;
  readonly year: number | null;
  readonly overview: string;
  readonly posterPath: string | null;
  readonly runtime: number | null;
  readonly releaseDate: string | null;
  readonly studio: string;
  readonly certification: string;
}

export interface SeriesDetails extends OriginalAndTitles {
  readonly id: string;
  readonly name: string;
  readonly firstAirDate: string | null;
  readonly overview: string;
  readonly posterPath: string | null;
  readonly seasons: readonly SeasonDetails[];
}

export interface FindResult {
  readonly id: string;
  readonly title: string;
  readonly year: number | null;
  readonly type: "movie" | "series";
  readonly posterPath: string | null;
}

export interface MovieExternalIds {
  /** IMDb id such as "tt0133093", when TMDB knows one. */
  readonly imdbId: string | null;
}

export interface SeriesExternalIds extends MovieExternalIds {
  /** TheTVDB series id, when TMDB knows one. */
  readonly tvdbId: number | null;
}

export type TmdbListItemKind = "movie" | "series" | "other";

export interface TmdbListEntry {
  readonly id: string;
  readonly type: TmdbListItemKind;
  readonly title: string;
  readonly year: number | null;
  readonly posterPath: string | null;
}

export interface TmdbListResult {
  readonly id: string;
  readonly name: string;
  readonly entries: readonly TmdbListEntry[];
  readonly truncated: boolean;
}

export interface MetadataProvider {
  readonly searchMovies: (query: string, year?: number) => Promise<MovieSearchResult[]>;
  readonly getMovie: (id: string) => Promise<MovieDetails>;
  readonly searchSeries: (query: string) => Promise<SeriesSearchResult[]>;
  readonly getSeries: (id: string) => Promise<SeriesDetails>;
  readonly getSeasonEpisodes: (id: string, seasonNumber: number) => Promise<EpisodeDetails[]>;
  readonly getMovieExternalIds: (id: string) => Promise<MovieExternalIds>;
  readonly getSeriesExternalIds: (id: string) => Promise<SeriesExternalIds>;
  readonly findById: (provider: "tvdb" | "imdb", id: string) => Promise<FindResult>;
  /** Live, uncached read of a public TMDB list (`/list/{id}`). */
  readonly getList: (id: string) => Promise<TmdbListResult>;
  /** Live, uncached read of a TMDB collection (`/collection/{id}`). */
  readonly getCollection: (id: string) => Promise<TmdbListResult>;
  /** What the last answer said of the saved key; null when it has not been used since the start. */
  readonly keyState?: () => "accepted" | "refused" | null;
}

export class TmdbError extends Error {
  public readonly status: number;
  public readonly isInvalidKey: boolean;

  public constructor(message: string, status: number, isInvalidKey = false) {
    super(message);
    this.name = "TmdbError";
    this.status = status;
    this.isInvalidKey = isInvalidKey;
  }
}
