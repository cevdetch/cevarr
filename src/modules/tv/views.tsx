/* eslint-disable import/max-dependencies -- the series page draws on the shared page parts */
import type { SilentClient } from "../../core/downloads/client-health";
import {
  asString,
  badge,
  countOf,
  emptyState,
  episodeCode,
  escapeHtml,
  formatBytes,
  formatDateTime,
  manualSearchHref,
  timeElement,
} from "../../ui/html";
import { eventLabel, historyDetails, rawEventData } from "../../ui/history-details";
import {
  libraryAddErrorPage,
  libraryAddPage,
  libraryListPage,
  librarySectionHead,
  subtitlesCell,
} from "../../ui/library-views";
import type { LibraryListPageOptions } from "../../ui/library-views";
import { blockedImportFacts, episodeSearchNote, lastSearchFact } from "../../ui/search-outcome";
import type { BlockedImport } from "../../core/downloads/blocked-import";
import type { ItemDownload } from "../../core/releases/wanted";
import { noClientReason } from "../../core/downloads/types";
import type { DownloadClientRow } from "../../core/downloads/types";
import { NO_CLIENT_ID, noDownloadClientNotice, withoutClient } from "../../ui/client-notice";
import { tvdbCredit } from "../../ui/credits";
import { titlePoster } from "../../ui/poster";
import { dateFact, fact, foldedFacts, menuForm, menuLink, moreMenu } from "../../ui/title-parts";
import { downloadsBlock, SERIES_DOWNLOAD_LIMIT } from "../../ui/downloads-block";
import type { LastSearch } from "../../core/search-outcomes";
import { EPISODE_STATE_WORDS } from "../../core/releases/episode-state";
import type { EpisodeState } from "../../core/releases/episode-state";
import { replacementNoticeCard } from "../../ui/replacement-notice";
import type { ReplacementNotice } from "../../ui/replacement-notice";
import { OWN_VERSION_NAME, versionsCard } from "../../ui/versions-card";
import type { VersionLine } from "../../ui/versions-card";
import { inAnyVersion } from "./seasons";
import type { EpisodeDetail, EpisodeFile, SeasonDetail, UnplacedFile } from "./seasons";
import type { EpisodeRow } from "../../core/library/repository";
import { itemPath, libraryFor } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import { episodeWords, seasonWords } from "../../core/releases/episode-words";
import { videoQuery } from "../../core/releases/matching";

export function seriesAddPage(module: LibraryModule, tmdbApiKeyMasked: string, query: string | null): string {
  return libraryAddPage(module, tmdbApiKeyMasked, query);
}

export function addErrorPage(module: LibraryModule, message: string, query: string | null = null): string {
  return libraryAddErrorPage(module, message, query);
}

/** The checkbox of a season; a browser sends it only when it is checked. */
export function seasonMonitoredField(seasonNumber: number): string {
  return `season-${String(seasonNumber)}-monitored`;
}

export interface SeriesConfigurePageOptions {
  readonly module: LibraryModule;
  readonly providerId: string;
  readonly title: string;
  readonly firstAirDate: string | null;
  readonly seasons: readonly {
    readonly seasonNumber: number;
    readonly title: string;
    readonly overview: string;
    readonly posterPath: string;
    readonly monitored: boolean;
  }[];
  readonly rootFolders: readonly { readonly id: number; readonly path: string }[];
  readonly qualityProfiles: readonly { readonly id: number; readonly name: string }[];
  readonly selectedRootFolderId: number | null;
  readonly selectedProfileId: number | null;
  readonly monitor: boolean;
  readonly error: string | null;
}

