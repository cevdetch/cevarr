import type { ModuleContext } from "../../core/modules";
import type { Release } from "../../core/indexers/types";
import { htmlPage, escapeHtml } from "../../ui/layout";
import { Elysia, type AnyElysia } from "elysia";
import { redirectTo } from "../../core/errors";
import { defaultMovieProfile, rankReleases } from "../../core/releases";
import { createMovieService } from "./service";

const PAGE_SIZE = 25;

const FILTER_LABELS: Record<string, string> = {
  all: "All",
  monitored: "Monitored",
  missing: "Missing",
  downloading: "Downloading",
};

function badgeClass(status: string): string {
  if (status === "available") {
    return "success";
  }
  if (status === "downloading") {
    return "info";
  }
  return "warning";
}

function movieNotFoundCard(itemId: number): string {
  return (
    `<article class="card"><h2 class="card__title">Movie not found</h2>` +
    `<p class="form__error">Item ${String(itemId)} does not exist.</p>` +
    `<a href="/movies" class="button">Back</a></article>`
  );
}

function filterUrl(filter: string, query: string | null, offset: number): string {
  const queryPart = query === null || query === "" ? "" : `&query=${escapeHtml(query)}`;
  return `/movies?filter=${escapeHtml(filter)}${queryPart}&offset=${String(offset)}`;
}

function movieAddPage(tmdbApiKeyMasked: string): string {
  return `
  <article class="card">
    <h2 class="card__title">Add movie</h2>
    <form method="get" action="/movies/add" class="form" role="search">
      <div class="form__field">
        <label class="form__label" for="query">Search TMDB</label>
        <input id="query" name="query" class="form__control" required placeholder="e.g. The Matrix" />
      </div>
      <button type="submit" class="button button--primary">Search</button>
    </form>
    <div class="text-muted">TMDB key: ${tmdbApiKeyMasked ?? "••••••••"}</div>
  </article>
`;
}

function addErrorPage(message: string): Response {
  return new Response(
    `<article class="card"><h2 class="card__title">Add movie</h2><p class="form__error">${escapeHtml(message)}</p><a href="/movies/add" class="button">Try again</a></article>`,
    { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

interface MovieConfigurePageOptions {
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

function movieConfigurePage(options: MovieConfigurePageOptions): string {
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
      (folder) => `
      <option value="${String(folder.id)}"${folder.id === selectedRootFolderId ? " selected" : ""}>${escapeHtml(folder.path)}</option>
    `,
    )
    .join("");

  const profileOptions = qualityProfiles
    .map(
      (profile) => `
      <option value="${String(profile.id)}"${profile.id === selectedProfileId ? " selected" : ""}>${escapeHtml(profile.name)}</option>
    `,
    )
    .join("");

  return (
    `<article class="card">` +
    `<h2 class="card__title">Configure movie — ${escapeHtml(title)}</h2>${
      error === null ? "" : `<p class="form__error">${escapeHtml(error)}</p>`
    }` +
    `<form method="post" action="/movies/add/${escapeHtml(providerId)}/configure" class="form mt-4">` +
    `<input name="providerId" value="${escapeHtml(providerId)}" type="hidden" />` +
    `<div class="form__field">` +
    `<label class="form__label" for="title">Title</label>` +
    `<input id="title" name="title" value="${escapeHtml(title)}" type="text" class="form__control" />` +
    `</div>` +
    `<div class="form__field">` +
    `<label class="form__label" for="year">Year</label>` +
    `<input id="year" name="year" value="${String(year ?? "")}" type="text" class="form__control" />` +
    `</div>` +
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
    `<button type="submit" class="button button--primary">Add movie</button> ` +
    `<a href="/movies/add" class="button">Cancel</a>` +
    `</form>` +
    `</article>`
  );
}

interface ImportFormPageOptions {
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

function importFormPage(options: ImportFormPageOptions): string {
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
    `<input id="sourcePath" name="sourcePath" class="form__control" required placeholder="e.g. /downloads/The Matrix (1999)/The.Matrix.1999.1080p.mkv" />` +
    `</div>` +
    `<input name="downloadId" value="" type="hidden" />` +
    `<button type="submit" class="button button--primary">Import</button>` +
    `</form>${
      downloads.length > 0
        ? `<h3 class="card__title mt-4">Completed downloads</h3><table class="table mt-4">` +
          `<thead><tr><th>Release</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table>`
        : `<p class="text-muted mt-4">No completed downloads for this item.</p>`
    }<p class="text-muted mt-4"><a href="/movies">Back to library</a></p>` +
    `</article>`
  );
}

interface ManualSearchPageOptions {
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

function manualSearchPage(options: ManualSearchPageOptions): string {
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
        `<form method="post" action="/movies/grab" style="display:inline">` +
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
    }<form method="get" action="/movies/${escapeHtml(String(itemId))}/search" class="form mt-4">` +
    `<div class="form__field">` +
    `<label class="form__label" for="query">Search query</label>` +
    `<input id="query" name="query" class="form__control" required value="${escapeHtml(
      query ?? "",
    )}" placeholder="e.g. The Matrix 1080p" />` +
    `</div>` +
    `<button type="submit" class="button button--primary">Search</button>` +
    `</form>${qualityLadder}${noResults}<table class="table mt-4">` +
    `<thead><tr><th>Release</th><th>Indexer</th><th>Resolution</th><th>Source</th><th>Codec</th><th>HDR</th><th>Language</th><th>Group</th><th>Decision</th><th>Reason</th><th></th></tr></thead>` +
    `<tbody>${rows}</tbody>` +
    `</table>` +
    `</article>`
  );
}

