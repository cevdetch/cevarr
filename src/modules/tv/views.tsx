import {
  asString,
  badge,
  emptyState,
  escapeHtml,
  formatBytes,
  formatDateTime,
  frameCode,
} from "../../ui/html";
import { historyDetails } from "../../ui/history-details";
import {
  libraryAddErrorPage,
  libraryAddPage,
  libraryImportFormPage,
  libraryListPage,
  libraryManualSearchPage,
  libraryNotFoundCard,
  librarySectionHead,
  subtitlesCell,
} from "../../ui/library-views";

export function seriesNotFoundCard(itemId: number): string {
  return libraryNotFoundCard("tv", itemId);
}

export function seriesAddPage(tmdbApiKeyMasked: string, query?: string | null): string {
  return libraryAddPage("tv", tmdbApiKeyMasked, query ?? null);
}

export function addErrorPage(message: string): string {
  return libraryAddErrorPage("tv", message);
}

export interface SeriesConfigurePageOptions {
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

  const seasonRows = seasons
    .map((season) =>
      asString(
        <tr>
          <td class="table__num table__mono">{String(season.seasonNumber).padStart(2, "0")}</td>
          <td>
            <strong>{escapeHtml(season.title)}</strong>
            {season.overview === "" ? undefined : (
              <span class="table__sub">{escapeHtml(season.overview)}</span>
            )}
          </td>
          <td class="table__num">{String(season.seasonNumber)}</td>
          <td>
            <label class="checkbox">
              <input
                name={`season-${String(season.seasonNumber)}-monitored`}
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
      {librarySectionHead(`Configure ${title}`, "Acquire / TV")}
      {error === null ? undefined : (
        <p class="form__error" role="alert" id="series-title-error">
          {escapeHtml(error)}
        </p>
      )}
      <div class="facts">
        <span class="facts__label">Provider</span>
        <span class="facts__value mono">TMDB {escapeHtml(providerId)}</span>
        <span class="facts__label">First air date</span>
        <span class="facts__value">{escapeHtml(firstAirDate ?? "—")}</span>
        <span class="facts__label">Seasons</span>
        <span class="facts__value">{String(seasons.length)}</span>
      </div>
      <form method="post" action={`/tv/add/${providerId}/configure`} class="form form--wide mt-4">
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
          <p class="form__hint">
            Stored locally. Change it if TMDB's title does not match your library.
          </p>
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
                <option
                  value={String(folder.id)}
                  selected={folder.id === selectedRootFolderId ? true : undefined}
                >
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
                <option
                  value={String(profile.id)}
                  selected={profile.id === selectedProfileId ? true : undefined}
                >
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
          <a href="/tv/add" class="button button--ghost">
            Cancel
          </a>
        </div>
      </form>
    </article>,
  );
}

export interface ImportFormPageOptions {
  readonly itemId: number;
  readonly itemTitle: string;
  readonly module: "movies" | "tv";
  readonly downloads: readonly {
    readonly id: number;
    readonly releaseTitle: string;
    readonly status: string;
    readonly savePath: string;
  }[];
  readonly error: string | null;
}

export function importFormPage(options: ImportFormPageOptions): string {
  return libraryImportFormPage(options);
}

export interface ManualSearchPageOptions {
  readonly itemId: number;
  readonly itemTitle: string;
  readonly query: string | null;
  readonly results: readonly {
    readonly title: string;
    readonly resolution: string | null;
    readonly source: string | null;
    readonly codec: string | null;
    readonly hdr: string | null;
    readonly language: string | null;
    readonly releaseGroup: string | null;
    readonly accepted: boolean;
    readonly customFormatScore: number;
    readonly matchedFormats: readonly string[];
    readonly reason: string | null;
    readonly seeders: number;
    readonly peers: number;
    readonly size: number;
    readonly publishDate: string | null;
    readonly indexer: string;
    readonly link: string | null;
  }[];
  readonly error: string | null;
  readonly profile: {
    readonly name: string;
    readonly qualities: readonly { readonly resolution: string; readonly source: string }[];
    readonly cutoff: number;
  } | null;
}

export function manualSearchPage(options: ManualSearchPageOptions): string {
  return libraryManualSearchPage({ module: "tv", ...options });
}

export interface SeriesListPageItem {
  readonly id: number;
  readonly title: string;
  readonly year: number | null;
  readonly status: string;
  readonly monitor: boolean;
  readonly quality: string | null;
  readonly mediaFileId: number | null;
}

export function seriesListPage(options: {
  readonly title: string;
  readonly filter: string;
  readonly query: string | null;
  readonly items: readonly SeriesListPageItem[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly error: string | null;
}): string {
  return libraryListPage({
    title: options.title,
    itemLabel: "series",
    itemLabelPlural: "series",
    module: "tv",
    filter: options.filter,
    query: options.query,
    items: options.items,
    total: options.total,
    limit: options.limit,
    offset: options.offset,
    error: options.error,
  });
}

export interface SeriesDetailPage {
  readonly item: {
    readonly id: number;
    readonly title: string;
    readonly year: number | null;
    readonly overview: string;
    readonly posterPath: string;
    readonly monitor: boolean;
    readonly rootFolderId: number | null;
    readonly folderPath: string;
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
  readonly seasons: readonly {
    readonly id: number;
    readonly seasonNumber: number;
    readonly title: string;
    readonly overview: string;
    readonly posterPath: string;
    readonly monitored: boolean;
    readonly episodeCount: number;
    readonly monitoredEpisodeCount: number;
  }[];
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
  }[];
  readonly history: readonly {
    readonly id: number;
    readonly eventType: string;
    readonly data: Record<string, unknown>;
    readonly createdAt: string;
  }[];
}

export function seriesDetailPage(options: {
  readonly detail: SeriesDetailPage;
  readonly error: string | null;
  readonly clientNames?: Readonly<Record<string, string>>;
  /** Set while the subtitles module is active. */
  readonly subtitles?: boolean;
}): string {
  const { detail, error, subtitles = false } = options;
  const { item, series, seasons, qualityProfile, mediaFiles, history } = detail;

  const seasonRows = seasons
    .map((season) =>
      asString(
        <tr>
          <td class="table__mono">S{String(season.seasonNumber).padStart(2, "0")}</td>
          <td>
            {escapeHtml(season.title)}
            <span class="table__sub">
              {String(season.monitoredEpisodeCount)} of {String(season.episodeCount)} episodes
              monitored
            </span>
          </td>
          <td>
            {season.monitored ? badge("available", "Monitored") : badge("skipped", "Unmonitored")}
          </td>
          <td>
            <form
              method="post"
              action={`/tv/${String(item.id)}/seasons/${String(season.id)}/${season.monitored ? "unmonitor" : "monitor"}`}
            >
              <button type="submit" class="button button--small">
                {season.monitored ? "Unmonitor" : "Monitor"}
              </button>
            </form>
          </td>
        </tr>,
      ),
    )
    .join("");

  const fileRows = mediaFiles
    .map((file) =>
      asString(
        <tr>
          <td class="table__mono">{escapeHtml(file.relativePath)}</td>
          <td>{escapeHtml(file.quality ?? "unknown")}</td>
          <td class="table__num table__mono">{formatBytes(file.size)}</td>
          <td>{escapeHtml(formatDateTime(file.importedAt))}</td>
          {subtitles ? subtitlesCell(file) : undefined}
        </tr>,
      ),
    )
    .join("");

  const historyRows = history
    .map((event) =>
      asString(
        <tr>
          <td>{escapeHtml(formatDateTime(event.createdAt))}</td>
          <td>{badge(event.eventType, event.eventType)}</td>
          <td class="table__mono">
            {escapeHtml(historyDetails(event, item.title, options.clientNames))}
            <details>
              <summary>Raw data</summary>
              {escapeHtml(JSON.stringify(event.data))}
            </details>
          </td>
        </tr>,
      ),
    )
    .join("");

  const firstAirDate = series?.firstAirDate ?? null;

  return asString(
    <>
      <article class="detail">
        <div class="detail__body">
          <p class="page-head__code">TV / FRAME {frameCode(item.id)}</p>
          <h2 class="detail__title">
            {escapeHtml(item.title)}
            {item.year === null ? "" : ` (${String(item.year)})`}
          </h2>
          {error === null ? undefined : (
            <p class="form__error" role="alert">
              {escapeHtml(error)}
            </p>
          )}
          <p class="detail__overview">
            {escapeHtml(item.overview === "" ? "No overview recorded." : item.overview)}
          </p>
          <div class="detail__actions">
            <form method="post" action={`/tv/${String(item.id)}/refresh`}>
              <button type="submit" class="button">
                Refresh metadata
              </button>
            </form>
            <a href={`/tv/${String(item.id)}/search`} class="button button--primary">
              Manual search
            </a>
            <a href={`/tv/${String(item.id)}/edit`} class="button">
              Edit
            </a>
            <span class="detail__actions--divider" aria-hidden="true"></span>
            <a href={`/tv/${String(item.id)}/delete`} class="button button--danger-ghost">
              Delete
            </a>
          </div>
        </div>
        <div class="card card--quiet">
          <div class="facts">
            <span class="facts__label">Status</span>
            <span class="facts__value">{badge(item.status)}</span>
            <span class="facts__label">Monitoring</span>
            <span class="facts__value">{item.monitor ? "Monitored" : "Unmonitored"}</span>
            <span class="facts__label">Network</span>
            <span class="facts__value">{escapeHtml(series?.network ?? "—")}</span>
            <span class="facts__label">First air date</span>
            <span class="facts__value">{escapeHtml(firstAirDate ?? "—")}</span>
            <span class="facts__label">Quality profile</span>
            <span class="facts__value">{escapeHtml(qualityProfile?.name ?? "None")}</span>
            <span class="facts__label">Root folder</span>
            <span class="facts__value mono">
              {escapeHtml(item.folderPath === "" ? "—" : item.folderPath)}
            </span>
            <span class="facts__label">Provider</span>
            <span class="facts__value mono">
              {escapeHtml(item.provider)} / {escapeHtml(item.providerId)}
            </span>
          </div>
        </div>
      </article>
      <article class="card">
        {librarySectionHead("Seasons", `${String(seasons.length)} recorded`)}
        {seasonRows === ""
          ? emptyState({
              title: "No seasons",
              description: "Refresh metadata to pull the season list from TMDB.",
            })
          : asString(
              <div class="table-wrap">
                <table class="table">
                  <thead>
                    <tr>
                      <th>Season</th>
                      <th>Title</th>
                      <th>Monitoring</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>{seasonRows}</tbody>
                </table>
              </div>,
            )}
      </article>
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
        {librarySectionHead("History", `${String(history.length)} events`)}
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

export function seriesEditPage(options: {
  readonly itemId: number;
  readonly itemTitle: string;
  readonly monitor: boolean;
  readonly rootFolders: readonly { readonly id: number; readonly path: string }[];
  readonly qualityProfiles: readonly { readonly id: number; readonly name: string }[];
  readonly selectedProfileId: number | null;
  readonly rootFolderId: number | null;
  readonly error: string | null;
}): string {
  const {
    itemId,
    itemTitle,
    monitor,
    rootFolders,
    qualityProfiles,
    selectedProfileId,
    rootFolderId,
    error,
  } = options;

  return asString(
    <article class="card">
      {librarySectionHead(`Edit series — ${itemTitle}`, "Library / TV")}
      {error === null ? undefined : (
        <p class="form__error" role="alert">
          {escapeHtml(error)}
        </p>
      )}
      <form method="post" action={`/tv/${String(itemId)}/edit`} class="form form--wide mt-4">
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
                <option
                  value={String(folder.id)}
                  selected={folder.id === rootFolderId ? true : undefined}
                >
                  {escapeHtml(folder.path)}
                </option>,
              ),
            )}
          </select>
        </div>
        <div class="form__field">
          <label class="form__label" for="qualityProfileId">
            Quality profile
          </label>
          <select id="qualityProfileId" name="qualityProfileId" class="form__control">
            <option value="">None</option>
            {qualityProfiles.map((profile) =>
              asString(
                <option
                  value={String(profile.id)}
                  selected={profile.id === selectedProfileId ? true : undefined}
                >
                  {escapeHtml(profile.name)}
                </option>,
              ),
            )}
          </select>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Save changes
          </button>
          <a href={`/tv/${String(itemId)}`} class="button button--ghost">
            Cancel
          </a>
        </div>
      </form>
    </article>,
  );
}

export function seriesDeletePage(options: {
  readonly itemId: number;
  readonly itemTitle: string;
  readonly error: string | null;
}): string {
  const { itemId, itemTitle, error } = options;
  return asString(
    <article class="card">
      {librarySectionHead(`Delete series — ${itemTitle}`, "Library / TV")}
      {error === null ? undefined : (
        <p class="form__error" role="alert">
          {escapeHtml(error)}
        </p>
      )}
      <p class="text-muted">
        Deleting removes the database rows for this series, its seasons, and its episodes. Files on
        disk are kept unless you tick the box below. Deleted files cannot be restored.
      </p>
      <form method="post" action={`/tv/${String(itemId)}/delete`} class="form mt-4">
        <label class="checkbox">
          <input name="deleteFiles" type="checkbox" />
          <span>Delete files on disk</span>
        </label>
        <div class="form__actions">
          <button type="submit" class="button button--danger">
            Delete series
          </button>
          <a href={`/tv/${String(itemId)}`} class="button button--ghost">
            Cancel
          </a>
        </div>
      </form>
    </article>,
  );
}
