import type { MediaFileRow } from "../../core/import/types";
import { isLibraryModule, libraryFor } from "../../core/libraries";
import type { EpisodeRow, ItemRow, LibraryRepository } from "../../core/library/repository";
import { createVersionsRepository } from "../../core/library/versions";
import type { TvDeps } from "../../core/modules";
import { episodeState } from "../../core/releases/episode-state";
import type { EpisodeState } from "../../core/releases/episode-state";
import type { SeriesFiles, Wanted } from "../../core/releases/wanted";

export interface SeasonDetail {
  readonly id: number;
  readonly seasonNumber: number;
  readonly title: string;
  readonly overview: string;
  readonly posterPath: string;
  readonly monitored: boolean;
  readonly episodes: readonly EpisodeDetail[];
  readonly onDiskCount: number;
  /** Episodes missing in any version. */
  readonly missingCount: number;
  /** Whether the episode list starts out open. */
  readonly open: boolean;
}

export interface EpisodeFile {
  readonly id: number;
  readonly relativePath: string;
  readonly quality: string | null;
  readonly size: number;
}

/** An episode in one of the further versions of its series. */
export interface EpisodeVersion {
  readonly id: number;
  readonly name: string;
  readonly state: EpisodeState;
  readonly files: readonly EpisodeFile[];
}

/** An episode, with the state and the files it has in the series' own version. */
export interface EpisodeDetail {
  readonly id: number;
  readonly seasonId: number;
  readonly episodeNumber: number;
  readonly absoluteNumber: number | null;
  readonly title: string;
  readonly airDate: string | null;
  readonly overview: string;
  readonly stillPath: string;
  readonly monitored: boolean;
  readonly state: EpisodeState;
  readonly files: readonly EpisodeFile[];
  /** Empty for a series with only its own version. */
  readonly versions: readonly EpisodeVersion[];
}

export interface UnplacedFile {
  readonly id: number;
  readonly relativePath: string;
  readonly size: number;
  readonly quality: string | null;
  /** Null for a file of the series' own version. */
  readonly versionId: number | null;
}

/** Whether the episode is in this state in any version. */
export function inAnyVersion({ state, versions }: EpisodeDetail, asked: EpisodeState): boolean {
  return state === asked || versions.some((version) => version.state === asked);
}

function needsAction(episode: EpisodeDetail): boolean {
  return inAnyVersion(episode, "missing") || inAnyVersion(episode, "downloading");
}

interface SeasonsAsked {
  readonly item: ItemRow;
  /** The day, YYYY-MM-DD, that air dates are read against. */
  readonly today: string;
  readonly wanted: Wanted;
  /** Every file of the series. */
  readonly files: readonly MediaFileRow[];
}

/** What one version of a series has. */
interface VersionEpisodes {
  readonly id: number | null;
  readonly name: string;
  readonly held: SeriesFiles;
  readonly of: (episode: EpisodeRow) => Pick<EpisodeDetail, "state" | "files">;
}

function versionEpisodes(
  { item, today, wanted, files }: SeasonsAsked,
  { id, name }: Pick<VersionEpisodes, "id" | "name">,
): VersionEpisodes {
  const { episodes, watched } = wanted.releaseStates([item.id], today, id);
  const held = wanted.seriesFiles(item.id, id);
  const filesById = new Map(files.map((file) => [file.id, file]));
  return {
    id,
    name,
    held,
    of: ({ id: episodeId, airDate }) => ({
      state: episodeState(episodes.get(episodeId), watched.has(episodeId), airDate),
      files: (held.episodes.get(episodeId) ?? []).flatMap((fileId) => {
        const file = filesById.get(fileId);
        return file === undefined
          ? []
          : [{ id: fileId, relativePath: file.relativePath, quality: file.quality, size: file.size }];
      }),
    }),
  };
}

function episodeDetail(
  episode: EpisodeRow,
  own: VersionEpisodes,
  further: readonly (VersionEpisodes & { readonly id: number })[],
): EpisodeDetail {
  return {
    id: episode.id,
    seasonId: episode.seasonId,
    episodeNumber: episode.episodeNumber,
    absoluteNumber: episode.absoluteNumber,
    title: episode.title,
    airDate: episode.airDate,
    overview: episode.overview,
    stillPath: episode.stillPath,
    monitored: episode.monitored,
    ...own.of(episode),
    versions: further.map((version) => {
      const { state, files } = version.of(episode);
      return { id: version.id, name: version.name, state, files };
    }),
  };
}

/** The seasons with their episodes in the order the page lists them, and the files outside them. */
export function seasonDetails(
  { db, library }: Pick<TvDeps, "db"> & { readonly library: LibraryRepository },
  asked: SeasonsAsked,
): {
  readonly seasons: readonly SeasonDetail[];
  readonly unplacedFiles: readonly UnplacedFile[];
  readonly asideFiles: readonly UnplacedFile[];
} {
  const { item, today, files } = asked;
  const own = versionEpisodes(asked, { id: null, name: "" });
  const kept =
    isLibraryModule(item.module) && libraryFor(item.module).keepsVersions
      ? createVersionsRepository(db).ofItems([item.id])
      : [];
  const further = kept.map((version) => Object.assign(versionEpisodes(asked, version), { id: version.id }));
  const held = [own, ...further].map((version) => version.held);
  const rows = library.findSeasonsBySeries(item.id);
  const episodeRows = library.findEpisodesBySeries(item.id);
  const listed = [
    ...rows.filter((season) => season.seasonNumber !== 0),
    ...rows.filter((season) => season.seasonNumber === 0),
  ].map((season) => ({
    season,
    episodes: episodeRows
      .filter((episode) => episode.seasonId === season.id)
      .map((episode) => episodeDetail(episode, own, further)),
  }));

  // With nothing to act on, the newest season that has aired is shown; specials last.
  const aired = listed.filter(({ episodes }) =>
    episodes.some(({ airDate }) => airDate !== null && airDate !== "" && airDate <= today),
  );
  const newest = aired.findLast(({ season }) => season.seasonNumber !== 0) ?? aired.at(-1);
  const anyNeedsAction = listed.some(({ episodes }) => episodes.some((episode) => needsAction(episode)));

  const shown = (group: readonly { readonly id: number }[]): readonly UnplacedFile[] =>
    files
      .filter((file) => group.some(({ id }) => id === file.id))
      .map(({ id, relativePath, size, quality, versionId }) => ({ id, relativePath, size, quality, versionId }));

  return {
    seasons: listed.map(({ season, episodes }) => ({
      id: season.id,
      seasonNumber: season.seasonNumber,
      title: season.title,
      overview: season.overview,
      posterPath: season.posterPath,
      monitored: season.monitored,
      episodes,
      onDiskCount: episodes.filter((episode) => episode.state === "onDisk").length,
      missingCount: episodes.filter((episode) => inAnyVersion(episode, "missing")).length,
      open: anyNeedsAction ? episodes.some((episode) => needsAction(episode)) : season.id === newest?.season.id,
    })),
    unplacedFiles: shown(held.flatMap(({ unplaced }) => unplaced)),
    asideFiles: shown(held.flatMap(({ aside }) => aside)),
  };
}