function movieListPage(options: {
  readonly title: string;
  readonly filter: string;
  readonly query: string | null;
  readonly items: readonly {
    readonly id: number;
    readonly title: string;
    readonly year: number | null;
    readonly status: string;
    readonly monitor: boolean;
    readonly quality: string | null;
    readonly mediaFileId: number | null;
  }[];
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
          <a href="/movies/${String(item.id)}">${escapeHtml(item.title)}${item.year === null ? "" : ` (${String(item.year)})`}</a>
        </td>
        <td>
          <span class="badge badge--${badgeClass(item.status)}">${escapeHtml(item.status)}</span>
        </td>
        <td>${item.monitor ? "Yes" : "No"}</td>
        <td>${escapeHtml(item.quality ?? "—")}</td>
        <td>
          <a href="/movies/${String(item.id)}" class="button">Detail</a>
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
    `<form method="get" action="/movies" class="form mt-4" role="search">${
      queryField
    }<button type="submit" class="button button--primary">Search</button>` +
    `</form>` +
    `<div class="mt-4">${filterButtons}</div>` +
    `<table class="table mt-4">` +
    `<thead><tr><th>Title</th><th>Status</th><th>Monitored</th><th>Quality</th><th></th></tr></thead>` +
    `<tbody>${rows}</tbody>` +
    `</table>${pagination}` +
    `<p class="text-muted mt-3"><a href="/movies/add">Add a movie</a></p>` +
    `</article>`
  );
}

