/* eslint-disable import/max-dependencies -- movies routes compose module services */
/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { MoviesDeps } from "../../core/modules";
import type { Release } from "../../core/indexers/types";
import { registerSnapshot } from "../../core/undo";
import { htmlPage } from "../../ui/layout";
import { errorPage } from "../../ui/routes/responses";
import { asString, escapeHtml } from "../../ui/html";
import { redirectWithFlash } from "../../ui/flash";
import { Elysia, type AnyElysia } from "elysia";
import { redirectTo } from "../../core/errors";
import { defaultMovieProfile, rankReleases } from "../../core/releases";
import { createMovieService } from "./service";
import {
  movieNotFoundCard,
  movieAddPage,
  addErrorPage,
  movieConfigurePage,
  importFormPage,
  manualSearchPage,
  movieListPage,
  movieDetailPage,
  movieEditPage,
  movieDeletePage,
} from "./views";

const PAGE_SIZE = 25;

export function moviesRoutes(context: MoviesDeps): AnyElysia {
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
        context.logger.error("movie library load failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        const body = movieListPage({
          title: "Movies",
          filter,
          query,
          items: [],
          total: 0,
          limit: PAGE_SIZE,
          offset,
          error: "Failed to load library.",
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
        return htmlPage(movieAddPage(context.settings.mask("metadata.tmdbApiKey") ?? "", query), {
          title: "Add movie",
          active: "/movies/add",
          settings: context.settings,
        });
      }
      let results;
      try {
        results = await context.metadata.searchMovies(query.trim());
      } catch (error) {
        context.logger.error("TMDB movie search failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        return htmlPage(addErrorPage("TMDB search failed."), {
          title: "Add movie",
          active: "/movies/add",
          settings: context.settings,
        });
      }
      const list = results
        .map((result) =>
          asString(
            <tr>
              <td>
                <strong>{escapeHtml(result.title)}</strong>
                <span class="table__sub">{escapeHtml(result.overview)}</span>
              </td>
              <td>{result.year === null ? "—" : String(result.year)}</td>
              <td class="table__num">
                <a
                  href={`/movies/add/${result.id}/configure`}
                  class="button button--small button--primary"
                >
                  Configure
                </a>
              </td>
            </tr>,
          ),
        )
        .join("");
      const body = asString(
        <article class="card">
          <div class="section-head">
            <h2 class="card__title">Add movie — results for &quot;{escapeHtml(query)}&quot;</h2>
            <span class="section-head__meta">{String(results.length)} matches</span>
          </div>
          {list === "" ? (
            <div class="empty">
              <p class="empty__code">NO MATCH</p>
              <h3 class="empty__title">Nothing found</h3>
              <p class="empty__text">
                TMDB returned no movies for &quot;{escapeHtml(query)}&quot;. Try the original title
                or a shorter query.
              </p>
              <a class="button button--primary" href="/movies/add">
                New search
              </a>
            </div>
          ) : (
            <div class="table-wrap">
              <table class="table">
                <thead>
                  <tr>
                    <th>Movie</th>
                    <th>Year</th>
                    <th class="table__num"></th>
                  </tr>
                </thead>
                <tbody>{list}</tbody>
              </table>
            </div>
          )}
          <p class="form__hint mt-4">
            <a href="/movies/add">New search</a>
          </p>
        </article>,
      );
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
        headers: { Location: `/movies/add/${providerId}/configure` },
      });
    })
    .get("/movies/add/:providerId/configure", async ({ params }): Promise<Response> => {
      const { providerId } = params;
      let movie;
      try {
        movie = await context.metadata.getMovie(providerId);
      } catch (error) {
        context.logger.error("TMDB movie lookup failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        return htmlPage(addErrorPage("TMDB lookup failed."), {
          title: "Configure movie",
          active: "/movies/add",
          settings: context.settings,
        });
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
        context.logger.error("TMDB movie lookup failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        return htmlPage(addErrorPage("TMDB lookup failed."), {
          title: "Configure movie",
          active: "/movies/add",
          settings: context.settings,
        });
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

      if (monitor) {
        const search = await service.autoSearchMovie(itemId);
        if (search.grabbed) {
          return redirectWithFlash("/movies", {
            type: "success",
            message: `Added "${title}" and grabbed ${search.releaseTitle ?? "a release"}.`,
          });
        }
        context.logger.error("movie auto-search grabbed nothing", {
          itemId,
          title,
          reason: search.reason ?? null,
        });
        const configuredIndexers = context.indexers.enabled().length;
        const configuredClients = context.downloads.listDownloadClients().length;
        let missing: string | null = null;
        if (configuredIndexers === 0 && configuredClients === 0) {
          missing = "indexers and a download client";
        } else if (configuredIndexers === 0) {
          missing = "an indexer";
        } else if (configuredClients === 0) {
          missing = "a download client";
        }
        const remediation =
          missing === null
            ? "Check Settings → Indexers and Settings → Download clients, then auto-search again."
            : `Add ${missing} in Settings, then auto-search again.`;
        return redirectWithFlash("/movies", {
          type: "error",
          message: `Added "${title}", but no release was grabbed. ${remediation}`,
          action: {
            href:
              configuredIndexers === 0
                ? "/settings?section=indexers"
                : "/settings?section=download-clients",
            label: "Open settings",
          },
        });
      }

      return redirectWithFlash("/movies", {
        type: "success",
        message: `Added "${title}".`,
      });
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
      const clientNames: Record<string, string> = {};
      for (const download of context.downloads.listDownloads({ itemId })) {
        const client = context.downloads.findDownloadClient(download.downloadClientId);
        if (client !== null) {
          clientNames[download.clientId] = client.name;
        }
      }
      const body = movieDetailPage({
        detail: { ...detail, item: { ...detail.item, status: derivedStatus } },
        error: null,
        clientNames,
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
        context.logger.error("movie metadata refresh failed", {
          itemId,
          error: error instanceof Error ? error.message : String(error),
        });
        return errorPage(
          { settings: context.settings },
          "Metadata refresh failed",
          "Cevarr could not refresh this movie from TMDB. Check the TMDB API key in Settings → Metadata, then try the refresh again.",
          502,
          { href: `/movies/${String(itemId)}`, label: "Back to movie" },
        );
      }
      const response = redirectTo(`/movies/${itemId}`);
      response.headers.append(
        "Set-Cookie",
        `cevarr_flash=${encodeURIComponent(JSON.stringify({ type: "success", message: "Metadata refreshed." }))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5}`,
      );
      return response;
    })
    .post("/movies/:id/monitor", async ({ request, params }): Promise<Response> => {
      const form = await request.formData();
      const monitor = form.get("monitor") === "true";
      const ids = form.getAll("ids").map(Number);
      if (ids.length === 0) {
        ids.push(Number(params.id));
      }
      const previous = new Map<number, boolean>();
      for (const id of ids) {
        if (Number.isFinite(id)) {
          const existing = context.library.findItemById(id);
          if (existing !== null) {
            previous.set(id, existing.monitor);
          }
          context.library.updateItemMonitor(id, monitor);
        }
      }
      const count = ids.filter((id) => Number.isFinite(id)).length;
      const token = registerSnapshot({ kind: "monitor", module: "movies", previous });
      return redirectWithFlash("/movies", {
        type: "success",
        message: monitor
          ? `Monitoring enabled for ${count} ${count === 1 ? "movie" : "movies"}.`
          : `Monitoring disabled for ${count} ${count === 1 ? "movie" : "movies"}.`,
        action: { href: `/undo/${token}`, label: "Undo", method: "post" },
      });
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
        `cevarr_flash=${encodeURIComponent(JSON.stringify({ type: "success", message: `Updated "${detail.item.title}".` }))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5`,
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

      const itemRow = context.library.findItemById(itemId);
      const token =
        itemRow !== null && !deleteFiles
          ? registerSnapshot({
              kind: "item",
              module: "movies",
              item: itemRow,
              movie:
                detail.movie === null
                  ? null
                  : {
                      itemId,
                      runtime: detail.movie.runtime,
                      releaseDate: detail.movie.releaseDate,
                      studio: detail.movie.studio,
                      certification: detail.movie.certification,
                    },
              series: null,
              seasons: [],
            })
          : undefined;

      const removed = await service.deleteMovie({ itemId, deleteFiles });
      if (!removed) {
        return htmlPage(
          asString(
            <article class="card">
              <h2 class="card__title">Delete movie</h2>
              <p class="form__error">Item {String(itemId)} could not be deleted.</p>
              <a href="/movies" class="button">
                Back
              </a>
            </article>,
          ),
          { title: "Movies", active: "/movies", settings: context.settings },
        );
      }

      const flashAction =
        token === undefined
          ? undefined
          : { href: `/undo/${token}`, label: "Undo", method: "post" as const };
      return redirectWithFlash("/movies", {
        type: "success",
        message: `Deleted "${detail.item.title}".`,
        ...(flashAction === undefined ? {} : { action: flashAction }),
      });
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
        searched = await context.indexers.search({
          query: query.trim(),
          mediaType: "movies",
        });
      } catch (searchError) {
        context.logger.error("movie manual search failed", {
          itemId,
          query: query.trim(),
          error: searchError instanceof Error ? searchError.message : String(searchError),
        });
        return htmlPage(
          manualSearchPage({
            itemId,
            itemTitle: item.title,
            query,
            results: [],
            error: "Search failed. Check your indexers in Settings → Indexers, then try again.",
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
        customFormatScore: entry.customFormatScore,
        matchedFormats: entry.matchedFormats,
        seeders: entry.release.seeders,
        peers: entry.release.peers,
        size: entry.release.size,
        publishDate: entry.release.publishDate,
        indexer: entry.release.indexer,
        indexerId:
          context.indexers.enabled().find((row) => row.name === entry.release.indexer)?.id ?? null,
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
    .post("/movies/:id/auto-search", async ({ params }): Promise<Response> => {
      const itemId = Number(params.id);
      const item = context.library.findItemById(itemId);
      if (item === null) {
        return new Response("Movie not found.", { status: 404 });
      }
      const result = await service.autoSearchMovie(itemId);
      const response = redirectTo(`/movies/${itemId}`);
      if (!result.grabbed) {
        context.logger.error("movie manual auto-search grabbed nothing", {
          itemId,
          reason: result.reason ?? null,
        });
      }
      response.headers.append(
        "Set-Cookie",
        `cevarr_flash=${encodeURIComponent(
          JSON.stringify({
            type: result.grabbed ? "success" : "error",
            message: result.grabbed
              ? `Grabbed ${result.releaseTitle ?? "a release"}.`
              : "No release grabbed. Check Settings → Indexers, then auto-search again.",
          }),
        )}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5`,
      );
      return response;
    })
    .post("/movies/grab", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const itemIdRaw = form.get("itemId");
      const title = form.get("title");
      const link = form.get("link");
      const indexerIdRaw = form.get("indexerId");

      if (typeof itemIdRaw !== "string" || typeof title !== "string" || typeof link !== "string") {
        return new Response("Invalid request.", { status: 400 });
      }

      const itemId = Number(itemIdRaw);
      const indexerId =
        typeof indexerIdRaw === "string" && indexerIdRaw !== "" ? Number(indexerIdRaw) : null;

      try {
        await service.grabMovie({ itemId, releaseTitle: title, link, indexerId });
      } catch (error) {
        context.logger.error("movie grab failed", {
          itemId,
          title,
          error: error instanceof Error ? error.message : String(error),
        });
        if (error instanceof Error && error.message === "Release already grabbed.") {
          return errorPage(
            { settings: context.settings },
            "Release already grabbed",
            `"${title}" is already in the queue. Nothing was sent twice.`,
            409,
            { href: "/queue", label: "Open queue" },
          );
        }
        return errorPage(
          { settings: context.settings },
          "Could not send to download client",
          `Cevarr could not hand "${title}" to your download client. Check that the client is reachable in Settings → Download clients, then try the grab again.`,
          502,
          { href: `/movies/${String(itemId)}/search`, label: "Back to manual search" },
        );
      }

      const response = redirectTo(`/movies/${itemId}/search`);
      response.headers.append(
        "Set-Cookie",
        `cevarr_flash=${encodeURIComponent(JSON.stringify({ type: "success", message: `Grabbed "${title}".` }))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5`,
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
      const downloads = context.downloads
        .listDownloads({ itemId, status: "completed" })
        .map((d) => ({
          id: d.id,
          releaseTitle: d.releaseTitle,
          status: d.status,
          savePath: d.savePath,
        }));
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
          `cevarr_flash=${encodeURIComponent(JSON.stringify({ type: "success", message: `Imported "${item.title}".` }))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5`,
        );
        return response;
      } catch (error) {
        context.logger.error("movie import failed", {
          itemId,
          error: error instanceof Error ? error.message : String(error),
        });
        const downloads = context.downloads
          .listDownloads({ itemId, status: "completed" })
          .map((d) => ({
            id: d.id,
            releaseTitle: d.releaseTitle,
            status: d.status,
            savePath: d.savePath,
          }));
        const body = `${importFormPage({
          itemId,
          itemTitle: item.title,
          module: "movies",
          downloads,
          error: "Import failed. Check the download client and source path, then try again.",
        })}${asString(
          <a href={`/movies/${String(itemId)}/import`} class="button">
            Try again
          </a>,
        )}`;
        return htmlPage(body, { title: "Import", active: "/movies", settings: context.settings });
      }
    });
}
