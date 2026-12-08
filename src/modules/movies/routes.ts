import type { ModuleContext } from "../../core/modules";
import type { Release } from "../../core/indexers/types";
import { createQbittorrentAdapter } from "../../core/downloads/qbittorrent";
import { htmlPage, escapeHtml } from "../../ui/layout";
import { Elysia, type AnyElysia } from "elysia";
import { redirectTo } from "../../core/errors";
import { defaultMovieProfile, rankReleases } from "../../core/releases";

const MOVIES_PAGE = `
  <article class="card">
    <h2 class="card__title">Movies library</h2>
    <p class="text-muted">
      Placeholder — the movie library arrives in a later ticket.
    </p>
  </article>
`;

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
    }<p class="text-muted mt-4"><a href="/${module}">Back to library</a></p>` +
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
        )}</h3><p class="text-muted">Cutoff: rank ${String(
          profile.cutoff + 1,
        )}</p><table class="table"><thead><tr><th>#</th><th>Resolution</th><th>Source</th></tr></thead><tbody>${profile.qualities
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

export function moviesRoutes(context: ModuleContext): AnyElysia {
  return new Elysia()
    .get("/movies", (): Response =>
      htmlPage(MOVIES_PAGE, {
        title: "Movies",
        active: "/movies",
        settings: context.settings,
      }),
    )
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
            <form method="post" action="/movies/add" style="display:inline">
              <input name="query" value="${escapeHtml(result.title)}" type="hidden" />
              <input name="providerId" value="${escapeHtml(result.id)}" type="hidden" />
              <input name="year" value="${String(result.year ?? "")}" type="hidden" />
              <button type="submit" class="button button--primary">Add</button>
            </form>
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
      try {
        const movie = await context.metadata.getMovie(providerId);
        const repository = context.library;
        const existing = repository.findItemByProvider("tmdb", providerId);
        let itemId: number;
        if (existing === null) {
          const created = repository.upsertItem({
            module: "movies",
            type: "movie",
            title: movie.title,
            sortTitle: movie.title,
            year: movie.year,
            overview: movie.overview,
            posterPath: movie.posterPath ?? "",
            provider: "tmdb",
            providerId: movie.id,
            monitor: true,
            rootFolderId: null,
            folderPath: "",
            status: "wanted",
          });
          itemId = created.id;
        } else {
          repository.updateItemRootFolder(existing.id, null);
          repository.updateItemMonitor(existing.id, true);
          itemId = existing.id;
        }
        repository.upsertMovie(itemId, {
          itemId,
          runtime: movie.runtime,
          releaseDate: movie.releaseDate,
          studio: movie.studio,
          certification: movie.certification,
        });
        const response = redirectTo("/movies");
        response.headers.append(
          "Set-Cookie",
          `cevarr_flash=${encodeURIComponent(JSON.stringify({ type: "success", message: `Added "${escapeHtml(movie.title)}".` }))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5`,
        );
        return response;
      } catch (error) {
        return new Response(
          `<article class="card"><h2 class="card__title">Add movie</h2><p class="form__error">${escapeHtml(
            error instanceof Error
              ? `Failed to add movie: ${error.message}`
              : "Failed to add movie.",
          )}</p><a href="/movies/add?query=${encodeURIComponent(query)}" class="button">Back</a></article>`,
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
    })
    .get("/movies/:id/search", async ({ request, params }): Promise<Response> => {
      const itemId = Number(params.id);
      const item = context.library.findItemById(itemId);
      if (item === null) {
        return htmlPage(
          `<article class="card"><h2 class="card__title">Movie not found</h2><p class="form__error">Item ${itemId} does not exist.</p><a href="/movies" class="button">Back</a></article>`,
          { title: "Movies", active: "/movies", settings: context.settings },
        );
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
    .post("/movies/grab", async ({ request, set }): Promise<Response> => {
      const form = await request.formData();
      const itemIdRaw = form.get("itemId");
      const title = form.get("title");
      const link = form.get("link");

      if (typeof itemIdRaw !== "string" || typeof title !== "string" || typeof link !== "string") {
        return new Response("Invalid request.", { status: 400 });
      }

      const itemId = Number(itemIdRaw);
      const item = context.library.findItemById(itemId);
      if (item === null) {
        return new Response(`Item ${itemId} not found.`, { status: 404 });
      }

      const clientIdRaw = context.settings.get("downloads.defaultClient");
      if (clientIdRaw === undefined) {
        return new Response("No default download client configured.", { status: 400 });
      }
      const clientId = Number(clientIdRaw);
      const clientRow = context.downloads.findDownloadClient(clientId);
      if (clientRow === null) {
        return new Response(`Download client "${clientId}" not found.`, { status: 400 });
      }

      const adapter = createQbittorrentAdapter({
        baseUrl: clientRow.baseUrl,
        username: clientRow.username,
        password: clientRow.password,
      });

      let clientHash: string;
      try {
        clientHash = await adapter.addTorrent({
          urls: link,
          category: "cevarr",
          savePath: null,
        });
      } catch (error) {
        return new Response(
          `Failed to send to download client: ${error instanceof Error ? error.message : "unknown error"}.`,
          { status: 502 },
        );
      }

      const existing = context.downloads.findDownloadByClientId(clientHash);
      if (existing !== null) {
        return new Response("Release already grabbed.", { status: 409 });
      }

      context.downloads.createDownload({
        itemId,
        episodeId: null,
        indexerId: null,
        downloadClientId: clientRow.id,
        releaseTitle: title,
        clientId: clientHash,
        category: "cevarr",
        status: "grabbed",
        size: 0,
      });

      context.downloads.createHistory({
        itemId,
        episodeId: null,
        eventType: "grab",
        data: { clientId: clientHash, title },
      });

      set.status = 200;
      return new Response(
        `<article class="card"><h2 class="card__title">Grabbed</h2><p class="text-muted">Sent "${escapeHtml(title)}" to the download client.</p><a href="/movies/${itemId}/search" class="button">Back</a></article>`,
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
      );
    })
    .get("/movies/:id/import", ({ params }): Response => {
      const itemId = Number(params.id);
      const item = context.library.findItemById(itemId);
      if (item === null) {
        return htmlPage(
          `<article class="card"><h2 class="card__title">Movie not found</h2><p class="form__error">Item ${itemId} does not exist.</p><a href="/movies" class="button">Back</a></article>`,
          { title: "Movies", active: "/movies", settings: context.settings },
        );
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