function movieDetailPage(options: {
  readonly detail: {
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
  };
  readonly error: string | null;
}): string {
  const { detail, error } = options;
  const { item, movie, qualityProfile, mediaFiles, history } = detail;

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
    `<tr><th>Provider</th><td>${escapeHtml(item.provider)} / ${escapeHtml(item.providerId)}</td></tr>` +
    `<tr><th>Quality profile</th><td>${qualityProfile === null ? "None" : escapeHtml(qualityProfile.name)}</td></tr>` +
    `<tr><th>Runtime</th><td>${movie === null || movie.runtime === null ? "—" : String(movie.runtime)} min</td></tr>` +
    `<tr><th>Release date</th><td>${movie === null || movie.releaseDate === null ? "—" : movie.releaseDate}</td></tr>` +
    `<tr><th>Studio</th><td>${movie === null ? "—" : escapeHtml(movie.studio)}</td></tr>` +
    `<tr><th>Certification</th><td>${movie === null ? "—" : escapeHtml(movie.certification)}</td></tr>` +
    `</tbody>` +
    `</table>` +
    `<h3 class="card__title mt-4">Media files</h3>` +
    `<table class="table">` +
    `<thead><tr><th>Path</th><th>Quality</th><th>Size</th><th>Imported</th></tr></thead>` +
    `<tbody>${fileRows.length === 0 ? `<tr><td colspan="4" class="text-muted">No media files.</td></tr>` : fileRows}</tbody>` +
    `</table>` +
    `<h3 class="card__title mt-4">History</h3>` +
    `<table class="table mt-4">` +
    `<thead><tr><th>Date</th><th>Event</th><th>Data</th></tr></thead>` +
    `<tbody>${historyRows.length === 0 ? `<tr><td colspan="3" class="text-muted">No history.</td></tr>` : historyRows}</tbody>` +
    `</table>` +
    `<div class="mt-4">` +
    `<form method="post" action="/movies/${String(item.id)}/refresh" style="display:inline">` +
    `<button type="submit" class="button">Refresh metadata</button>` +
    `</form> ` +
    `<a href="/movies/${String(item.id)}/edit" class="button">Edit</a> ` +
    `<a href="/movies/${String(item.id)}/search" class="button">Search</a> ` +
    `<a href="/movies/${String(item.id)}/import" class="button">Import</a> ` +
    `<a href="/movies/${String(item.id)}/delete" class="button button--danger">Delete</a>` +
    `</div>` +
    `<p class="text-muted mt-3"><a href="/movies">Back to library</a></p>` +
    `</article>`
  );
}