export function seriesConfigurePage(options: SeriesConfigurePageOptions): string {
  const {
    providerId,
    title,
    firstAirDate,
    seasons,
    rootFolders,
    qualityProfiles,
    selectedRootFolderId,
    selectedProfileId,
    monitor,
    error,
  } = options;
  const addPath = `${libraryFor(options.module).basePath}/add`;

  const seasonRows = seasons
    .map((season) =>
      asString(
        <tr>
          <td class="table__num table__mono">{String(season.seasonNumber).padStart(2, "0")}</td>
          <td>
            <strong>{escapeHtml(season.title)}</strong>
            {season.overview === "" ? undefined : <span class="table__sub">{escapeHtml(season.overview)}</span>}
          </td>
          <td class="table__num">{String(season.seasonNumber)}</td>
          <td>
            <label class="checkbox">
              <input
                name={seasonMonitoredField(season.seasonNumber)}
                type="checkbox"
                checked={season.monitored ? true : undefined}
              />
              <span>Monitor</span>
            </label>
          </td>
        </tr>,
      ),
    )
    .join("");

  return asString(
    <article class="card">
      {librarySectionHead(`Configure ${title}`)}
      {error === null ? undefined : (
        <p class="form__error" role="alert" id="series-title-error">
          {escapeHtml(error)}
        </p>
      )}
      <div class="facts">
        <span class="facts__label">Provider</span>
        <span class="facts__value mono">TMDB {escapeHtml(providerId)}</span>
        <span class="facts__label">First air date</span>
        <span class="facts__value">{timeElement(firstAirDate)}</span>
        <span class="facts__label">Seasons</span>
        <span class="facts__value">{String(seasons.length)}</span>
      </div>
      <form method="post" action={`${addPath}/${providerId}/configure`} class="form form--wide mt-4">
        <input name="providerId" value={providerId} type="hidden" />
        <div class="form__field">
          <label class="form__label" for="title">
            Title
          </label>
          <input
            id="title"
            name="title"
            value={title}
            type="text"
            class="form__control"
            required
            aria-invalid={error === null ? undefined : "true"}
            aria-describedby={error === null ? undefined : "series-title-error"}
          />
          <p class="form__hint">Stored locally. Change it if TMDB's title does not match your library.</p>
        </div>
        <div class="form__field">
          <label class="form__label" for="monitor">
            Monitoring
          </label>
          <select id="monitor" name="monitor" class="form__control">
            <option value="true" selected={monitor ? true : undefined}>
              Monitor for downloads
            </option>
            <option value="false" selected={monitor ? undefined : true}>
              Do not monitor
            </option>
          </select>
        </div>
        <div class="form__field">
          <label class="form__label" for="rootFolderId">
            Root folder
          </label>
          <select id="rootFolderId" name="rootFolderId" class="form__control">
            <option value="">None</option>
            {rootFolders.map((folder) =>
              asString(
                <option value={String(folder.id)} selected={folder.id === selectedRootFolderId ? true : undefined}>
                  {escapeHtml(folder.path)}
                </option>,
              ),
            )}
          </select>
          <p class="form__hint">Required before imports can be filed. Add folders in settings.</p>
        </div>
        <div class="form__field">
          <label class="form__label" for="qualityProfileId">
            Quality profile
          </label>
          <select id="qualityProfileId" name="qualityProfileId" class="form__control">
            <option value="">None</option>
            {qualityProfiles.map((profile) =>
              asString(
                <option value={String(profile.id)} selected={profile.id === selectedProfileId ? true : undefined}>
                  {escapeHtml(profile.name)}
                </option>,
              ),
            )}
          </select>
        </div>
        <h3 class="form__legend mt-4">Seasons</h3>
        <div class="table-wrap">
          <table class="table">
            <thead>
              <tr>
                <th>#</th>
                <th>Season</th>
                <th class="table__num">Number</th>
                <th>Monitoring</th>
              </tr>
            </thead>
            <tbody>
              {seasonRows === "" ? (
                <tr>
                  <td colspan="4" class="text-muted">
                    TMDB returned no seasons for this series.
                  </td>
                </tr>
              ) : (
                seasonRows
              )}
            </tbody>
          </table>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Add series
          </button>
          <a href={addPath} class="button button--ghost">
            Cancel
          </a>
        </div>
      </form>
    </article>,
  );
}

export interface SeriesListPageItem {
  readonly id: number;
  readonly title: string;
  readonly year: number | null;
  readonly status: string;
  readonly monitor: boolean;
  readonly quality: string | null;
  readonly mediaFileId: number | null;
  readonly missing?: number;
  /** A failed download is still the latest word on it. */
  readonly failed?: boolean;
  /** Names of its further versions. */
  readonly versions?: readonly string[];
  /** The address of its poster. */
  readonly picture?: string | null;
}

