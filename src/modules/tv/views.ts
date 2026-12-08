import { escapeHtml } from "../../ui/layout";

export const FILTER_LABELS: Record<string, string> = {
  all: "All",
  monitored: "Monitored",
  missing: "Missing",
  downloading: "Downloading",
};

export function badgeClass(status: string): string {
  if (status === "available") {
    return "success";
  }
  if (status === "downloading") {
    return "info";
  }
  return "warning";
}

export function seriesNotFoundCard(itemId: number): string {
  return (
    `<article class="card"><h2 class="card__title">Series not found</h2>` +
    `<p class="form__error">Item ${String(itemId)} does not exist.</p>` +
    `<a href="/tv" class="button">Back</a></article>`
  );
}

export function filterUrl(filter: string, query: string | null, offset: number): string {
  const queryPart = query === null || query === "" ? "" : `&query=${escapeHtml(query)}`;
  return `/tv?filter=${escapeHtml(filter)}${queryPart}&offset=${String(offset)}`;
}

export function seriesAddPage(tmdbApiKeyMasked: string): string {
  return `
  <article class="card">
    <h2 class="card__title">Add series</h2>
    <form method="get" action="/tv/add" class="form" role="search">
      <div class="form__field">
        <label class="form__label" for="query">Search TMDB</label>
        <input id="query" name="query" class="form__control" required placeholder="e.g. Breaking Bad" />
      </div>
      <button type="submit" class="button button--primary">Search</button>
    </form>
    <div class="text-muted">TMDB key: ${tmdbApiKeyMasked ?? "••••••••"}</div>
  </article>
`;
}

export function addErrorPage(message: string): string {
  return `<article class="card"><h2 class="card__title">Add series</h2><p class="form__error">${escapeHtml(
    message,
  )}</p><a href="/tv/add" class="button">Try again</a></article>`;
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
      (folder) => `
      <option value="${String(folder.id)}"${folder.id === selectedRootFolderId ? " selected" : ""}>${escapeHtml(
        folder.path,
      )}</option>
    `,
    )
    .join("");

  const profileOptions = qualityProfiles
    .map(
      (profile) => `
      <option value="${String(profile.id)}"${profile.id === selectedProfileId ? " selected" : ""}>${escapeHtml(
        profile.name,
      )}</option>
    `,
    )
    .join("");

  const seasonRows = seasons
    .map(
      (season) => `
      <tr>
        <td>${escapeHtml(String(season.seasonNumber))}</td>
        <td>${escapeHtml(season.title)}</td>
        <td>
          <input name="season-${String(season.seasonNumber)}-monitored" type="checkbox" ${
            season.monitored ? "checked" : ""
          } />
        </td>
      </tr>
    `,
    )
    .join("");

  return (
    `<article class="card">` +
    `<h2 class="card__title">Configure series — ${escapeHtml(title)}</h2>${
      error === null ? "" : `<p class="form__error">${escapeHtml(error)}</p>`
    }` +
    `<p class="text-muted">First air date: ${escapeHtml(firstAirDate ?? "—")}</p>` +
    `<form method="post" action="/tv/add/${escapeHtml(providerId)}/configure" class="form mt-4">` +
    `<input name="providerId" value="${escapeHtml(providerId)}" type="hidden" />` +
    `<div class="form__field">` +
    `<label class="form__label" for="title">Title</label>` +
    `<input id="title" name="title" value="${escapeHtml(title)}" type="text" class="form__control" />` +
    `</div>` +
    `<div class="form__field">` +
    `<label class="form__label" for="monitor">Monitor series</label>` +
    `<select id="monitor" name="monitor" class="form__control">` +
    `<option value="true"${monitor ? " selected" : ""}>Yes</option>` +
    `<option value="false"${monitor ? "" : " selected"}>No</option>` +
    `</select>` +
    `</div>` +
    `<div class="form__field">` +
    `<label class="form__label" for="rootFolderId">Root folder</label>` +
    `<select id="rootFolderId" name="rootFolderId" class="form__control">` +
    `<option value="">None</option>${folderOptions}</select>` +
    `</div>` +
    `<div class="form__field">` +
    `<label class="form__label" for="qualityProfileId">Quality profile</label>` +
    `<select id="qualityProfileId" name="qualityProfileId" class="form__control">` +
    `<option value="">None</option>${profileOptions}</select>` +
    `</div>` +
    `<h3 class="card__title mt-4">Seasons</h3>` +
    `<table class="table mt-4">` +
    `<thead><tr><th>Season</th><th>Title</th><th>Monitor</th></tr></thead>` +
    `<tbody>${seasonRows.length === 0 ? `<tr><td colspan="3" class="text-muted">No seasons.</td></tr>` : seasonRows}</tbody>` +
    `</table>` +
    `<button type="submit" class="button button--primary">Add series</button> ` +
    `<a href="/tv/add" class="button">Cancel</a>` +
    `</form>` +
    `</article>`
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
  }[];
  readonly error: string | null;
}

