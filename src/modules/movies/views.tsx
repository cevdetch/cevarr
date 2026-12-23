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

export function movieNotFoundCard(itemId: number): string {
  return libraryNotFoundCard("movies", itemId);
}

export function movieAddPage(tmdbApiKeyMasked: string, query?: string | null): string {
  return libraryAddPage("movies", tmdbApiKeyMasked, query ?? null);
}

export function addErrorPage(message: string): string {
  return libraryAddErrorPage("movies", message);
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
      {librarySectionHead(`Configure ${title}`, "Acquire / Movies")}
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
      <form
        method="post"
        action={`/movies/add/${providerId}/configure`}
        class="form form--wide mt-4"
      >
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
          <p class="form__hint">
            Stored locally. Change it if TMDB's title does not match your library.
          </p>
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
    readonly reason: string | null;
    readonly customFormatScore: number;
    readonly matchedFormats: readonly string[];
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
  return libraryManualSearchPage({ module: "movies", ...options });
}

export interface MovieListPageItem {
  readonly id: number;
  readonly title: string;
  readonly year: number | null;
  readonly status: string;
  readonly monitor: boolean;
  readonly quality: string | null;
  readonly mediaFileId: number | null;
}

export function movieListPage(options: {
  readonly title: string;
  readonly filter: string;
  readonly query: string | null;
  readonly items: readonly MovieListPageItem[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly error: string | null;
}): string {
  return libraryListPage({
    title: options.title,
    itemLabel: "film",
    itemLabelPlural: "movies",
    module: "movies",
    filter: options.filter,
    query: options.query,
    items: options.items,
    total: options.total,
    limit: options.limit,
    offset: options.offset,
    error: options.error,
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
    readonly folderPath: string;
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
}): string {
  const { detail, error, subtitles = false } = options;
  const { item, movie, qualityProfile, mediaFiles, history } = detail;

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

  return asString(
    <>
      <article class="detail">
        <div class="detail__body">
          <p class="page-head__code">MOVIES / FRAME {frameCode(item.id)}</p>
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
            <form method="post" action={`/movies/${String(item.id)}/refresh`}>
              <button type="submit" class="button">
                Refresh metadata
              </button>
            </form>
            <a href={`/movies/${String(item.id)}/search`} class="button button--primary">
              Manual search
            </a>
            <a href={`/movies/${String(item.id)}/edit`} class="button">
              Edit
            </a>
            <span class="detail__actions--divider" aria-hidden="true"></span>
            <a href={`/movies/${String(item.id)}/delete`} class="button button--danger-ghost">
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
            <span class="facts__label">Studio</span>
            <span class="facts__value">{escapeHtml(movie?.studio ?? "—")}</span>
            <span class="facts__label">Release date</span>
            <span class="facts__value">{escapeHtml(movie?.releaseDate ?? "—")}</span>
            <span class="facts__label">Runtime</span>
            <span class="facts__value">
              {movie === null || movie.runtime === null ? "—" : `${String(movie.runtime)} min`}
            </span>
            <span class="facts__label">Certification</span>
            <span class="facts__value">{escapeHtml(movie?.certification ?? "—")}</span>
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

export function movieEditPage(options: {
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
      {librarySectionHead(`Edit movie — ${itemTitle}`, "Library / Movies")}
      {error === null ? undefined : (
        <p class="form__error" role="alert">
          {escapeHtml(error)}
        </p>
      )}
      <form method="post" action={`/movies/${String(itemId)}/edit`} class="form form--wide mt-4">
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
          <a href={`/movies/${String(itemId)}`} class="button button--ghost">
            Cancel
          </a>
        </div>
      </form>
    </article>,
  );
}

export function movieDeletePage(options: {
  readonly itemId: number;
  readonly itemTitle: string;
  readonly error: string | null;
}): string {
  const { itemId, itemTitle, error } = options;
  return asString(
    <article class="card">
      {librarySectionHead(`Delete movie — ${itemTitle}`, "Library / Movies")}
      {error === null ? undefined : (
        <p class="form__error" role="alert">
          {escapeHtml(error)}
        </p>
      )}
      <p class="text-muted">
        Deleting removes the database rows for this movie. Files on disk are kept unless you tick
        the box below. Deleted files cannot be restored.
      </p>
      <form method="post" action={`/movies/${String(itemId)}/delete`} class="form mt-4">
        <label class="checkbox">
          <input name="deleteFiles" type="checkbox" />
          <span>Delete files on disk</span>
        </label>
        <div class="form__actions">
          <button type="submit" class="button button--danger">
            Delete movie
          </button>
          <a href={`/movies/${String(itemId)}`} class="button button--ghost">
            Cancel
          </a>
        </div>
      </form>
    </article>,
  );
}