export function seriesListPage(options: {
  readonly module: LibraryModule;
  readonly title: string;
  readonly filter: string;
  readonly query: string | null;
  readonly items: readonly SeriesListPageItem[];
  readonly total: number;
  readonly librarySize: number;
  readonly limit: number;
  readonly offset: number;
  readonly error: string | null;
  readonly clients?: LibraryListPageOptions["clients"];
  readonly selected?: LibraryListPageOptions["selected"];
  readonly view: LibraryListPageOptions["view"];
}): string {
  return libraryListPage({
    title: options.title,
    itemLabel: "series",
    itemLabelPlural: "series",
    module: options.module,
    filter: options.filter,
    query: options.query,
    items: options.items,
    total: options.total,
    librarySize: options.librarySize,
    limit: options.limit,
    offset: options.offset,
    error: options.error,
    clients: options.clients,
    selected: options.selected,
    view: options.view,
  });
}

export interface SeriesDetailPage {
  readonly item: {
    readonly id: number;
    readonly module: string;
    readonly title: string;
    readonly year: number | null;
    readonly overview: string;
    readonly posterPath: string;
    readonly monitor: boolean;
    readonly rootFolderId: number | null;
    readonly rootFolder: string | null;
    readonly status: string;
    readonly provider: string;
    readonly providerId: string;
    readonly qualityProfileId: number | null;
  };
  readonly series: {
    readonly itemId: number;
    readonly network: string;
    readonly firstAirDate: string | null;
    readonly status: string;
  } | null;
  readonly seasons: readonly SeasonDetail[];
  readonly unplacedFiles: readonly UnplacedFile[];
  readonly asideFiles: readonly UnplacedFile[];
  readonly qualityProfile: {
    readonly id: number;
    readonly name: string;
    readonly qualities: readonly { readonly resolution: string; readonly source: string }[];
    readonly cutoff: number;
  } | null;
  readonly mediaFiles: readonly {
    readonly id: number;
    readonly path: string;
    readonly relativePath: string;
    readonly size: number;
    readonly quality: string | null;
    readonly importedAt: string;
    readonly episodeIds: readonly number[];
    readonly versionId: number | null;
  }[];
  readonly history: readonly {
    readonly id: number;
    readonly episodeId: number | null;
    readonly eventType: string;
    readonly data: Record<string, unknown>;
    readonly createdAt: string;
  }[];
}

const STATE_TONES: Readonly<Record<EpisodeState, string>> = {
  onDisk: "available",
  downloading: "downloading",
  notMonitored: "skipped",
  noAirDate: "skipped",
  notYetAired: "skipped",
  missing: "wanted",
  unknown: "skipped",
};

function twoDigits(value: number): string {
  return String(value).padStart(2, "0");
}

/** What to call the versions of a series, by id; empty while it has only its own. */
type VersionNames = ReadonlyMap<number | null, string>;

/** Names the version of a file beside it, for a series with several. */
function versionNote(names: VersionNames, { versionId }: UnplacedFile): string | undefined {
  const name = names.get(versionId);
  return name === undefined ? undefined : asString(<span>Version {escapeHtml(name)}</span>);
}

/** The files set to hold no episode, such as extras and trailers. */
function asideList(seriesHref: string, files: readonly UnplacedFile[], names: VersionNames): string {
  return asString(
    <div class="series-aside">
      <p>Holds no episode</p>
      <ul class="series-notice__files">
        {files
          .map((file) =>
            asString(
              <li>
                <span class="series-notice__file">{escapeHtml(file.relativePath)}</span>
                {versionNote(names, file)}
                <a
                  class="button button--small button--ghost"
                  href={`${seriesHref}/files/${String(file.id)}/episodes`}
                  aria-label={escapeHtml(`Change episodes for ${file.relativePath}`)}
                >
                  Change episodes
                </a>
              </li>,
            ),
          )
          .join("")}
      </ul>
    </div>,
  );
}

function unplacedNotice(seriesHref: string, files: readonly UnplacedFile[], names: VersionNames): string {
  const one = files.length === 1;
  const kept = names.size === 0 ? "this series" : "that version of this series";
  return asString(
    <div class="series-notice">
      <p>Cevarr cannot tell which episodes {one ? "this file holds" : "these files hold"}:</p>
      <ul class="series-notice__files">
        {files
          .map((file) =>
            asString(
              <li>
                <span class="series-notice__file">{escapeHtml(file.relativePath)}</span>
                <span>
                  {formatBytes(file.size)} · {escapeHtml(file.quality ?? "Quality unknown")}
                </span>
                {versionNote(names, file)}
                <a
                  class="button button--small"
                  href={`${seriesHref}/files/${String(file.id)}/episodes`}
                  aria-label={escapeHtml(`Link ${file.relativePath} to episodes`)}
                >
                  Link to episodes
                </a>
              </li>,
            ),
          )
          .join("")}
      </ul>
      <p>
        Until {one ? "it is linked to its" : "they are linked to their"} episodes, Cevarr does not search for or grab
        any episode of {kept} on its own.
      </p>
    </div>,
  );
}