function movieEditPage(options: {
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
      <option value="${String(folder.id)}"${folder.id === rootFolderId ? " selected" : ""}>${escapeHtml(folder.path)}</option>
    `,
    )
    .join("");

  const profileOptions = qualityProfiles
    .map(
      (profile) => `
      <option value="${String(profile.id)}"${profile.id === selectedProfileId ? " selected" : ""}>${escapeHtml(profile.name)}</option>
    `,
    )
    .join("");

  return (
    `<article class="card">` +
    `<h2 class="card__title">Edit movie — ${escapeHtml(itemTitle)}</h2>${
      error === null ? "" : `<p class="form__error">${escapeHtml(error)}</p>`
    }` +
    `<form method="post" action="/movies/${String(itemId)}/edit" class="form mt-4">` +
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
    `<a href="/movies/${String(itemId)}" class="button">Cancel</a>` +
    `</form>` +
    `</article>`
  );
}

function movieDeletePage(options: {
  readonly itemId: number;
  readonly itemTitle: string;
  readonly error: string | null;
}): string {
  const { itemId, itemTitle, error } = options;
  return (
    `<article class="card">` +
    `<h2 class="card__title">Delete movie — ${escapeHtml(itemTitle)}</h2>${
      error === null ? "" : `<p class="form__error">${escapeHtml(error)}</p>`
    }` +
    `<p class="text-muted">Deleting removes the database rows for this movie. Files on disk are kept unless you check "Delete files".</p>` +
    `<form method="post" action="/movies/${String(itemId)}/delete" class="form mt-4">` +
    `<div class="form__field">` +
    `<label class="form__label">` +
    `<input name="deleteFiles" type="checkbox" /> Delete files on disk` +
    `</label>` +
    `</div>` +
    `<button type="submit" class="button button--danger">Delete</button> ` +
    `<a href="/movies/${String(itemId)}" class="button">Cancel</a>` +
    `</form>` +
    `</article>`
  );
}

export function moviesRoutes(context: ModuleContext): AnyElysia {
  const service = createMovieService(context);

  return new Elysia()
    .get("/movies", ({ request }): Response => {
      const url = new URL(request.url);
      const filterRaw = url.searchParams.get("filter") ?? "all";
      const filter =
        filterRaw === "all" ||
        filterRaw === "monitored" ||
        filterRaw === "missing" ||
        filterRaw === "downloading"
          ? filterRaw
          : "all";
      const query = url.searchParams.get("query") ?? null;
      const offsetRaw = url.searchParams.get("offset");
      const offset = offsetRaw === null ? 0 : Math.max(0, Number(offsetRaw) || 0);

      try {
        const result = service.listMovies({
          filter,
          query,
          limit: PAGE_SIZE,
          offset,
        });
        const body = movieListPage({
          title: "Movies",
          filter,
          query,
          items: result.items.map((item) => ({
            id: item.id,
            title: item.title,
            year: item.year,
            status: item.status,
            monitor: item.monitor,
            quality: item.quality,
            mediaFileId: item.mediaFileId,
          })),
          total: result.total,
          limit: PAGE_SIZE,
          offset,
          error: null,
        });
        return htmlPage(body, {
          title: "Movies",
          active: "/movies",
          settings: context.settings,
        });
      } catch (error) {
        const body = movieListPage({
          title: "Movies",
          filter,
          query,
          items: [],
          total: 0,
          limit: PAGE_SIZE,
          offset,
          error:
            error instanceof Error
              ? `Failed to load library: ${error.message}`
              : "Failed to load library.",
        });
        return htmlPage(body, {
          title: "Movies",
          active: "/movies",
          settings: context.settings,
        });
      }
    })
    .get("/movies/add", async ({ request }): Promise<Response> => {
      const url = new URL(request.url);
      const query = url.searchParams.get("query");
      if (query === null || query.trim() === "") {
        return htmlPage(movieAddPage(context.settings.mask("metadata.tmdbApiKey") ?? ""), {
          title: "Add movie",
          active: "/movies/add",
          settings: context.settings,
        });
      }
      let results;
      try {
        results = await context.metadata.searchMovies(query.trim());
      } catch (error) {
        return addErrorPage(
          error instanceof Error ? `TMDB search failed: ${error.message}` : "TMDB search failed.",
        );
      }
      const list = results
        .map(
          (result) => `
        <tr>
          <td>${escapeHtml(result.title)}</td>
          <td>${result.year ?? "—"}</td>
          <td>
            <a href="/movies/add/${escapeHtml(result.id)}/configure" class="button button--primary">Configure</a>
          </td>
        </tr>
      `,
        )
        .join("");
      const body = `
        <article class="card">
          <h2 class="card__title">Add movie — results for "${escapeHtml(query)}"</h2>
          <table class="table">
            <thead><tr><th>Title</th><th>Year</th><th></th></tr></thead>
            <tbody>${list}</tbody>
          </table>
          <p class="text-muted"><a href="/movies/add">New search</a></p>
        </article>
      `;
      return htmlPage(body, {
        title: "Add movie",
        active: "/movies/add",
        settings: context.settings,
      });
    })
    .post("/movies/add", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const query = form.get("query");
      const providerId = form.get("providerId");
      if (typeof query !== "string" || typeof providerId !== "string") {
        return new Response("Invalid request.", { status: 400 });
      }
      return new Response(null, {
        status: 303,
        headers: { Location: `/movies/add/${escapeHtml(providerId)}/configure` },
      });
    })
    .get("/movies/add/:providerId/configure", async ({ params }): Promise<Response> => {
      const { providerId } = params;
      let movie;
      try {
        movie = await context.metadata.getMovie(providerId);
      } catch (error) {
        return addErrorPage(
          error instanceof Error ? `TMDB lookup failed: ${error.message}` : "TMDB lookup failed.",
        );
      }
      const rootFolders = context.library.findRootFolders("movies");
      const profiles = context.releases.listQualityProfilesByMediaType("movies");
      const body = movieConfigurePage({
        providerId,
        title: movie.title,
        year: movie.year,
        rootFolders: rootFolders.map((folder) => ({
          id: folder.id,
          path: folder.path,
        })),
        qualityProfiles: profiles.map((profile) => ({
          id: profile.id,
          name: profile.name,
        })),
        selectedRootFolderId: rootFolders.at(0)?.id ?? null,
        selectedProfileId: profiles.at(0)?.id ?? null,
        monitor: true,
        error: null,
      });
      return htmlPage(body, {
        title: "Configure movie",
        active: "/movies/add",
        settings: context.settings,
      });
    })
    .post("/movies/add/:providerId/configure", async ({ request, params }): Promise<Response> => {
      const { providerId } = params;
      const form = await request.formData();
      const titleRaw = form.get("title");
      const yearRaw = form.get("year");
      const monitorRaw = form.get("monitor");
      const rootFolderIdRaw = form.get("rootFolderId");
      const qualityProfileIdRaw = form.get("qualityProfileId");

      if (typeof titleRaw !== "string") {
        return new Response("Invalid request.", { status: 400 });
      }

      const title = titleRaw.trim();
      if (title === "") {
        const movie = await context.metadata.getMovie(providerId);
        const rootFolders = context.library.findRootFolders("movies");
        const profiles = context.releases.listQualityProfilesByMediaType("movies");
        const body = movieConfigurePage({
          providerId,
          title: movie.title,
          year: movie.year,
          rootFolders: rootFolders.map((folder) => ({
            id: folder.id,
            path: folder.path,
          })),
          qualityProfiles: profiles.map((profile) => ({
            id: profile.id,
            name: profile.name,
          })),
          selectedRootFolderId: rootFolderIdRaw === "" ? null : Number(rootFolderIdRaw),
          selectedProfileId: qualityProfileIdRaw === "" ? null : Number(qualityProfileIdRaw),
          monitor: monitorRaw === "true",
          error: "Title is required.",
        });
        return htmlPage(body, {
          title: "Configure movie",
          active: "/movies/add",
          settings: context.settings,
        });
      }

      const year = yearRaw === "" || yearRaw === null ? null : Number(yearRaw);
      const monitor = monitorRaw === "true";
      const rootFolderId =
        rootFolderIdRaw === "" || rootFolderIdRaw === null ? null : Number(rootFolderIdRaw);
      const qualityProfileId =
        qualityProfileIdRaw === "" || qualityProfileIdRaw === null
          ? null
          : Number(qualityProfileIdRaw);

      let movie;
      try {
        movie = await context.metadata.getMovie(providerId);
      } catch (error) {
        return addErrorPage(
          error instanceof Error ? `TMDB lookup failed: ${error.message}` : "TMDB lookup failed.",
        );
      }

      const repository = context.library;
      const existing = repository.findItemByProvider("tmdb", providerId);
      let itemId: number;
      if (existing === null) {
        const created = repository.upsertItem({
          module: "movies",
          type: "movie",
          title,
          sortTitle: title,
          year: Number.isNaN(year) ? null : year,
          overview: movie.overview,
          posterPath: movie.posterPath ?? "",
          provider: "tmdb",
          providerId: movie.id,
          monitor,
          rootFolderId: Number.isNaN(rootFolderId) ? null : rootFolderId,
          folderPath: "",
          status: "wanted",
        });
        itemId = created.id;
      } else {
        repository.updateItemRootFolder(
          existing.id,
          Number.isNaN(rootFolderId) ? null : rootFolderId,
        );
        repository.updateItemMonitor(existing.id, monitor);
        itemId = existing.id;
      }
      repository.upsertMovie(itemId, {
        itemId,
        runtime: movie.runtime,
        releaseDate: movie.releaseDate,
        studio: movie.studio,
        certification: movie.certification,
      });
      if (!Number.isNaN(qualityProfileId)) {
        context.releases.setItemQualityProfile(itemId, qualityProfileId);
      }

      const response = redirectTo("/movies");
      response.headers.append(
        "Set-Cookie",
        `cevarr_flash=${encodeURIComponent(JSON.stringify({ type: "success", message: `Added "${escapeHtml(title)}".` }))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5`,
      );
      return response;
    })
    .get("/movies/:id", ({ params }): Response => {
      const itemId = Number(params.id);
      const detail = service.getMovieDetail(itemId);
      if (detail === null) {
        return htmlPage(movieNotFoundCard(itemId), {
          title: "Movies",
          active: "/movies",
          settings: context.settings,
        });
      }
      const derivedStatus = service.deriveItemStatus(itemId);
      const body = movieDetailPage({
        detail: { ...detail, item: { ...detail.item, status: derivedStatus } },
        error: null,
      });
      return htmlPage(body, {
        title: detail.item.title,
        active: "/movies",
        settings: context.settings,
      });
    })
    .post("/movies/:id/refresh", async ({ params }): Promise<Response> => {
      const itemId = Number(params.id);
      try {
        await service.refreshMovieMetadata(itemId);
      } catch (error) {
        return new Response(
          `Failed to refresh metadata: ${error instanceof Error ? error.message : "unknown error"}.`,
          { status: 502 },
        );
      }
      const response = redirectTo(`/movies/${itemId}`);
      response.headers.append(
        "Set-Cookie",
        `cevarr_flash=${encodeURIComponent(JSON.stringify({ type: "success", message: "Metadata refreshed." }))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5`,
      );
      return response;
    })
    .get("/movies/:id/edit", ({ params }): Response => {
      const itemId = Number(params.id);
      const detail = service.getMovieDetail(itemId);
      if (detail === null) {
        return htmlPage(movieNotFoundCard(itemId), {
          title: "Movies",
          active: "/movies",
          settings: context.settings,
        });
      }
      const rootFolders = context.library.findRootFolders("movies");
      const profiles = context.releases.listQualityProfilesByMediaType("movies");
      const body = movieEditPage({
        itemId,
        itemTitle: detail.item.title,
        monitor: detail.item.monitor,
        rootFolders: rootFolders.map((folder) => ({
          id: folder.id,
          path: folder.path,
        })),
        qualityProfiles: profiles.map((profile) => ({
          id: profile.id,
          name: profile.name,
        })),
        selectedProfileId: detail.item.qualityProfileId,
        rootFolderId: detail.item.rootFolderId,
        error: null,
      });
      return htmlPage(body, {
        title: "Edit movie",
        active: "/movies",
        settings: context.settings,
      });
    })
    .post("/movies/:id/edit", async ({ request, params }): Promise<Response> => {
      const itemId = Number(params.id);
      const form = await request.formData();
      const monitorRaw = form.get("monitor");
      const rootFolderIdRaw = form.get("rootFolderId");
      const qualityProfileIdRaw = form.get("qualityProfileId");

      if (typeof monitorRaw !== "string") {
        return new Response("Invalid request.", { status: 400 });
      }

      const monitor = monitorRaw === "true";
      const rootFolderId =
        rootFolderIdRaw === "" || rootFolderIdRaw === null ? null : Number(rootFolderIdRaw);
      const qualityProfileId =
        qualityProfileIdRaw === "" || qualityProfileIdRaw === null
          ? null
          : Number(qualityProfileIdRaw);

      const detail = service.getMovieDetail(itemId);
      if (detail === null) {
        return htmlPage(movieNotFoundCard(itemId), {
          title: "Movies",
          active: "/movies",
          settings: context.settings,
        });
      }

      service.updateMovie({
        itemId,
        monitor,
        rootFolderId: Number.isNaN(rootFolderId) ? null : rootFolderId,
        qualityProfileId: Number.isNaN(qualityProfileId) ? null : qualityProfileId,
      });

      const response = redirectTo(`/movies/${itemId}`);
      response.headers.append(
        "Set-Cookie",
        `cevarr_flash=${encodeURIComponent(JSON.stringify({ type: "success", message: `Updated "${escapeHtml(detail.item.title)}".` }))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5`,
      );
      return response;
    })
    .get("/movies/:id/delete", ({ params }): Response => {
      const itemId = Number(params.id);
      const detail = service.getMovieDetail(itemId);
      if (detail === null) {
        return htmlPage(movieNotFoundCard(itemId), {
          title: "Movies",
          active: "/movies",
          settings: context.settings,
        });
      }
      const body = movieDeletePage({
        itemId,
        itemTitle: detail.item.title,
        error: null,
      });
      return htmlPage(body, {
        title: "Delete movie",
        active: "/movies",
        settings: context.settings,
      });
    })
    .post("/movies/:id/delete", async ({ request, params }): Promise<Response> => {
      const itemId = Number(params.id);
      const form = await request.formData();
      const deleteFilesRaw = form.get("deleteFiles");
      const deleteFiles = deleteFilesRaw === "on";

      const detail = service.getMovieDetail(itemId);
      if (detail === null) {
        return htmlPage(movieNotFoundCard(itemId), {
          title: "Movies",
          active: "/movies",
          settings: context.settings,
        });
      }

      const removed = service.deleteMovie({ itemId, deleteFiles });
      if (!removed) {
        return htmlPage(
          `<article class="card"><h2 class="card__title">Delete movie</h2><p class="form__error">Item ${itemId} could not be deleted.</p><a href="/movies" class="button">Back</a></article>`,
          { title: "Movies", active: "/movies", settings: context.settings },
        );
      }

      const response = redirectTo("/movies");
      response.headers.append(
        "Set-Cookie",
        `cevarr_flash=${encodeURIComponent(JSON.stringify({ type: "success", message: `Deleted "${escapeHtml(detail.item.title)}".` }))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5`,
      );
      return response;
    })
    .get("/movies/:id/search", async ({ request, params }): Promise<Response> => {
      const itemId = Number(params.id);
      const item = context.library.findItemById(itemId);
      if (item === null) {
        return htmlPage(movieNotFoundCard(itemId), {
          title: "Movies",
          active: "/movies",
          settings: context.settings,
        });
      }

      const url = new URL(request.url);
      const query = url.searchParams.get("query");
      const profile = context.releases.findItemQualityProfile(itemId);

      if (query === null || query.trim() === "") {
        return htmlPage(
          manualSearchPage({
            itemId,
            itemTitle: item.title,
            query: null,
            results: [],
            error: null,
            profile:
              profile === null
                ? null
                : {
                    name: profile.name,
                    qualities: profile.qualities,
                    cutoff: profile.cutoff,
                  },
          }),
          { title: "Manual search", active: "/movies", settings: context.settings },
        );
      }

      let searched: readonly Release[] = [];
      try {
        searched = await context.indexers.search(
          {
            query: query.trim(),
            mediaType: "movies",
          },
          (): undefined => undefined,
        );
      } catch (searchError) {
        return htmlPage(
          manualSearchPage({
            itemId,
            itemTitle: item.title,
            query,
            results: [],
            error:
              searchError instanceof Error
                ? `Search failed: ${searchError.message}`
                : "Search failed.",
            profile:
              profile === null
                ? null
                : {
                    name: profile.name,
                    qualities: profile.qualities,
                    cutoff: profile.cutoff,
                  },
          }),
          { title: "Manual search", active: "/movies", settings: context.settings },
        );
      }

      const blocklistedTitles = new Set(
        context.releases.listBlocklist().map((row) => row.release_title),
      );

      const ranked = rankReleases(searched, {
        profile: profile ?? defaultMovieProfile(),
        blocklistedTitles,
        indexerPriority: () => 0,
        now: () => new Date(),
      });

      const results = ranked.map((entry) => ({
        title: entry.release.title,
        resolution: entry.parsed.resolution,
        source: entry.parsed.source,
        codec: entry.parsed.codec,
        hdr: entry.parsed.hdr,
        language: entry.parsed.language,
        releaseGroup: entry.parsed.releaseGroup,
        accepted: entry.accepted,
        reason: entry.reason,
        seeders: entry.release.seeders,
        size: entry.release.size,
        publishDate: entry.release.publishDate,
        indexer: entry.release.indexer,
        link: entry.release.link ?? null,
      }));

      return htmlPage(
        manualSearchPage({
          itemId,
          itemTitle: item.title,
          query,
          results,
          error: null,
          profile:
            profile === null
              ? null
              : {
                  name: profile.name,
                  qualities: profile.qualities,
                  cutoff: profile.cutoff,
                },
        }),
        { title: "Manual search", active: "/movies", settings: context.settings },
      );
    })
    .post("/movies/grab", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const itemIdRaw = form.get("itemId");
      const title = form.get("title");
      const link = form.get("link");

      if (typeof itemIdRaw !== "string" || typeof title !== "string" || typeof link !== "string") {
        return new Response("Invalid request.", { status: 400 });
      }

      const itemId = Number(itemIdRaw);

      try {
        await service.grabMovie({ itemId, releaseTitle: title, link });
      } catch (error) {
        return new Response(
          `Failed to grab release: ${error instanceof Error ? error.message : "unknown error"}.`,
          { status: 502 },
        );
      }

      const response = redirectTo(`/movies/${itemId}/search`);
      response.headers.append(
        "Set-Cookie",
        `cevarr_flash=${encodeURIComponent(JSON.stringify({ type: "success", message: `Grabbed "${escapeHtml(title)}".` }))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5`,
      );
      return response;
    })
    .get("/movies/:id/import", ({ params }): Response => {
      const itemId = Number(params.id);
      const item = context.library.findItemById(itemId);
      if (item === null) {
        return htmlPage(movieNotFoundCard(itemId), {
          title: "Movies",
          active: "/movies",
          settings: context.settings,
        });
      }
      const downloads = context.downloads.listDownloads({ itemId, status: "completed" });
      const body = importFormPage({
        itemId,
        itemTitle: item.title,
        module: "movies",
        downloads,
        error: null,
      });
      return htmlPage(body, { title: "Import", active: "/movies", settings: context.settings });
    })
    .post("/movies/:id/import", async ({ request, params }): Promise<Response> => {
      const itemId = Number(params.id);
      const item = context.library.findItemById(itemId);
      if (item === null) {
        return new Response(`Item ${itemId} not found.`, { status: 404 });
      }

      const form = await request.formData();
      const downloadIdRaw = form.get("downloadId");
      const sourcePath = form.get("sourcePath");
      if (typeof downloadIdRaw !== "string" || typeof sourcePath !== "string") {
        return new Response("Invalid request.", { status: 400 });
      }

      const downloadId = Number(downloadIdRaw);
      const download = context.downloads.findDownload(downloadId);
      if (download === null || download.itemId !== itemId) {
        return new Response("Download not found for this item.", { status: 404 });
      }

      try {
        context.importPipeline.importDownload(downloadId, { sourcePath });
        const response = redirectTo(`/movies/${itemId}`);
        response.headers.append(
          "Set-Cookie",
          `cevarr_flash=${encodeURIComponent(JSON.stringify({ type: "success", message: `Imported "${escapeHtml(item.title)}".` }))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5`,
        );
        return response;
      } catch (error) {
        const downloads = context.downloads.listDownloads({ itemId, status: "completed" });
        const body = `${importFormPage({
          itemId,
          itemTitle: item.title,
          module: "movies",
          downloads,
          error: `Import failed: ${escapeHtml(error instanceof Error ? error.message : "unknown error")}`,
        })}<a href="/movies/${itemId}/import" class="button">Try again</a>`;
        return htmlPage(body, { title: "Import", active: "/movies", settings: context.settings });
      }
    });
}
