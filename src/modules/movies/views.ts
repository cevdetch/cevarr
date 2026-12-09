import {
  badge,
  emptyState,
  escapeAttribute,
  escapeHtml,
  formatBytes,
  formatDateTime,
  frameCode,
} from "../../ui/html";

const FILTER_LABELS: Record<string, string> = {
  all: "All",
  monitored: "Monitored",
  missing: "Missing",
  downloading: "Downloading",
};

export function movieNotFoundCard(itemId: number): string {
  return `<article class="card">
    <p class="error-code">404</p>
    <h2 class="card__title">Movie not found</h2>
    <p class="text-muted">Frame ${frameCode(itemId)} is not in the library.</p>
    <a href="/movies" class="button button--primary">Back to movies</a>
  </article>`;
}

export function filterUrl(filter: string, query: string | null, offset: number): string {
  const params = new URLSearchParams({ filter, offset: String(offset) });
  if (query !== null && query !== "") {
    params.set("query", query);
  }
  return `/movies?${params.toString()}`;
}

function sectionHead(title: string, meta: string): string {
  return `<div class="section-head">
    <h2 class="card__title">${escapeHtml(title)}</h2>
    <span class="section-head__meta">${escapeHtml(meta)}</span>
  </div>`;
}

function filterChips(filter: string, query: string | null): string {
  return `<nav class="chips" aria-label="Library filters">${Object.entries(FILTER_LABELS)
    .map(
      ([value, label]) => `<a
        class="chip${value === filter ? " chip--current" : ""}"
        href="${escapeAttribute(filterUrl(value, query, 0))}"
        ${value === filter ? 'aria-current="page"' : ""}
      >${escapeHtml(label)}</a>`,
    )
    .join("")}</nav>`;
}

function pagination(options: {
  readonly filter: string;
  readonly query: string | null;
  readonly offset: number;
  readonly limit: number;
  readonly total: number;
}): string {
  const { filter, query, offset, limit, total } = options;
  const pages = Math.max(1, Math.ceil(total / limit));
  const currentPage = Math.floor(offset / limit) + 1;
  const first = total === 0 ? 0 : offset + 1;
  const last = Math.min(offset + limit, total);
  return `<div class="pagination">
    <span class="pagination__status">Showing ${String(first)}–${String(last)} of ${String(total)} · page ${String(currentPage)} of ${String(pages)}</span>
    <span class="pagination__links">
      ${
        currentPage > 1
          ? `<a class="button button--small" href="${escapeAttribute(filterUrl(filter, query, Math.max(0, offset - limit)))}">Previous</a>`
          : ""
      }
      ${
        currentPage < pages
          ? `<a class="button button--small" href="${escapeAttribute(filterUrl(filter, query, offset + limit))}">Next</a>`
          : ""
      }
    </span>
  </div>`;
}

export function movieAddPage(tmdbApiKeyMasked: string): string {
  return `<article class="card">
    ${sectionHead("Add movie", "Acquire / Movies")}
    <p class="text-muted">
      Search TMDB for a film. You choose the root folder and quality profile on the next
      step before anything is written to disk.
    </p>
    <form method="get" action="/movies/add" class="form form--wide mt-4" role="search">
      <div class="form__field">
        <label class="form__label" for="query">Movie title</label>
        <input
          id="query"
          name="query"
          class="form__control"
          type="search"
          required
          autofocus
          autocomplete="off"
          placeholder="e.g. The Matrix"
        />
        <p class="form__hint">Search is sent to TMDB only. Cevarr stores matches after you add them.</p>
      </div>
      <div class="form__actions">
        <button type="submit" class="button button--primary">Search TMDB</button>
      </div>
    </form>
    <p class="form__hint mt-4">
      TMDB key: <span class="mono">${escapeHtml(tmdbApiKeyMasked === "" ? "not configured" : tmdbApiKeyMasked)}</span>
      · <a href="/settings?section=metadata">Configure metadata</a>
    </p>
  </article>`;
}