/** Why a monitored episode is still not monitored. */
function unwatchedReason(): string {
  return "Series is not monitored";
}

function monitorForm(options: {
  readonly action: string;
  readonly monitored: boolean;
  readonly name: string;
  readonly class?: string;
}): string {
  const verb = options.monitored ? "Unmonitor" : "Monitor";
  return asString(
    <form method="post" action={`${options.action}/${verb.toLowerCase()}`} class={options.class}>
      <button type="submit" class="button button--small" aria-label={`${verb} ${options.name}`}>
        {verb}
      </button>
    </form>,
  );
}

/** Searches and grabs for one season or episode. */
function searchAndGrabForm(
  seriesHref: string,
  scope: { readonly name: "season" | "episode"; readonly value: number; readonly spoken: string },
  noClient: boolean,
): string {
  return asString(
    <form method="post" action={`${seriesHref}/auto-search`} class="inline-form">
      <input type="hidden" name={scope.name} value={String(scope.value)} />
      <button
        type="submit"
        class="button button--small"
        aria-label={`Search and grab ${scope.spoken}`}
        {...withoutClient(noClient)}
      >
        Search and grab
      </button>
    </form>,
  );
}

/** The series whose seasons and episodes are listed. */
interface ListedSeries {
  /** The page of the series. */
  readonly href: string;
  readonly item: SeriesDetailPage["item"];
  /** The last searches of the episodes that are still wanted. */
  readonly searches: ReadonlyMap<number, LastSearch>;
  readonly timezone: string;
  /** Every episode with its numbering, by id: what a search calls it. */
  readonly numbered: ReadonlyMap<number, EpisodeRow>;
  /** No download client is enabled, so nothing can be searched and grabbed. */
  readonly noClient: boolean;
}

/** The manual search of one season or episode of a series, with the words naming it. */
function partSearchHref(
  { href, item }: ListedSeries,
  about: string,
  ...part: readonly (readonly ["episode" | "season" | "version", number])[]
): string {
  return manualSearchHref(href, videoQuery(item.title, about), ...part);
}

/** The files an episode has in one version, which is named when there are several. */
function episodeFiles(href: string, files: readonly EpisodeFile[], version?: string): string {
  return files
    .map((held) =>
      asString(
        <span class="episodes__file">
          {version === undefined ? undefined : `${escapeHtml(version)}: `}
          {escapeHtml(held.quality ?? "Quality unknown")}, {formatBytes(held.size)}
          <a
            class="episodes__change"
            href={`${href}/files/${String(held.id)}/episodes`}
            aria-label={`Change episodes for ${escapeHtml(held.relativePath)}`}
          >
            Change episodes
          </a>
        </span>,
      ),
    )
    .join("");
}

function episodeHasFiles(episode: EpisodeDetail): boolean {
  return episode.files.length > 0 || episode.versions.some((version) => version.files.length > 0);
}

function deleteFilesLink(
  href: string,
  options: { readonly show: boolean; readonly query: string; readonly spoken: string },
): string | undefined {
  if (!options.show) {
    return undefined;
  }
  return asString(
    <a
      class="button button--small button--danger-ghost"
      href={`${href}/files/delete?${options.query}`}
      aria-label={`Delete files for ${options.spoken}`}
    >
      Delete files
    </a>,
  );
}