export function importFormPage(options: ImportFormPageOptions): string {
  const { itemId, itemTitle, module, downloads, error } = options;
  const rows = downloads
    .map(
      (download) => `
      <tr>
        <td>${escapeHtml(download.releaseTitle)}</td>
        <td>${escapeHtml(download.status)}</td>
        <td>
          <form method="post" action="/${module}/${itemId}/import" style="display:inline">
            <input name="downloadId" value="${String(download.id)}" type="hidden" />
            <input name="sourcePath" value="" type="hidden" />
            <button type="submit" class="button">Import</button>
          </form>
        </td>
      </tr>
    `,
    )
    .join("");

  return (
    `<article class="card">` +
    `<h2 class="card__title">Manual import — ${escapeHtml(itemTitle)}</h2>${
      error === null ? "" : `<p class="form__error">${escapeHtml(error)}</p>`
    }` +
    `<p class="text-muted">Enter the completed download's source path and import it into the library.</p>` +
    `<form method="post" action="/${module}/${itemId}/import" class="form mt-4">` +
    `<div class="form__field">` +
    `<label class="form__label" for="sourcePath">Source path</label>` +
    `<input id="sourcePath" name="sourcePath" class="form__control" required placeholder="e.g. /downloads/Show Name/Show.Name.S01E01.mkv" />` +
    `</div>` +
    `<input name="downloadId" value="" type="hidden" />` +
    `<button type="submit" class="button button--primary">Import</button>` +
    `</form>${
      downloads.length > 0
        ? `<h3 class="card__title mt-4">Completed downloads</h3><table class="table mt-4">` +
          `<thead><tr><th>Release</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table>`
        : `<p class="text-muted mt-4">No completed downloads for this item.</p>`
    }<p class="text-muted mt-4"><a href="/tv">Back to library</a></p>` +
    `</article>`
  );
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
  const rowParts: string[] = [];
  for (const release of results) {
    rowParts.push(
      `<tr>` +
        `<td>${escapeHtml(release.title)}</td>` +
        `<td>${escapeHtml(release.indexer)}</td>` +
        `<td>${escapeHtml(release.resolution ?? "—")}</td>` +
        `<td>${escapeHtml(release.source ?? "—")}</td>` +
        `<td>${escapeHtml(release.codec ?? "—")}</td>` +
        `<td>${escapeHtml(release.hdr ?? "—")}</td>` +
        `<td>${escapeHtml(release.language ?? "—")}</td>` +
        `<td>${escapeHtml(release.releaseGroup ?? "—")}</td>` +
        `<td>${
          release.accepted
            ? '<span class="text-success">Accepted</span>'
            : '<span class="text-error">Rejected</span>'
        }</td>` +
        `<td>${escapeHtml(release.reason ?? "")}</td>` +
        `<td>` +
        `<form method="post" action="/tv/grab" style="display:inline">` +
        `<input name="itemId" value="${escapeHtml(String(itemId))}" type="hidden" />` +
        `<input name="title" value="${escapeHtml(release.title)}" type="hidden" />` +
        `<input name="link" value="${escapeHtml(release.link ?? "")}" type="hidden" />` +
        `<button type="submit" class="button">Grab</button>` +
        `</form>` +
        `</td>` +
        `</tr>`,
    );
  }
  const rows = rowParts.join("");

  const qualityLadder =
    profile === null
      ? '<p class="text-muted">No quality profile assigned to this item.</p>'
      : `<h3 class="card__title">Quality profile: ${escapeHtml(
          profile.name,
        )}</h3><p class="text-muted">Cutoff: rank ${String(profile.cutoff + 1)}</p><table class="table"><thead><tr><th>#</th><th>Resolution</th><th>Source</th></tr></thead><tbody>${profile.qualities
          .map(
            (quality, index) =>
              `<tr>` +
              `<td>${String(index + 1)}</td>` +
              `<td>${escapeHtml(quality.resolution)}</td>` +
              `<td>${escapeHtml(quality.source)}</td>` +
              `</tr>`,
          )
          .join("")}</tbody></table>`;

  const noResults =
    results.length === 0 && query !== null && query.trim() !== ""
      ? `<p class="text-muted">No releases found for "${escapeHtml(query)}".</p>`
      : "";

  return (
    `<article class="card">` +
    `<h2 class="card__title">Manual search — ${escapeHtml(itemTitle)}</h2>${
      error === null ? "" : `<p class="form__error">${escapeHtml(error)}</p>`
    }<form method="get" action="/tv/${escapeHtml(String(itemId))}/search" class="form mt-4">` +
    `<div class="form__field">` +
    `<label class="form__label" for="query">Search query</label>` +
    `<input id="query" name="query" class="form__control" required value="${escapeHtml(
      query ?? "",
    )}" placeholder="e.g. Breaking Bad S01E01" />` +
    `</div>` +
    `<button type="submit" class="button button--primary">Search</button>` +
    `</form>${qualityLadder}${noResults}<table class="table mt-4">` +
    `<thead><tr><th>Release</th><th>Indexer</th><th>Resolution</th><th>Source</th><th>Codec</th><th>HDR</th><th>Language</th><th>Group</th><th>Decision</th><th>Reason</th><th></th></tr></thead>` +
    `<tbody>${rows}</tbody>` +
    `</table>` +
    `</article>`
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
  const pages = Math.ceil(total / limit);
  const currentPage = Math.floor(offset / limit) + 1;

  const filterButtons = Object.entries(FILTER_LABELS)
    .map(
      ([value, label]) => `
      <a
        href="${filterUrl(value, query, 0)}"
        class="button${value === filter ? " button--primary" : ""}"
      >
        ${escapeHtml(label)}
      </a>
    `,
    )
    .join("");

  const queryField =
    query === null || query === ""
      ? ""
      : `<div class="form__field">
          <label class="form__label" for="query">Search</label>
          <input id="query" name="query" class="form__control" value="${escapeHtml(query)}" />
          <input name="filter" value="${escapeHtml(filter)}" type="hidden" />
        </div>`;

  const pagination =
    pages > 1
      ? `
      <div class="text-muted mt-4">
        Showing ${String(offset + 1)}–${String(Math.min(offset + limit, total))} of ${String(total)}
        ${currentPage > 1 ? `<a href="${filterUrl(filter, query, Math.max(0, offset - limit))}" class="button">Previous</a>` : ""}
        ${currentPage < pages ? `<a href="${filterUrl(filter, query, offset + limit)}" class="button">Next</a>` : ""}
      </div>`
      : "";

  const rows = items
    .map(
      (item) => `
      <tr>
        <td>
          <a href="/tv/${String(item.id)}">${escapeHtml(item.title)}${item.year === null ? "" : ` (${String(item.year)})`}</a>
        </td>
        <td>
          <span class="badge badge--${badgeClass(item.status)}">${escapeHtml(item.status)}</span>
        </td>
        <td>${item.monitor ? "Yes" : "No"}</td>
        <td>${escapeHtml(item.quality ?? "—")}</td>
        <td>
          <a href="/tv/${String(item.id)}" class="button">Detail</a>
        </td>
      </tr>
    `,
    )
    .join("");

  return (
    `<article class="card">` +
    `<h2 class="card__title">${escapeHtml(title)}</h2>${
      error === null ? "" : `<p class="form__error">${escapeHtml(error)}</p>`
    }` +
    `<form method="get" action="/tv" class="form mt-4" role="search">${
      queryField
    }<button type="submit" class="button button--primary">Search</button>` +
    `</form>` +
    `<div class="mt-4">${filterButtons}</div>` +
    `<table class="table mt-4">` +
    `<thead><tr><th>Title</th><th>Status</th><th>Monitored</th><th>Quality</th><th></th></tr></thead>` +
    `<tbody>${rows}</tbody>` +
    `</table>${pagination}` +
    `<p class="text-muted mt-3"><a href="/tv/add">Add a series</a></p>` +
    `</article>`
  );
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

  const network = series === null ? "—" : escapeHtml(series.network);
  const firstAirDate = series === null || series.firstAirDate === null ? "—" : series.firstAirDate;

  const seasonRows = seasons
    .map(
      (season) => `
      <tr>
        <td>Season ${String(season.seasonNumber)}</td>
        <td>${escapeHtml(season.title)}</td>
        <td>${escapeHtml(String(season.episodeCount))}</td>
        <td>${escapeHtml(String(season.monitoredEpisodeCount))}</td>
        <td>${season.monitored ? "Yes" : "No"}</td>
        <td>
          <form method="post" action="/tv/${String(item.id)}/seasons/${String(season.id)}/${season.monitored ? "unmonitor" : "monitor"}" style="display:inline">
            <button type="submit" class="button">${season.monitored ? "Unmonitor" : "Monitor"}</button>
          </form>
        </td>
      </tr>
    `,
    )
    .join("");

  const fileRows = mediaFiles
    .map(
      (file) => `
      <tr>
        <td>${escapeHtml(file.relativePath)}</td>
        <td>${escapeHtml(file.quality ?? "unknown")}</td>
        <td>${escapeHtml(String(file.size))} bytes</td>
        <td>${escapeHtml(file.importedAt)}</td>
      </tr>
    `,
    )
    .join("");

  const historyRows = history
    .map(
      (event) => `
      <tr>
        <td>${escapeHtml(event.createdAt)}</td>
        <td>${escapeHtml(event.eventType)}</td>
        <td>${escapeHtml(JSON.stringify(event.data))}</td>
      </tr>
    `,
    )
    .join("");

  return (
    `<article class="card">` +
    `<h2 class="card__title">${escapeHtml(item.title)}${item.year === null ? "" : ` (${String(item.year)})`}</h2>${
      error === null ? "" : `<p class="form__error">${escapeHtml(error)}</p>`
    }` +
    `<p class="text-muted">${escapeHtml(item.overview)}</p>` +
    `<table class="table mt-4">` +
    `<tbody>` +
    `<tr><th>Status</th><td>${escapeHtml(item.status)}</td></tr>` +
    `<tr><th>Monitored</th><td>${item.monitor ? "Yes" : "No"}</td></tr>` +
    `<tr><th>Network</th><td>${network}</td></tr>` +
    `<tr><th>First air date</th><td>${escapeHtml(firstAirDate)}</td></tr>` +
    `<tr><th>Provider</th><td>${escapeHtml(item.provider)} / ${escapeHtml(item.providerId)}</td></tr>` +
    `<tr><th>Quality profile</th><td>${qualityProfile === null ? "None" : escapeHtml(qualityProfile.name)}</td></tr>` +
    `</tbody>` +
    `</table>` +
    `<h3 class="card__title mt-4">Seasons</h3>` +
    `<table class="table">` +
    `<thead><tr><th>Season</th><th>Title</th><th>Episodes</th><th>Monitored eps</th><th>Season monitored</th><th></th></tr></thead>` +
    `<tbody>${seasonRows.length === 0 ? `<tr><td colspan="6" class="text-muted">No seasons.</td></tr>` : seasonRows}</tbody>` +
    `</table>` +
    `<h3 class="card__title mt-4">Media files</h3>` +
    `<table class="table mt-4">` +
    `<thead><tr><th>Path</th><th>Quality</th><th>Size</th><th>Imported</th></tr></thead>` +
    `<tbody>${fileRows.length === 0 ? `<tr><td colspan="4" class="text-muted">No media files.</td></tr>` : fileRows}</tbody>` +
    `</table>` +
    `<h3 class="card__title mt-4">History</h3>` +
    `<table class="table mt-4">` +
    `<thead><tr><th>Date</th><th>Event</th><th>Data</th></tr></thead>` +
    `<tbody>${historyRows.length === 0 ? `<tr><td colspan="3" class="text-muted">No history.</td></tr>` : historyRows}</tbody>` +
    `</table>` +
    `<div class="mt-4">` +
    `<form method="post" action="/tv/${String(item.id)}/refresh" style="display:inline">` +
    `<button type="submit" class="button">Refresh metadata</button>` +
    `</form> ` +
    `<a href="/tv/${String(item.id)}/edit" class="button">Edit</a> ` +
    `<a href="/tv/${String(item.id)}/search" class="button">Search</a> ` +
    `<a href="/tv/${String(item.id)}/import" class="button">Import</a> ` +
    `<a href="/tv/${String(item.id)}/delete" class="button button--danger">Delete</a>` +
    `</div>` +
    `<p class="text-muted mt-3"><a href="/tv">Back to library</a></p>` +
    `</article>`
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

  const folderOptions = rootFolders
    .map(
      (folder) => `
      <option value="${String(folder.id)}"${folder.id === rootFolderId ? " selected" : ""}>${escapeHtml(
        folder.path,
      )}</option>
    `,
    )
    .join("");

  const profileOptions = qualityProfiles
    .map(
      (profile) => `
      <option value="${String(profile.id)}"${profile.id === selectedProfileId ? " selected" : ""}>${escapeHtml(
        profile.name,
      )}</option>
    `,
    )
    .join("");

  return (
    `<article class="card">` +
    `<h2 class="card__title">Edit series — ${escapeHtml(itemTitle)}</h2>${
      error === null ? "" : `<p class="form__error">${escapeHtml(error)}</p>`
    }` +
    `<form method="post" action="/tv/${String(itemId)}/edit" class="form mt-4">` +
    `<div class="form__field">` +
    `<label class="form__label" for="monitor">Monitor</label>` +
    `<select id="monitor" name="monitor" class="form__control">` +
    `<option value="true"${monitor ? " selected" : ""}>Yes</option>` +
    `<option value="false"${monitor ? "" : " selected"}>No</option>` +
    `</select>` +
    `</div>` +
    `<div class="form__field">` +
    `<label class="form__label" for="rootFolderId">Root folder</label>` +
    `<select id="rootFolderId" name="rootFolderId" class="form__control">` +
    `<option value="">None</option>${folderOptions}</select>` +
    `</div>` +
    `<div class="form__field">` +
    `<label class="form__label" for="qualityProfileId">Quality profile</label>` +
    `<select id="qualityProfileId" name="qualityProfileId" class="form__control">` +
    `<option value="">None</option>${profileOptions}</select>` +
    `</div>` +
    `<button type="submit" class="button button--primary">Save</button> ` +
    `<a href="/tv/${String(itemId)}" class="button">Cancel</a>` +
    `</form>` +
    `</article>`
  );
}

export function seriesDeletePage(options: {
  readonly itemId: number;
  readonly itemTitle: string;
  readonly error: string | null;
}): string {
  const { itemId, itemTitle, error } = options;
  return (
    `<article class="card">` +
    `<h2 class="card__title">Delete series — ${escapeHtml(itemTitle)}</h2>${
      error === null ? "" : `<p class="form__error">${escapeHtml(error)}</p>`
    }` +
    `<p class="text-muted">Deleting removes the database rows for this series, its seasons, and its episodes. Files on disk are kept unless you check "Delete files".</p>` +
    `<form method="post" action="/tv/${String(itemId)}/delete" class="form mt-4">` +
    `<div class="form__field">` +
    `<label class="form__label">` +
    `<input name="deleteFiles" type="checkbox" /> Delete files on disk` +
    `</label>` +
    `</div>` +
    `<button type="submit" class="button button--danger">Delete</button> ` +
    `<a href="/tv/${String(itemId)}" class="button">Cancel</a>` +
    `</form>` +
    `</article>`
  );
}
