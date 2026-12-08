import type { ModuleContext } from "../../core/modules";
import type { Release } from "../../core/indexers/types";
import { createQbittorrentAdapter } from "../../core/downloads/qbittorrent";
import { htmlPage, escapeHtml } from "../../ui/layout";
import { Elysia, type AnyElysia } from "elysia";
import { redirectTo } from "../../core/errors";
import { defaultTvProfile, rankReleases } from "../../core/releases";

const TV_PAGE = `
  <article class="card">
    <h2 class="card__title">TV library</h2>
    <p class="text-muted">
      Placeholder — series, seasons, and episodes arrive in a later ticket.
    </p>
  </article>
`;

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
        )}</h3><p class="text-muted">Cutoff: rank ${String(profile.cutoff + 1)}</p>`;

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
    `<input id="sourcePath" name="sourcePath" class="form__control" required placeholder="e.g. /downloads/Show Name/Show.Name.S01E01.mkv" />` +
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

export function tvRoutes(context: ModuleContext): AnyElysia {
  return new Elysia()
    .get("/tv", (): Response =>
      htmlPage(TV_PAGE, {
        title: "TV",
        active: "/tv",
        settings: context.settings,
      }),
    )
    .get("/tv/:id/search", async ({ request, params }): Promise<Response> => {
      const itemId = Number(params.id);
      const item = context.library.findItemById(itemId);
      if (item === null) {
        return htmlPage(
          `<article class="card"><h2 class="card__title">TV item not found</h2><p class="form__error">Item ${itemId} does not exist.</p><a href="/tv" class="button">Back</a></article>`,
          { title: "TV", active: "/tv", settings: context.settings },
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
          { title: "Manual search", active: "/tv", settings: context.settings },
        );
      }

      let searched: readonly Release[] = [];
      try {
        searched = await context.indexers.search(
          {
            query: query.trim(),
            mediaType: "tv",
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
          { title: "Manual search", active: "/tv", settings: context.settings },
        );
      }

      const blocklistedTitles = new Set(
        context.releases.listBlocklist().map((row) => row.release_title),
      );

      const ranked = rankReleases(searched, {
        profile: profile ?? defaultTvProfile(),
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
        { title: "Manual search", active: "/tv", settings: context.settings },
      );
    })
    .post("/tv/grab", async ({ request, set }): Promise<Response> => {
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
        `<article class="card"><h2 class="card__title">Grabbed</h2><p class="text-muted">Sent "${escapeHtml(title)}" to the download client.</p><a href="/tv/${itemId}/search" class="button">Back</a></article>`,
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
      );
    })
    .get("/tv/:id/import", ({ params }): Response => {
      const itemId = Number(params.id);
      const item = context.library.findItemById(itemId);
      if (item === null) {
        return htmlPage(
          `<article class="card"><h2 class="card__title">TV item not found</h2><p class="form__error">Item ${itemId} does not exist.</p><a href="/tv" class="button">Back</a></article>`,
          { title: "TV", active: "/tv", settings: context.settings },
        );
      }
      const downloads = context.downloads.listDownloads({ itemId, status: "completed" });
      const body = importFormPage({
        itemId,
        itemTitle: item.title,
        module: "tv",
        downloads,
        error: null,
      });
      return htmlPage(body, { title: "Import", active: "/tv", settings: context.settings });
    })
    .post("/tv/:id/import", async ({ request, params }): Promise<Response> => {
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
        const response = redirectTo(`/tv/${itemId}`);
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
          module: "tv",
          downloads,
          error: `Import failed: ${escapeHtml(error instanceof Error ? error.message : "unknown error")}`,
        })}<a href="/tv/${itemId}/import" class="button">Try again</a>`;
        return htmlPage(body, { title: "Import", active: "/tv", settings: context.settings });
      }
    });
}