function episodeRow(series: ListedSeries, season: SeasonDetail, episode: EpisodeDetail): string {
  const missing = inAnyVersion(episode, "missing");
  const search = missing ? series.searches.get(episode.id) : undefined;
  const code = episodeCode(season.seasonNumber, episode.episodeNumber);
  const title = episode.title === "" ? `Episode ${String(episode.episodeNumber)}` : episode.title;
  const state = badge(STATE_TONES[episode.state], EPISODE_STATE_WORDS[episode.state]);
  const explained = episode.state === "notMonitored" && episode.monitored;
  const own = episode.versions.length === 0 ? undefined : OWN_VERSION_NAME;
  const files = [
    episodeFiles(series.href, episode.files, own),
    ...episode.versions.map((version) => episodeFiles(series.href, version.files, version.name)),
  ].join("");
  const about = episodeWords(
    series.numbered.get(episode.id) ?? { ...episode, tvdbSeasonNumber: null, tvdbEpisodeNumber: null },
    season.seasonNumber,
  );

  return asString(
    <tr id={`episode-${String(episode.id)}`}>
      <td class="table__primary episodes__title">
        <span class="table__mono">{code}</span> {escapeHtml(title)}
      </td>
      <td class="episodes__date">{timeElement(episode.airDate)}</td>
      <td class="episodes__state">
        {own === undefined ? undefined : <span class="table__sub">{own}</span>}
        {episode.state === "downloading" ? <a href="/queue">{state}</a> : state}
        {explained ? <span class="table__sub">{unwatchedReason()}</span> : undefined}
        {episode.versions.map(({ id, name, state: standing }) =>
          asString(
            <span class="table__sub">
              {escapeHtml(name)}: {EPISODE_STATE_WORDS[standing]}.{" "}
              <a
                href={partSearchHref(series, about, ["episode", episode.id], ["version", id])}
                aria-label={`Manual search ${code} for the version ${escapeHtml(name)}`}
              >
                Manual search
              </a>
            </span>,
          ),
        )}
        {search === undefined ? undefined : episodeSearchNote(search, series.timezone)}
        {missing && search === undefined ? (
          <span class="table__sub wide-only">Not searched on its own yet</span>
        ) : undefined}
      </td>
      <td class={files === "" ? "episodes__files episodes__files--none" : "episodes__files"}>
        {files === "" ? "—" : files}
      </td>
      <td class="table__actions episodes__action">
        {missing
          ? searchAndGrabForm(series.href, { name: "episode", value: episode.id, spoken: code }, series.noClient)
          : undefined}
        <a
          class="button button--small"
          href={partSearchHref(series, about, ["episode", episode.id])}
          aria-label={`Manual search ${code}`}
        >
          Manual search
        </a>
        {monitorForm({
          action: `${series.href}/episodes/${String(episode.id)}`,
          monitored: episode.monitored,
          name: code,
          class: "inline-form",
        })}
        {deleteFilesLink(series.href, {
          show: episodeHasFiles(episode),
          query: `episode=${String(episode.id)}`,
          spoken: code,
        })}
      </td>
    </tr>,
  );
}

/** The states counted after what is on disk, in the order they are named. */
const NOT_ON_DISK: readonly EpisodeState[] = [
  "missing",
  "downloading",
  "notYetAired",
  "notMonitored",
  "noAirDate",
  "unknown",
];

export function seasonCounts({ episodes, onDiskCount }: SeasonDetail): string {
  if (episodes.length === 0) {
    return "No episodes recorded";
  }
  const rest = NOT_ON_DISK.flatMap((state) => {
    const count = episodes.filter((episode) => episode.state === state).length;
    return count === 0 ? [] : [`${String(count)} ${EPISODE_STATE_WORDS[state].toLowerCase()}`];
  });
  return [`${String(onDiskCount)} of ${String(episodes.length)} on disk`, ...rest].join(", ");
}

/** The counts of a season, with how much of it each further version has. */
function allCounts(season: SeasonDetail): string {
  const { episodes } = season;
  const further = (episodes[0]?.versions ?? []).map(({ id, name }) => {
    const held = episodes.filter(({ versions }) =>
      versions.some((version) => version.id === id && version.state === "onDisk"),
    );
    return `${name}: ${String(held.length)} of ${String(episodes.length)} on disk`;
  });
  return [seasonCounts(season), ...further].join("; ");
}

/** The longest list of media files shown with every season open. */
const SHORT_FILE_LIST = 20;

function seasonName({ seasonNumber, title }: SeasonDetail): string {
  if (seasonNumber === 0) {
    return "Specials";
  }
  return title === "" ? `Season ${String(seasonNumber)}` : title;
}

interface ShownFiles {
  readonly subtitles: boolean;
  readonly timezone: string;
  readonly versionNames: VersionNames;
}