export function addErrorPage(message: string): string {
  return `<article class="card">
    ${sectionHead("Add movie", "Acquire / Movies")}
    <p class="form__error" role="alert">${escapeHtml(message)}</p>
    <div class="form__actions">
      <a href="/movies/add" class="button button--primary">Try another search</a>
      <a href="/movies" class="button button--ghost">Back to movies</a>
    </div>
  </article>`;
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

  const folderOptions = rootFolders
    .map(
      (folder) =>
        `<option value="${String(folder.id)}"${folder.id === selectedRootFolderId ? " selected" : ""}>${escapeHtml(folder.path)}</option>`,
    )
    .join("");

  const profileOptions = qualityProfiles
    .map(
      (profile) =>
        `<option value="${String(profile.id)}"${profile.id === selectedProfileId ? " selected" : ""}>${escapeHtml(profile.name)}</option>`,
    )
    .join("");

  return `<article class="card">
    ${sectionHead(`Configure ${title}`, "Acquire / Movies")}
    ${error === null ? "" : `<p class="form__error" role="alert">${escapeHtml(error)}</p>`}
    <div class="facts">
      <span class="facts__label">Provider</span>
      <span class="facts__value mono">TMDB ${escapeHtml(providerId)}</span>
      <span class="facts__label">Year</span>
      <span class="facts__value">${year === null ? "—" : String(year)}</span>
    </div>
    <form method="post" action="/movies/add/${escapeAttribute(providerId)}/configure" class="form form--wide mt-4">
      <input name="providerId" value="${escapeAttribute(providerId)}" type="hidden" />
      <div class="form__field">
        <label class="form__label" for="title">Title</label>
        <input
          id="title"
          name="title"
          value="${escapeAttribute(title)}"
          type="text"
          class="form__control"
          required
        />
        <p class="form__hint">Stored locally. Change it if TMDB's title does not match your library.</p>
      </div>
      <div class="form__field">
        <label class="form__label" for="year">Year</label>
        <input
          id="year"
          name="year"
          value="${year === null ? "" : String(year)}"
          type="number"
          min="1888"
          max="2100"
          class="form__control"
        />
      </div>
      <div class="form__field">
        <label class="form__label" for="monitor">Monitoring</label>
        <select id="monitor" name="monitor" class="form__control">
          <option value="true"${monitor ? " selected" : ""}>Monitor for downloads</option>
          <option value="false"${monitor ? "" : " selected"}>Do not monitor</option>
        </select>
      </div>
      <div class="form__field">
        <label class="form__label" for="rootFolderId">Root folder</label>
        <select id="rootFolderId" name="rootFolderId" class="form__control">
          <option value="">None</option>
          ${folderOptions}
        </select>
        <p class="form__hint">Required before imports can be filed. Add folders in settings.</p>
      </div>
      <div class="form__field">
        <label class="form__label" for="qualityProfileId">Quality profile</label>
        <select id="qualityProfileId" name="qualityProfileId" class="form__control">
          <option value="">None</option>
          ${profileOptions}
        </select>
      </div>
      <div class="form__actions">
        <button type="submit" class="button button--primary">Add movie</button>
        <a href="/movies/add" class="button button--ghost">Cancel</a>
      </div>
    </form>
  </article>`;
}

export interface ImportFormPageOptions {
  readonly itemId: number;
  readonly itemTitle: string;
  readonly module: "movies" | "tv";
  readonly downloads: readonly {
    readonly id: number;
    readonly releaseTitle: string;
    readonly status: string;
  }[];
  readonly error: string | null;
}

