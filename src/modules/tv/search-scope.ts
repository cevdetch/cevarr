import { itemPath } from "../../core/libraries";
import type { LibraryRepository } from "../../core/library/repository";
import { episodeWords, seasonWords } from "../../core/releases/episode-words";
import { episodeHref, formatBytes } from "../../ui/html";
import type { Crumb } from "../../ui/layout";
import type { SearchScope } from "../../ui/library-views";
import type { SearchScopeResolver } from "../../ui/search-part";
import type { EpisodeDetail, SeasonDetail } from "./seasons";
import type { SeriesDetail } from "./service";
import { seasonCounts } from "./views";

function episodeOnDisk({ files, state }: EpisodeDetail): string {
  if (files.length > 0) {
    const described = files.map((held) => `${held.quality ?? "Quality unknown"}, ${formatBytes(held.size)}`);
    return `On disk: ${described.join("; ")}.`;
  }
  if (state === "downloading") {
    return "Downloading, not on disk yet.";
  }
  if (state === "unknown") {
    return "Cannot tell whether this episode is on disk: a file of this series is not linked to its episodes.";
  }
  return "Nothing on disk yet.";
}

/** The season as one of the further versions has it; as it is for the series' own. */
function inVersion(season: SeasonDetail, named: string | null): SeasonDetail {
  const episodes = season.episodes.map((episode): EpisodeDetail => {
    const version = episode.versions.find(({ id }) => String(id) === named);
    return version === undefined ? episode : { ...episode, state: version.state, files: version.files };
  });
  return { ...season, episodes, onDiskCount: episodes.filter(({ state }) => state === "onDisk").length };
}

interface SeriesScope {
  readonly library: LibraryRepository;
  readonly itemId: number;
  /** The page of the series. */
  readonly href: string;
  readonly season: SeasonDetail;
}

function seasonCrumb(seriesHref: string, season: SeasonDetail): Crumb {
  return {
    href: `${seriesHref}?season=${String(season.id)}#season-${String(season.id)}`,
    label: season.seasonNumber === 0 ? "Specials" : `Season ${String(season.seasonNumber)}`,
  };
}

function forSeason({ library, itemId, href, season }: SeriesScope): SearchScope {
  const crumb = seasonCrumb(href, season);
  const episodes = library.findEpisodesBySeries(itemId).filter((episode) => episode.seasonId === season.id);
  return {
    field: "season",
    id: season.id,
    label: crumb.label,
    about: seasonWords(episodes, season.seasonNumber),
    onDisk: `${seasonCounts(season)}.`,
    backHref: crumb.href,
    season: crumb,
  };
}

function forEpisode(scope: SeriesScope, episode: EpisodeDetail): SearchScope | null {
  const { library, itemId, href, season } = scope;
  const numbered = library.findEpisodesBySeries(itemId).find((row) => row.id === episode.id);
  if (numbered === undefined) {
    return null;
  }
  const stored = episodeWords(
    { episodeNumber: episode.episodeNumber, tvdbSeasonNumber: null, tvdbEpisodeNumber: null },
    season.seasonNumber,
  );
  return {
    field: "episode",
    id: episode.id,
    label: episode.title === "" ? `Episode ${stored}` : `Episode ${stored}, ${episode.title}`,
    about: episodeWords(numbered, season.seasonNumber),
    onDisk: episodeOnDisk(episode),
    backHref: episodeHref(href, season.id, episode.id),
    // Back to the row of this episode, not only to its season.
    season: { ...seasonCrumb(href, season), href: episodeHref(href, season.id, episode.id) },
  };
}

interface Asked {
  readonly itemId: number;
  readonly href: string;
  readonly episode: string | null;
  readonly season: string | null;
  readonly version: string | null;
}

function findScope(
  library: LibraryRepository,
  detail: SeriesDetail | null,
  { itemId, href, episode, season, version }: Asked,
): SearchScope | null {
  const asked = episode ?? season ?? "";
  if (detail === null || (episode !== null && season !== null) || !/^\d+$/u.test(asked)) {
    return null;
  }
  const id = Number(asked);
  for (const listed of detail.seasons) {
    const candidate = inVersion(listed, version);
    const scope = { library, itemId, href, season: candidate };
    if (season !== null && candidate.id === id) {
      return forSeason(scope);
    }
    const found = episode === null ? undefined : candidate.episodes.find((row) => row.id === id);
    if (found !== undefined) {
      return forEpisode(scope, found);
    }
  }
  return null;
}

/** A search of a series for one episode or one season of it. */
export function seriesSearchScope(
  library: LibraryRepository,
  detailOf: (itemId: number) => SeriesDetail | null,
): SearchScopeResolver {
  return (item, field) => {
    const episode = field("episode");
    const season = field("season");
    return episode === null && season === null
      ? undefined
      : findScope(library, detailOf(item.id), {
          itemId: item.id,
          href: itemPath(item.module, item.id),
          episode,
          season,
          version: field("version"),
        });
  };
}