function fileTable(files: SeriesDetailPage["mediaFiles"], { subtitles, timezone, versionNames }: ShownFiles): string {
  const rows = files
    .map((file) =>
      asString(
        <tr id={`media-file-${String(file.id)}`}>
          <td class="table__mono">
            <div class="table__long">{escapeHtml(file.relativePath)}</div>
          </td>
          {versionNames.size === 0 ? undefined : <td>{escapeHtml(versionNames.get(file.versionId) ?? "")}</td>}
          <td>{escapeHtml(file.quality ?? "Quality unknown")}</td>
          <td class="table__num table__mono">{formatBytes(file.size)}</td>
          <td>{escapeHtml(formatDateTime(file.importedAt, timezone))}</td>
          {subtitles ? subtitlesCell(file) : undefined}
        </tr>,
      ),
    )
    .join("");
  return asString(
    <div class="table-wrap">
      <table class="table">
        <thead>
          <tr>
            <th>Path</th>
            {versionNames.size === 0 ? undefined : <th>Version</th>}
            <th>Quality</th>
            <th class="table__num">Size</th>
            <th>Imported</th>
            {subtitles ? <th>Subtitles</th> : undefined}
          </tr>
        </thead>
        <tbody>{rows}</tbody>
      </table>
    </div>,
  );
}

/**
 * Files without an episode first, then one disclosure per season. A file that
 * covers several seasons is listed under the first.
 */
function fileList(
  { seasons, mediaFiles }: Pick<SeriesDetailPage, "seasons" | "mediaFiles">,
  shown: ShownFiles,
): string {
  const open = mediaFiles.length <= SHORT_FILE_LIST;
  let rest = mediaFiles;
  const groups = seasons.map((season) => {
    const ids = new Set(
      season.episodes.flatMap(({ files, versions }) =>
        [...files, ...versions.flatMap((version) => version.files)].map(({ id }) => id),
      ),
    );
    const held = rest.filter((file) => ids.has(file.id));
    rest = rest.filter((file) => !held.includes(file));
    if (held.length === 0) {
      return "";
    }
    const size = held.reduce((sum, file) => sum + file.size, 0);
    return asString(
      <details class="season" open={open}>
        <summary class="season__summary">
          <span class="season__title">{escapeHtml(seasonName(season))}</span>{" "}
          <span class="season__counts">
            {countOf(held.length, "file", "files")} · {formatBytes(size)}
          </span>
        </summary>
        {fileTable(held, shown)}
      </details>,
    );
  });
  return `${rest.length === 0 ? "" : fileTable(rest, shown)}${groups.join("")}`;
}

function seasonBlock(series: ListedSeries, season: SeasonDetail, open: boolean): string {
  const specials = season.seasonNumber === 0;
  const title = seasonName(season);
  const spoken = specials ? "specials" : `season ${String(season.seasonNumber)}`;
  return asString(
    <div class="season" id={`season-${String(season.id)}`}>
      <div class="season__actions">
        {season.missingCount > 0
          ? searchAndGrabForm(series.href, { name: "season", value: season.id, spoken }, series.noClient)
          : undefined}
        <a
          class="button button--small"
          href={partSearchHref(
            series,
            seasonWords(
              season.episodes.flatMap(({ id }) => series.numbered.get(id) ?? []),
              season.seasonNumber,
            ),
            ["season", season.id],
          )}
          aria-label={`Manual search ${spoken}`}
        >
          Manual search
        </a>
        {monitorForm({
          action: `${series.href}/seasons/${String(season.id)}`,
          monitored: season.monitored,
          name: spoken,
          class: "season__monitor",
        })}
        {deleteFilesLink(series.href, {
          show: season.episodes.some((episode) => episodeHasFiles(episode)),
          query: `season=${String(season.id)}`,
          spoken,
        })}
      </div>
      <details open={open}>
        <summary class="season__summary">
          <span class="table__mono">S{twoDigits(season.seasonNumber)}</span>{" "}
          <span class="season__title">{escapeHtml(title)}</span>
          <span class="season__counts">{escapeHtml(allCounts(season))}</span>
          {season.monitored ? undefined : badge("skipped", "Unmonitored")}
        </summary>
        {season.episodes.length === 0 ? undefined : (
          <div class="table-wrap">
            <table class="table episodes">
              <thead>
                <tr>
                  <th>Episode</th>
                  <th>Air date</th>
                  <th>State</th>
                  <th>File</th>
                  <th>
                    <span class="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>{season.episodes.map((episode) => episodeRow(series, season, episode)).join("")}</tbody>
            </table>
          </div>
        )}
      </details>
    </div>,
  );
}