export function importFormPage(options: ImportFormPageOptions): string {
  const { itemId, itemTitle, module, downloads, error } = options;
  const rows = downloads
    .map(
      (download) => `<tr>
        <td class="table__mono">${frameCode(download.id)}</td>
        <td>${escapeHtml(download.releaseTitle)}</td>
        <td>${badge(download.status)}</td>
        <td>
          <form method="post" action="/${escapeAttribute(module)}/${String(itemId)}/import">
            <input name="downloadId" value="${String(download.id)}" type="hidden" />
            <input name="sourcePath" value="" type="hidden" />
            <button type="submit" class="button button--small">Import</button>
          </form>
        </td>
      </tr>`,
    )
    .join("");

  return `<article class="card">
    ${sectionHead(`Manual import — ${itemTitle}`, "Library / Import")}
    ${error === null ? "" : `<p class="form__error" role="alert">${escapeHtml(error)}</p>`}
    <p class="text-muted">
      Enter the completed download's source path and import it into the library. Cevarr copies
      the files to the item's root folder and records the quality.
    </p>
    <form method="post" action="/${escapeAttribute(module)}/${String(itemId)}/import" class="form form--wide mt-4">
      <div class="form__field">
        <label class="form__label" for="sourcePath">Source path</label>
        <input
          id="sourcePath"
          name="sourcePath"
          class="form__control"
          required
          placeholder="e.g. /downloads/The Matrix (1999)/The.Matrix.1999.1080p.mkv"
        />
        <p class="form__hint">A file or a directory. Directories are imported recursively.</p>
      </div>
      <input name="downloadId" value="" type="hidden" />
      <div class="form__actions">
        <button type="submit" class="button button--primary">Import</button>
      </div>
    </form>
    <h3 class="form__legend mt-4">Completed downloads</h3>
    ${
      rows === ""
        ? `<p class="text-muted">No completed downloads for this item. Wait for the queue, or import from a path above.</p>`
        : `<div class="table-wrap">
            <table class="table">
              <thead><tr><th>#</th><th>Release</th><th>Status</th><th></th></tr></thead>
              <tbody>${rows}</tbody>
            </table>
          </div>`
    }
    <p class="form__hint mt-4"><a href="/movies/${String(itemId)}">Back to movie</a> · <a href="/movies">Back to movies</a></p>
  </article>`;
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
    readonly seeders: number;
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
  const { itemId, itemTitle, query, results, error, profile } = options;

  const rows = results
    .map(
      (release) => `<tr>
        <td>
          <span class="table__truncate" title="${escapeAttribute(release.title)}">${escapeHtml(release.title)}</span>
          <span class="table__sub">${escapeHtml(release.indexer)}${release.publishDate === null ? "" : ` · ${escapeHtml(release.publishDate)}`}</span>
        </td>
        <td>${escapeHtml(release.resolution ?? "—")}<span class="table__sub">${escapeHtml(release.source ?? "—")}</span></td>
        <td class="table__mono">${escapeHtml(release.codec ?? "—")}${release.hdr === null ? "" : `<span class="table__sub">${escapeHtml(release.hdr)}</span>`}</td>
        <td>${escapeHtml(release.language ?? "—")}</td>
        <td>${escapeHtml(release.releaseGroup ?? "—")}</td>
        <td class="table__num table__mono">${String(release.seeders)}</td>
        <td class="table__num table__mono">${formatBytes(release.size)}</td>
        <td>
          ${release.accepted ? badge("available", "Accepted") : badge("failed", "Rejected")}
          ${release.reason === null ? "" : `<span class="table__sub">${escapeHtml(release.reason)}</span>`}
        </td>
        <td>
          ${
            release.accepted
              ? `<form method="post" action="/movies/grab">
                  <input name="itemId" value="${String(itemId)}" type="hidden" />
                  <input name="title" value="${escapeAttribute(release.title)}" type="hidden" />
                  <input name="link" value="${escapeAttribute(release.link ?? "")}" type="hidden" />
                  <button type="submit" class="button button--small button--primary">Grab</button>
                </form>`
              : `<span class="text-muted">—</span>`
          }
        </td>
      </tr>`,
    )
    .join("");

  const qualityLadder =
    profile === null
      ? `<p class="text-muted">No quality profile assigned to this item. Add one in settings to rank releases.</p>`
      : `<div class="table-wrap">
          <table class="table">
            <thead><tr><th class="table__num">#</th><th>Resolution</th><th>Source</th></tr></thead>
            <tbody>${profile.qualities
              .map(
                (quality, index) => `<tr>
                  <td class="table__num table__mono">${String(index + 1)}</td>
                  <td>${escapeHtml(quality.resolution)}</td>
                  <td>${escapeHtml(quality.source)}</td>
                </tr>`,
              )
              .join("")}</tbody>
          </table>
        </div>
        <p class="form__hint">Cutoff: rank ${String(profile.cutoff + 1)}. Releases below the cutoff are upgraded when a better match appears.</p>`;

  return `<article class="card">
    ${sectionHead(`Manual search — ${itemTitle}`, "Operations / Search")}
    ${error === null ? "" : `<p class="form__error" role="alert">${escapeHtml(error)}</p>`}
    <form method="get" action="/movies/${String(itemId)}/search" class="form form--wide mt-4" role="search">
      <div class="form__field">
        <label class="form__label" for="query">Search query</label>
        <input
          id="query"
          name="query"
          class="form__control"
          required
          type="search"
          value="${escapeAttribute(query ?? "")}"
          placeholder="e.g. The Matrix 1080p"
        />
        <p class="form__hint">Passed to every enabled indexer. Accepted releases sort first.</p>
      </div>
      <div class="form__actions">
        <button type="submit" class="button button--primary">Search indexers</button>
      </div>
    </form>
    <h3 class="form__legend mt-4">Quality profile${profile === null ? "" : `: ${escapeHtml(profile.name)}`}</h3>
    ${qualityLadder}
    <h3 class="form__legend mt-4">Releases</h3>
    ${
      results.length === 0
        ? emptyState({
            title: query === null || query.trim() === "" ? "No search yet" : "No releases found",
            description:
              query === null || query.trim() === ""
                ? "Enter a query above to ask your indexers for candidates."
                : `Nothing matched "${query.trim()}". Try a shorter query or check indexer health.`,
          })
        : `<div class="table-wrap">
            <table class="table">
              <thead>
                <tr>
                  <th>Release</th>
                  <th>Quality</th>
                  <th>Codec</th>
                  <th>Language</th>
                  <th>Group</th>
                  <th class="table__num">Seeders</th>
                  <th class="table__num">Size</th>
                  <th>Decision</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>${rows}</tbody>
            </table>
          </div>`
    }
    <p class="form__hint mt-4"><a href="/movies/${String(itemId)}">Back to movie</a> · <a href="/movies">Back to movies</a></p>
  </article>`;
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
  const { title, filter, query, items, total, limit, offset, error } = options;

  const rows = items
    .map(
      (item) => `<tr>
        <td class="table__mono">${frameCode(item.id)}</td>
        <td>
          <a href="/movies/${String(item.id)}">${escapeHtml(item.title)}</a>
          <span class="table__sub">${item.year === null ? "Year unknown" : String(item.year)}${item.monitor ? "" : " · unmonitored"}</span>
        </td>
        <td>${badge(item.status)}</td>
        <td>${escapeHtml(item.quality ?? "—")}</td>
        <td class="table__num">
          <a href="/movies/${String(item.id)}" class="button button--small">Open</a>
        </td>
      </tr>`,
    )
    .join("");

  return `<article class="card">
    ${sectionHead(title, `${String(total)} movies`)}
    ${error === null ? "" : `<p class="form__error" role="alert">${escapeHtml(error)}</p>`}
    <div class="toolbar">
      ${filterChips(filter, query)}
      <form method="get" action="/movies" class="form" role="search">
        <div class="form__field">
          <label class="visually-hidden" for="movie-query">Search movies</label>
          <input
            id="movie-query"
            name="query"
            class="form__control"
            type="search"
            value="${escapeAttribute(query ?? "")}"
            placeholder="Search movies"
            autocomplete="off"
          />
          <input name="filter" value="${escapeAttribute(filter)}" type="hidden" />
        </div>
        <button type="submit" class="button button--small">Search</button>
      </form>
      <div class="toolbar__actions">
        <a class="button button--primary" href="/movies/add">Add a movie</a>
      </div>
    </div>
    ${
      rows === ""
        ? emptyState({
            title: query !== null && query.trim() !== "" ? "No movies match" : "No movies yet",
            description:
              query !== null && query.trim() !== ""
                ? `Nothing in movies matches "${query.trim()}".`
                : "Add a film and Cevarr will search for a release at your quality profile.",
            action: { href: "/movies/add", label: "Add a movie" },
          })
        : `<div class="table-wrap">
            <table class="table">
              <thead>
                <tr>
                  <th>Frame</th>
                  <th>Movie</th>
                  <th>Status</th>
                  <th>Quality</th>
                  <th class="table__num">Detail</th>
                </tr>
              </thead>
              <tbody>${rows}</tbody>
            </table>
          </div>`
    }
    ${pagination({ filter, query, offset, limit, total })}
  </article>`;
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
}): string {
  const { detail, error } = options;
  const { item, movie, qualityProfile, mediaFiles, history } = detail;

  const fileRows = mediaFiles
    .map(
      (file) => `<tr>
        <td class="table__mono">${escapeHtml(file.relativePath)}</td>
        <td>${escapeHtml(file.quality ?? "unknown")}</td>
        <td class="table__num table__mono">${formatBytes(file.size)}</td>
        <td>${escapeHtml(formatDateTime(file.importedAt))}</td>
      </tr>`,
    )
    .join("");

  const historyRows = history
    .map(
      (event) => `<tr>
        <td>${escapeHtml(formatDateTime(event.createdAt))}</td>
        <td>${badge(event.eventType, event.eventType)}</td>
        <td class="table__mono">${escapeHtml(JSON.stringify(event.data))}</td>
      </tr>`,
    )
    .join("");

  return `<article class="detail">
    <div class="detail__body">
      <p class="page-head__code">MOVIES / FRAME ${frameCode(item.id)}</p>
      <h2 class="detail__title">${escapeHtml(item.title)}${item.year === null ? "" : ` (${String(item.year)})`}</h2>
      ${error === null ? "" : `<p class="form__error" role="alert">${escapeHtml(error)}</p>`}
      <p class="detail__overview">${escapeHtml(item.overview === "" ? "No overview recorded." : item.overview)}</p>
      <div class="detail__actions">
        <form method="post" action="/movies/${String(item.id)}/refresh">
          <button type="submit" class="button">Refresh metadata</button>
        </form>
        <a href="/movies/${String(item.id)}/search" class="button button--primary">Search</a>
        <a href="/movies/${String(item.id)}/edit" class="button">Edit</a>
        <a href="/movies/${String(item.id)}/import" class="button">Import</a>
        <a href="/movies/${String(item.id)}/delete" class="button button--danger">Delete</a>
      </div>
    </div>
    <div class="card card--quiet">
      <div class="facts">
        <span class="facts__label">Status</span>
        <span class="facts__value">${badge(item.status)}</span>
        <span class="facts__label">Monitoring</span>
        <span class="facts__value">${item.monitor ? "Monitored" : "Unmonitored"}</span>
        <span class="facts__label">Studio</span>
        <span class="facts__value">${escapeHtml(movie?.studio ?? "—")}</span>
        <span class="facts__label">Release date</span>
        <span class="facts__value">${escapeHtml(movie?.releaseDate ?? "—")}</span>
        <span class="facts__label">Runtime</span>
        <span class="facts__value">${movie === null || movie.runtime === null ? "—" : `${String(movie.runtime)} min`}</span>
        <span class="facts__label">Certification</span>
        <span class="facts__value">${escapeHtml(movie?.certification ?? "—")}</span>
        <span class="facts__label">Quality profile</span>
        <span class="facts__value">${escapeHtml(qualityProfile?.name ?? "None")}</span>
        <span class="facts__label">Root folder</span>
        <span class="facts__value mono">${escapeHtml(item.folderPath === "" ? "—" : item.folderPath)}</span>
        <span class="facts__label">Provider</span>
        <span class="facts__value mono">${escapeHtml(item.provider)} / ${escapeHtml(item.providerId)}</span>
      </div>
    </div>
  </article>
  <article class="card">
    ${sectionHead("Media files", `${String(mediaFiles.length)} imported`)}
    ${
      fileRows === ""
        ? emptyState({
            title: "No media files",
            description: "Search for a release, or run a library scan to match existing files.",
          })
        : `<div class="table-wrap">
            <table class="table">
              <thead><tr><th>Path</th><th>Quality</th><th class="table__num">Size</th><th>Imported</th></tr></thead>
              <tbody>${fileRows}</tbody>
            </table>
          </div>`
    }
  </article>
  <article class="card">
    ${sectionHead("History", `${String(history.length)} events`)}
    ${
      historyRows === ""
        ? `<p class="text-muted">No history for this movie yet.</p>`
        : `<div class="table-wrap">
            <table class="table">
              <thead><tr><th>When</th><th>Event</th><th>Data</th></tr></thead>
              <tbody>${historyRows}</tbody>
            </table>
          </div>`
    }
  </article>`;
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

  const folderOptions = rootFolders
    .map(
      (folder) =>
        `<option value="${String(folder.id)}"${folder.id === rootFolderId ? " selected" : ""}>${escapeHtml(folder.path)}</option>`,
    )
    .join("");

  const profileOptions = qualityProfiles
    .map(
      (profile) =>
        `<option value="${String(profile.id)}"${profile.id === selectedProfileId ? " selected" : ""}>${escapeHtml(profile.name)}</option>`,
    )
    .join("");

  return `<article class="card">
    ${sectionHead(`Edit movie — ${itemTitle}`, "Library / Movies")}
    ${error === null ? "" : `<p class="form__error" role="alert">${escapeHtml(error)}</p>`}
    <form method="post" action="/movies/${String(itemId)}/edit" class="form form--wide mt-4">
      <div class="form__field">
        <label class="form__label" for="monitor">Monitoring</label>
        <select id="monitor" name="monitor" class="form__control">
          <option value="true"${monitor ? " selected" : ""}>Monitor for downloads</option>
          <option value="false"${monitor ? "" : " selected"}>Do not monitor</option>
        </select>
      </div>
      <div class="form__field">
        <label class="form__label" for="rootFolderId">Root folder</label>
        <select id="rootFolderId" name="rootFolderId" class="form__control">
          <option value="">None</option>
          ${folderOptions}
        </select>
      </div>
      <div class="form__field">
        <label class="form__label" for="qualityProfileId">Quality profile</label>
        <select id="qualityProfileId" name="qualityProfileId" class="form__control">
          <option value="">None</option>
          ${profileOptions}
        </select>
      </div>
      <div class="form__actions">
        <button type="submit" class="button button--primary">Save changes</button>
        <a href="/movies/${String(itemId)}" class="button button--ghost">Cancel</a>
      </div>
    </form>
  </article>`;
}

export function movieDeletePage(options: {
  readonly itemId: number;
  readonly itemTitle: string;
  readonly error: string | null;
}): string {
  const { itemId, itemTitle, error } = options;
  return `<article class="card">
    ${sectionHead(`Delete movie — ${itemTitle}`, "Library / Movies")}
    ${error === null ? "" : `<p class="form__error" role="alert">${escapeHtml(error)}</p>`}
    <p class="text-muted">
      Deleting removes the database rows for this movie. Files on disk are kept unless you
      tick the box below.
    </p>
    <form method="post" action="/movies/${String(itemId)}/delete" class="form mt-4">
      <label class="checkbox">
        <input name="deleteFiles" type="checkbox" />
        <span>Delete files on disk</span>
      </label>
      <div class="form__actions">
        <button type="submit" class="button button--danger">Delete movie</button>
        <a href="/movies/${String(itemId)}" class="button button--ghost">Cancel</a>
      </div>
    </form>
  </article>`;
}
