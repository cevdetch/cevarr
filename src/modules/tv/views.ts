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

export function seriesNotFoundCard(itemId: number): string {
  return `<article class="card">
    <p class="error-code">404</p>
    <h2 class="card__title">Series not found</h2>
    <p class="text-muted">Frame ${frameCode(itemId)} is not in the library.</p>
    <a href="/tv" class="button button--primary">Back to TV</a>
  </article>`;
}

export function filterUrl(filter: string, query: string | null, offset: number): string {
  const params = new URLSearchParams({ filter, offset: String(offset) });
  if (query !== null && query !== "") {
    params.set("query", query);
  }
  return `/tv?${params.toString()}`;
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

export function seriesAddPage(tmdbApiKeyMasked: string): string {
  return `<article class="card">
    ${sectionHead("Add series", "Acquire / TV")}
    <p class="text-muted">
      Search TMDB for a series. You choose the root folder, quality profile and seasons on
      the next step before anything is written to disk.
    </p>
    <form method="get" action="/tv/add" class="form form--wide mt-4" role="search">
      <div class="form__field">
        <label class="form__label" for="query">Series name</label>
        <input
          id="query"
          name="query"
          class="form__control"
          type="search"
          required
          autofocus
          autocomplete="off"
          placeholder="e.g. Breaking Bad"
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
    ${sectionHead("Add series", "Acquire / TV")}
    <p class="form__error" role="alert">${escapeHtml(message)}</p>
    <div class="form__actions">
      <a href="/tv/add" class="button button--primary">Try another search</a>
      <a href="/tv" class="button button--ghost">Back to TV</a>
    </div>
  </article>`;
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

  const seasonRows = seasons
    .map(
      (season) => `<tr>
        <td class="table__num table__mono">${String(season.seasonNumber).padStart(2, "0")}</td>
        <td>
          <strong>${escapeHtml(season.title)}</strong>
          ${
            season.overview === ""
              ? ""
              : `<span class="table__sub">${escapeHtml(season.overview)}</span>`
          }
        </td>
        <td class="table__num">${String(season.seasonNumber)}</td>
        <td>
          <label class="checkbox">
            <input
              name="season-${String(season.seasonNumber)}-monitored"
              type="checkbox"
              ${season.monitored ? "checked" : ""}
            />
            <span>Monitor</span>
          </label>
        </td>
      </tr>`,
    )
    .join("");

  return `<article class="card">
    ${sectionHead(`Configure ${title}`, "Acquire / TV")}
    ${error === null ? "" : `<p class="form__error" role="alert">${escapeHtml(error)}</p>`}
    <div class="facts">
      <span class="facts__label">Provider</span>
      <span class="facts__value mono">TMDB ${escapeHtml(providerId)}</span>
      <span class="facts__label">First air date</span>
      <span class="facts__value">${escapeHtml(firstAirDate ?? "—")}</span>
      <span class="facts__label">Seasons</span>
      <span class="facts__value">${String(seasons.length)}</span>
    </div>
    <form method="post" action="/tv/add/${escapeAttribute(providerId)}/configure" class="form form--wide mt-4">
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
      <h3 class="form__legend mt-4">Seasons</h3>
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr><th>#</th><th>Season</th><th class="table__num">Number</th><th>Monitoring</th></tr>
          </thead>
          <tbody>
            ${
              seasonRows === ""
                ? `<tr><td colspan="4" class="text-muted">TMDB returned no seasons for this series.</td></tr>`
                : seasonRows
            }
          </tbody>
        </table>
      </div>
      <div class="form__actions">
        <button type="submit" class="button button--primary">Add series</button>
        <a href="/tv/add" class="button button--ghost">Cancel</a>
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
          placeholder="e.g. /downloads/Show Name/Show.Name.S01E01.mkv"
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
    <p class="form__hint mt-4"><a href="/tv/${String(itemId)}">Back to series</a> · <a href="/tv">Back to TV</a></p>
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
              ? `<form method="post" action="/tv/grab">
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
    <form method="get" action="/tv/${String(itemId)}/search" class="form form--wide mt-4" role="search">
      <div class="form__field">
        <label class="form__label" for="query">Search query</label>
        <input
          id="query"
          name="query"
          class="form__control"
          required
          type="search"
          value="${escapeAttribute(query ?? "")}"
          placeholder="e.g. Breaking Bad S01E01"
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
    <p class="form__hint mt-4"><a href="/tv/${String(itemId)}">Back to series</a> · <a href="/tv">Back to TV</a></p>
  </article>`;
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
  const { title, filter, query, items, total, limit, offset, error } = options;

  const rows = items
    .map(
      (item) => `<tr>
        <td class="table__mono">${frameCode(item.id)}</td>
        <td>
          <a href="/tv/${String(item.id)}">${escapeHtml(item.title)}</a>
          <span class="table__sub">${item.year === null ? "Year unknown" : String(item.year)}${item.monitor ? "" : " · unmonitored"}</span>
        </td>
        <td>${badge(item.status)}</td>
        <td>${escapeHtml(item.quality ?? "—")}</td>
        <td class="table__num">
          <a href="/tv/${String(item.id)}" class="button button--small">Open</a>
        </td>
      </tr>`,
    )
    .join("");

  return `<article class="card">
    ${sectionHead(title, `${String(total)} series`)}
    ${error === null ? "" : `<p class="form__error" role="alert">${escapeHtml(error)}</p>`}
    <div class="toolbar">
      ${filterChips(filter, query)}
      <form method="get" action="/tv" class="form" role="search">
        <div class="form__field">
          <label class="visually-hidden" for="series-query">Search series</label>
          <input
            id="series-query"
            name="query"
            class="form__control"
            type="search"
            value="${escapeAttribute(query ?? "")}"
            placeholder="Search series"
            autocomplete="off"
          />
          <input name="filter" value="${escapeAttribute(filter)}" type="hidden" />
        </div>
        <button type="submit" class="button button--small">Search</button>
      </form>
      <div class="toolbar__actions">
        <a class="button button--primary" href="/tv/add">Add a series</a>
      </div>
    </div>
    ${
      rows === ""
        ? emptyState({
            title: query !== null && query.trim() !== "" ? "No series match" : "No series yet",
            description:
              query !== null && query.trim() !== ""
                ? `Nothing in TV matches "${query.trim()}".`
                : "Add a series and Cevarr will track new episodes against your indexers.",
            action: { href: "/tv/add", label: "Add a series" },
          })
        : `<div class="table-wrap">
            <table class="table">
              <thead>
                <tr>
                  <th>Frame</th>
                  <th>Series</th>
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
}): string {
  const { detail, error } = options;
  const { item, series, seasons, qualityProfile, mediaFiles, history } = detail;

  const seasonRows = seasons
    .map(
      (season) => `<tr>
        <td class="table__mono">S${String(season.seasonNumber).padStart(2, "0")}</td>
        <td>
          ${escapeHtml(season.title)}
          <span class="table__sub">${String(season.monitoredEpisodeCount)} of ${String(season.episodeCount)} episodes monitored</span>
        </td>
        <td>${season.monitored ? badge("available", "Monitored") : badge("skipped", "Unmonitored")}</td>
        <td>
          <form method="post" action="/tv/${String(item.id)}/seasons/${String(season.id)}/${season.monitored ? "unmonitor" : "monitor"}">
            <button type="submit" class="button button--small">
              ${season.monitored ? "Unmonitor" : "Monitor"}
            </button>
          </form>
        </td>
      </tr>`,
    )
    .join("");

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

  const firstAirDate = series?.firstAirDate ?? null;

  return `<article class="detail">
    <div class="detail__body">
      <p class="page-head__code">TV / FRAME ${frameCode(item.id)}</p>
      <h2 class="detail__title">${escapeHtml(item.title)}${item.year === null ? "" : ` (${String(item.year)})`}</h2>
      ${error === null ? "" : `<p class="form__error" role="alert">${escapeHtml(error)}</p>`}
      <p class="detail__overview">${escapeHtml(item.overview === "" ? "No overview recorded." : item.overview)}</p>
      <div class="detail__actions">
        <form method="post" action="/tv/${String(item.id)}/refresh">
          <button type="submit" class="button">Refresh metadata</button>
        </form>
        <a href="/tv/${String(item.id)}/search" class="button button--primary">Search</a>
        <a href="/tv/${String(item.id)}/edit" class="button">Edit</a>
        <a href="/tv/${String(item.id)}/import" class="button">Import</a>
        <a href="/tv/${String(item.id)}/delete" class="button button--danger">Delete</a>
      </div>
    </div>
    <div class="card card--quiet">
      <div class="facts">
        <span class="facts__label">Status</span>
        <span class="facts__value">${badge(item.status)}</span>
        <span class="facts__label">Monitoring</span>
        <span class="facts__value">${item.monitor ? "Monitored" : "Unmonitored"}</span>
        <span class="facts__label">Network</span>
        <span class="facts__value">${escapeHtml(series?.network ?? "—")}</span>
        <span class="facts__label">First air date</span>
        <span class="facts__value">${escapeHtml(firstAirDate ?? "—")}</span>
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
    ${sectionHead("Seasons", `${String(seasons.length)} recorded`)}
    ${
      seasonRows === ""
        ? emptyState({
            title: "No seasons",
            description: "Refresh metadata to pull the season list from TMDB.",
          })
        : `<div class="table-wrap">
            <table class="table">
              <thead><tr><th>Season</th><th>Title</th><th>Monitoring</th><th></th></tr></thead>
              <tbody>${seasonRows}</tbody>
            </table>
          </div>`
    }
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
        ? `<p class="text-muted">No history for this series yet.</p>`
        : `<div class="table-wrap">
            <table class="table">
              <thead><tr><th>When</th><th>Event</th><th>Data</th></tr></thead>
              <tbody>${historyRows}</tbody>
            </table>
          </div>`
    }
  </article>`;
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
    ${sectionHead(`Edit series — ${itemTitle}`, "Library / TV")}
    ${error === null ? "" : `<p class="form__error" role="alert">${escapeHtml(error)}</p>`}
    <form method="post" action="/tv/${String(itemId)}/edit" class="form form--wide mt-4">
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
        <a href="/tv/${String(itemId)}" class="button button--ghost">Cancel</a>
      </div>
    </form>
  </article>`;
}

export function seriesDeletePage(options: {
  readonly itemId: number;
  readonly itemTitle: string;
  readonly error: string | null;
}): string {
  const { itemId, itemTitle, error } = options;
  return `<article class="card">
    ${sectionHead(`Delete series — ${itemTitle}`, "Library / TV")}
    ${error === null ? "" : `<p class="form__error" role="alert">${escapeHtml(error)}</p>`}
    <p class="text-muted">
      Deleting removes the database rows for this series, its seasons, and its episodes.
      Files on disk are kept unless you tick the box below.
    </p>
    <form method="post" action="/tv/${String(itemId)}/delete" class="form mt-4">
      <label class="checkbox">
        <input name="deleteFiles" type="checkbox" />
        <span>Delete files on disk</span>
      </label>
      <div class="form__actions">
        <button type="submit" class="button button--danger">Delete series</button>
        <a href="/tv/${String(itemId)}" class="button button--ghost">Cancel</a>
      </div>
    </form>
  </article>`;
}