/** How many episodes are wanted, linking to the first of them in broadcast order. */
function missingLine(seasons: readonly SeasonDetail[]): string | undefined {
  const missing = seasons.flatMap((season) =>
    season.episodes
      .filter((episode) => inAnyVersion(episode, "missing"))
      .map(({ id, episodeNumber }) => ({
        id,
        code: episodeCode(season.seasonNumber, episodeNumber),
      })),
  );
  const [first] = missing;
  if (first === undefined) {
    return undefined;
  }
  return asString(
    <p class="series-missing">
      <a href={`#episode-${String(first.id)}`}>
        {String(missing.length)}
        {missing.length > 1 ? " wanted, first " : " wanted: "}
        {first.code}
      </a>
    </p>,
  );
}

/** A long series gets a link to each season. */
function seasonJumps(seasons: readonly SeasonDetail[]): string | undefined {
  if (seasons.length <= 5) {
    return undefined;
  }
  return asString(
    <nav class="season-jumps" aria-label="Jump to season">
      {seasons
        .map(({ id, seasonNumber }) =>
          asString(
            <a class="button button--small" href={`#season-${String(id)}`}>
              {seasonNumber === 0 ? "Specials" : `S${String(seasonNumber).padStart(2, "0")}`}
            </a>,
          ),
        )
        .join("")}
    </nav>,
  );
}

