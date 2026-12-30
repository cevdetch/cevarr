/* eslint-disable import/max-dependencies -- the detail page shares blocks with the other libraries */
import type { SilentClient } from "../../core/downloads/client-health";
import {
  asString,
  badge,
  countOf,
  emptyState,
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
import { blockedImportFacts, lastSearchFact } from "../../ui/search-outcome";
import type { BlockedImport } from "../../core/downloads/blocked-import";
import type { ItemDownload } from "../../core/releases/wanted";
import { noClientReason } from "../../core/downloads/types";
import type { DownloadClientRow } from "../../core/downloads/types";
import { NO_CLIENT_ID, noDownloadClientNotice, withoutClient } from "../../ui/client-notice";
import { titlePoster } from "../../ui/poster";
import { downloadsBlock } from "../../ui/downloads-block";
import type { LastSearch } from "../../core/search-outcomes";
import { versionsCard } from "../../ui/versions-card";
import type { VersionLine } from "../../ui/versions-card";
import { videoQuery } from "../../core/releases/matching";

export function movieAddPage(tmdbApiKeyMasked: string, query?: string | null): string {
  return libraryAddPage("movies", tmdbApiKeyMasked, query ?? null);
}

export function addErrorPage(message: string, query: string | null = null): string {
  return libraryAddErrorPage("movies", message, query);
}

export interface MovieConfigurePageOptions {
  readonly providerId: string;
  readonly title: string;
  readonly year: number | null;
  readonly rootFolders: readonly { readonly id: number; readonly path: string }[];
  readonly qualityProfiles: readonly { readonly id: number; readonly name: string }[];
  readonly selectedRootFolderId: number | null;
  readonly selectedProfileId: number | null;
  readonly monitor: boolean;
  readonly error: string | null;
}

export function movieConfigurePage(options: MovieConfigurePageOptions): string {
  const {
    providerId,
    title,
    year,
    rootFolders,
    qualityProfiles,
    selectedRootFolderId,
    selectedProfileId,
    monitor,
    error,
  } = options;

  return asString(
    <article class="card">
      {librarySectionHead(`Configure ${title}`)}
      {error === null ? undefined : (
        <p class="form__error" role="alert" id="movie-title-error">
          {escapeHtml(error)}
        </p>
      )}
      <div class="facts">
        <span class="facts__label">Provider</span>
        <span class="facts__value mono">TMDB {escapeHtml(providerId)}</span>
        <span class="facts__label">Year</span>
        <span class="facts__value">{year === null ? "—" : String(year)}</span>
      </div>
      <form method="post" action={`/movies/add/${providerId}/configure`} class="form form--wide mt-4">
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
            aria-describedby={error === null ? undefined : "movie-title-error"}
          />
          <p class="form__hint">Stored locally. Change it if TMDB's title does not match your library.</p>
        </div>
        <div class="form__field">
          <label class="form__label" for="year">
            Year
          </label>
          <input
            id="year"
            name="year"
            value={year === null ? "" : String(year)}
            type="number"
            min="1888"
            max="2100"
            class="form__control"
          />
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
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Add movie
          </button>
          <a href="/movies/add" class="button button--ghost">
            Cancel
          </a>
        </div>
      </form>
    </article>,
  );
}

export interface MovieListPageItem {
  readonly id: number;
  readonly title: string;
  readonly year: number | null;
  readonly status: string;
  readonly monitor: boolean;
  readonly quality: string | null;
  readonly mediaFileId: number | null;
  /** A failed download is still the latest word on it. */
  readonly failed?: boolean;
  /** Names of its further versions. */
  readonly versions?: readonly string[];
  /** The address of its poster. */
  readonly picture?: string | null;
}

export function movieListPage(options: {
  readonly title: string;
  readonly filter: string;
  readonly query: string | null;
  readonly items: readonly MovieListPageItem[];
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
    itemLabel: "movie",
    itemLabelPlural: "movies",
    module: "movies",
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

export interface MovieDetailPage {
  readonly item: {
    readonly id: number;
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
  readonly movie: {
    readonly runtime: number | null;
    readonly releaseDate: string | null;
    readonly studio: string;
    readonly certification: string;
  } | null;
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
    readonly versionId: number | null;
  }[];
  readonly history: readonly {
    readonly id: number;
    readonly eventType: string;
    readonly data: Record<string, unknown>;
    readonly createdAt: string;
  }[];
}

export function movieDetailPage(options: {
  readonly detail: MovieDetailPage;
  readonly error: string | null;
  readonly clientNames?: Readonly<Record<string, string>>;
  /** Set while the subtitles module is active. */
  readonly subtitles?: boolean;
  readonly timezone: string;
  readonly lastSearch: LastSearch | null;
  readonly blocked: readonly BlockedImport[];
  readonly downloads: readonly ItemDownload[];
  readonly clients: readonly Pick<DownloadClientRow, "id" | "enabled">[];
  readonly silent: readonly SilentClient[];
  /** Empty when the movie has only its own version. */
  readonly versions: readonly VersionLine[];
}): string {
  const { versions } = options;
  const { detail, error, subtitles = false, timezone, downloads, clients, silent } = options;
  const noClient = noClientReason(clients) !== null;
  const { item, movie, qualityProfile, mediaFiles, history } = detail;
  const href = `/movies/${String(item.id)}`;
  const query = videoQuery(item.title, String(item.year ?? ""));
  const versionNames = new Map(versions.map(({ id, name }) => [id, name]));

  const fileRows = mediaFiles
    .map((file) =>
      asString(
        <tr>
          <td class="table__mono">
            <div class="table__long">{escapeHtml(file.relativePath)}</div>
          </td>
          {versions.length === 0 ? undefined : <td>{escapeHtml(versionNames.get(file.versionId) ?? "")}</td>}
          <td>{escapeHtml(file.quality ?? "Quality unknown")}</td>
          <td class="table__num table__mono">{formatBytes(file.size)}</td>
          <td>{escapeHtml(formatDateTime(file.importedAt, timezone))}</td>
          {subtitles ? subtitlesCell(file) : undefined}
        </tr>,
      ),
    )
    .join("");

  const historyRows = history
    .map((event) =>
      asString(
        <tr>
          <td>{escapeHtml(formatDateTime(event.createdAt, timezone))}</td>
          <td>{badge(event.eventType, eventLabel(event.eventType))}</td>
          <td class="table__mono">
            <div class="table__long">
              {escapeHtml(historyDetails(event, item.title, options.clientNames))}
              <details>
                <summary>Technical details</summary>
                {escapeHtml(rawEventData(event.data))}
              </details>
            </div>
          </td>
        </tr>,
      ),
    )
    .join("");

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
          <p class="detail__overview">{escapeHtml(item.overview === "" ? "No overview recorded." : item.overview)}</p>
          <div class="detail__actions">
            <form method="post" action={`/movies/${String(item.id)}/auto-search`}>
              <button type="submit" class="button button--primary" {...withoutClient(noClient)}>
                Search and grab
              </button>
            </form>
            <a href={manualSearchHref(href, query)} class="button">
              Manual search
            </a>
            <form method="post" action={`/movies/${String(item.id)}/refresh`}>
              <button type="submit" class="button">
                Refresh metadata
              </button>
            </form>
            <a href={`/movies/${String(item.id)}/edit`} class="button">
              Edit
            </a>
            <a href={`${href}/versions/new`} class="button">
              Add version
            </a>
            <span class="detail__actions--divider" aria-hidden="true"></span>
            <a href={`/movies/${String(item.id)}/delete`} class="button button--danger-ghost">
              Delete
            </a>
          </div>
          {downloadsBlock(downloads, { clients, silent, timezone, versionNames })}
        </div>
        <div class="card card--quiet">
          <div class="facts">
            <span class="facts__label">Status</span>
            <span class="facts__value">{badge(item.status)}</span>
            {item.status === "wanted" ? lastSearchFact(options.lastSearch, timezone, downloads.length > 0) : undefined}
            {blockedImportFacts(options.blocked, `/movies/${String(item.id)}/import`)}
            <span class="facts__label">Monitoring</span>
            <span class="facts__value">{item.monitor ? "Monitored" : "Unmonitored"}</span>
            <span class="facts__label">Studio</span>
            <span class="facts__value">{escapeHtml(movie?.studio ?? "—")}</span>
            <span class="facts__label">Release date</span>
            <span class="facts__value">{timeElement(movie?.releaseDate)}</span>
            <span class="facts__label">Runtime</span>
            <span class="facts__value">
              {movie === null || movie.runtime === null ? "—" : `${String(movie.runtime)} min`}
            </span>
            <span class="facts__label">Certification</span>
            <span class="facts__value">{escapeHtml(movie?.certification ?? "—")}</span>
            <span class="facts__label">Quality profile</span>
            <span class="facts__value">{escapeHtml(qualityProfile?.name ?? "None")}</span>
            <span class="facts__label">Root folder</span>
            <span class="facts__value mono">{escapeHtml(item.rootFolder ?? "—")}</span>
            <span class="facts__label">Provider</span>
            <span class="facts__value mono">
              {escapeHtml(item.provider.toUpperCase())} {escapeHtml(item.providerId)}
            </span>
          </div>
        </div>
      </article>
      {versionsCard(versions, { href, query, noClient })}
      <article class="card">
        {librarySectionHead("Media files", `${String(mediaFiles.length)} imported`)}
        {fileRows === ""
          ? emptyState({
              title: "No media files",
              description: "Search for a release, or run a library scan to match existing files.",
            })
          : asString(
              <div class="table-wrap">
                <table class="table">
                  <thead>
                    <tr>
                      <th>Path</th>
                      {versions.length === 0 ? undefined : <th>Version</th>}
                      <th>Quality</th>
                      <th class="table__num">Size</th>
                      <th>Imported</th>
                      {subtitles ? <th>Subtitles</th> : undefined}
                    </tr>
                  </thead>
                  <tbody>{fileRows}</tbody>
                </table>
              </div>,
            )}
      </article>
      <article class="card">
        {librarySectionHead("History", countOf(history.length, "event"))}
        {historyRows === ""
          ? asString(<p class="text-muted">No history for this movie yet.</p>)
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