export function seriesDetailPage(options: {
  readonly detail: SeriesDetailPage;
  readonly error: string | null;
  readonly clientNames?: Readonly<Record<string, string>>;
  /** Set while the subtitles module is active. */
  readonly subtitles?: boolean;
  /** The libraries the series can move to. */
  readonly moveTo: readonly LibraryModule[];
  readonly timezone: string;
  /** A season to show open whatever its state. */
  readonly openSeasonId?: number;
  readonly lastSearch: LastSearch | null;
  /** The last searches of the episodes that are still wanted. */
  readonly episodeSearches: ReadonlyMap<number, LastSearch>;
  /** The episodes of the series as stored, with their numbering. */
  readonly episodes: readonly EpisodeRow[];
  readonly blocked: readonly BlockedImport[];
  readonly downloads: readonly ItemDownload[];
  readonly clients: readonly Pick<DownloadClientRow, "id" | "enabled">[];
  readonly silent: readonly SilentClient[];
  /** Empty when the series has only its own version. */
  readonly versions: readonly VersionLine[];
  readonly replacements?: readonly ReplacementNotice[];
}): string {
  const versionNames = new Map(options.versions.map(({ id, name }) => [id, name]));
  const { detail, error, subtitles = false, timezone, downloads, clients, silent } = options;
  const noClient = noClientReason(clients) !== null;
  const { item, series, seasons, qualityProfile, mediaFiles, history } = detail;

  const href = itemPath(item.module, item.id);
  const listed = {
    href,
    item,
    searches: options.episodeSearches,
    timezone,
    noClient,
    numbered: new Map(options.episodes.map((episode) => [episode.id, episode])),
  };
  // One episode downloading does not make the rest any less missing.
  const missing = seasons.some((season) => season.missingCount > 0);
  // After a search for single episodes only, their rows say what it came to.
  const searchShown = options.lastSearch !== null || options.episodeSearches.size === 0;
  // Newest first, with specials last.
  const listedSeasons = [
    ...seasons.filter((season) => season.seasonNumber !== 0).toReversed(),
    ...seasons.filter((season) => season.seasonNumber === 0),
  ];
  const seasonList = listedSeasons
    .map((season) => seasonBlock(listed, season, season.open || season.id === options.openSeasonId))
    .join("");

  const codes = new Map(
    seasons.flatMap((season) =>
      season.episodes.map((episode) => [episode.id, episodeCode(season.seasonNumber, episode.episodeNumber)]),
    ),
  );
  const historyRows = history
    .map((event) => {
      const code = event.episodeId === null ? undefined : codes.get(event.episodeId);
      return asString(
        <tr>
          <td>{escapeHtml(formatDateTime(event.createdAt, timezone))}</td>
          <td>{badge(event.eventType, eventLabel(event.eventType))}</td>
          <td class="table__mono">
            <div class="table__long">
              {code === undefined ? undefined : (
                <strong class="table__subject">{escapeHtml(`${item.title} ${code}`)}</strong>
              )}
              {escapeHtml(historyDetails(event, item.title, options.clientNames))}
              <details>
                <summary>Technical details</summary>
                {escapeHtml(rawEventData(event.data))}
              </details>
            </div>
          </td>
        </tr>,
      );
    })
    .join("");

  const firstAirDate = series?.firstAirDate ?? null;

  return asString(
    <>
      {noDownloadClientNotice(clients, NO_CLIENT_ID)}
      <article class="detail">
        <div class="detail__body">
          {titlePoster(item.posterPath)}
          {error === null ? undefined : (
            <p class="form__error" role="alert">
              {escapeHtml(error)}
            </p>
          )}
          {missingLine(seasons)}
          <p class="detail__overview">{escapeHtml(item.overview === "" ? "No overview recorded." : item.overview)}</p>
          <div class="detail__actions">
            <form method="post" action={`${href}/auto-search`}>
              <button type="submit" class="button button--primary" {...withoutClient(noClient)}>
                Search and grab
              </button>
            </form>
            <a href={manualSearchHref(href, videoQuery(item.title, ""))} class="button">
              Manual search
            </a>
            <a href={`${href}/edit`} class="button">
              Edit
            </a>
            {moreMenu(
              menuForm(`${href}/refresh`, "Refresh metadata"),
              menuLink(`${href}/versions/new`, "Add version"),
              menuLink(`${href}/rename`, "Rename files"),
              ...options.moveTo.map((module) =>
                menuLink(`${href}/move/${module}`, `Move to ${libraryFor(module).longLabel}`),
              ),
              menuLink(`${href}/delete`, "Delete", { danger: true }),
            )}
          </div>
          {downloadsBlock(downloads, { clients, silent, timezone, limit: SERIES_DOWNLOAD_LIMIT, versionNames })}
        </div>
        <div class="card card--quiet">
          <div class="facts">
            <span class="facts__label">Status</span>
            <span class="facts__value">{badge(item.status)}</span>
            {missing && searchShown ? lastSearchFact(options.lastSearch, timezone, downloads.length > 0) : undefined}
            {blockedImportFacts(options.blocked, `${href}/import`)}
            <span class="facts__label">Monitoring</span>
            <span class="facts__value">{item.monitor ? "Monitored" : "Unmonitored"}</span>
            {fact("Network", series?.network)}
            {dateFact("First air date", firstAirDate)}
            {fact("Quality profile", qualityProfile?.name ?? "None")}
          </div>
          {foldedFacts(
            fact("Root folder", item.rootFolder ?? "None", { mono: true }),
            fact("Provider", `${item.provider.toUpperCase()} ${item.providerId}`, { mono: true }),
          )}
        </div>
      </article>
      {replacementNoticeCard(options.replacements ?? [])}
      {versionsCard(options.versions, { href, query: videoQuery(item.title, ""), noClient })}
      <article class="card">
        {librarySectionHead("Seasons", `${String(seasons.length)} recorded`)}
        {detail.unplacedFiles.length === 0 ? undefined : unplacedNotice(href, detail.unplacedFiles, versionNames)}
        {detail.asideFiles.length === 0 ? undefined : asideList(href, detail.asideFiles, versionNames)}
        {seasonJumps(listedSeasons)}
        {seasonList === ""
          ? emptyState({
              title: "No seasons",
              description: "Refresh metadata to pull the season list from TMDB.",
            })
          : seasonList}
        {options.episodes.some((episode) => episode.tvdbEpisodeNumber !== null)
          ? tvdbCredit("The episode numbers used in searches are")
          : undefined}
      </article>
      <article class="card">
        {librarySectionHead("Media files", `${String(mediaFiles.length)} imported`)}
        {mediaFiles.length === 0
          ? emptyState({
              title: "No media files",
              description: "Search for a release, or run a library scan to match existing files.",
            })
          : fileList(detail, { subtitles, timezone, versionNames })}
      </article>
      <article class="card">
        {librarySectionHead("History", countOf(history.length, "event"))}
        {historyRows === ""
          ? asString(<p class="text-muted">No history for this series yet.</p>)
          : asString(
              <div class="table-wrap">
                <table class="table">
                  <thead>
                    <tr>
                      <th>When</th>
                      <th>Event</th>
                      <th>Data</th>
                    </tr>
                  </thead>
                  <tbody>{historyRows}</tbody>
                </table>
              </div>,
            )}
      </article>
    </>,
  );
}
