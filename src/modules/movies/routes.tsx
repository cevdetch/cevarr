/* eslint-disable import/max-dependencies -- movies routes compose module services */
/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import { tmdbSearchFailure } from "../../core/metadata/tmdb-failure";
import type { MoviesDeps } from "../../core/modules";
import { libraryFor } from "../../core/libraries";
import { libraryFilter, listLibrary } from "../../core/library/listing";
import { blockedImports } from "../../core/downloads/blocked-import";
import { todayFor } from "../../core/day";
import { createWanted } from "../../core/releases/wanted";
import { lastSearches } from "../../core/search-outcomes";
import { hasModulePage, htmlPage, timezoneOf } from "../../ui/layout";
import { refusedAdd } from "../../ui/routes/refused-add";
import { errorPage } from "../../ui/routes/responses";
import { downloadClientNames, importPages, itemNotFound, itemPages, searchAndGrabPages } from "../../ui/item-pages";
import { asString, countOf, escapeHtml } from "../../ui/html";
import { redirectWithFlash } from "../../ui/flash";
import { listView, rememberView } from "../../ui/list-view";
import { pictured } from "../../ui/poster";
import { posterHref } from "../../core/metadata/posters";
import { versionPages } from "../../ui/version-pages";
import { buildReplacementNotices } from "../../ui/replacement-notice";
import { furtherVersionNames, versionLines } from "../../ui/versions-card";
import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import { createMovieService } from "./service";
import { addErrorPage, movieAddPage, movieConfigurePage, movieDetailPage, movieListPage } from "./views";

const ADD_TRAIL = [{ href: libraryFor("movies").basePath, label: libraryFor("movies").longLabel }];
const CONFIGURE_TRAIL = [...ADD_TRAIL, { href: "/movies/add", label: "Add movie" }];

/** Fills whole rows of the grid at most widths. */
const PAGE_SIZE = 24;

export function moviesRoutes(context: MoviesDeps): AnyElysia {
  const service = createMovieService(context);

  return new Elysia()
    .get("/movies", ({ request }): Response => {
      const url = new URL(request.url);
      const filter = libraryFilter(url.searchParams.get("filter"));
      const query = url.searchParams.get("query") ?? null;
      const offsetRaw = url.searchParams.get("offset");
      const offset = offsetRaw === null ? 0 : Math.max(0, Number(offsetRaw) || 0);

      try {
        const result = listLibrary(context.db, context.settings, {
          module: "movies",
          filter,
          query,
          limit: PAGE_SIZE,
          offset,
        });
        const versions = furtherVersionNames(
          context.db,
          result.items.map(({ id }) => id),
        );
        const body = movieListPage({
          title: "Movies",
          view: listView(request),
          filter,
          query,
          items: result.items.map((item) => ({
            id: item.id,
            title: item.title,
            year: item.year,
            status: item.status,
            failed: item.failed,
            monitor: item.monitor,
            quality: item.quality,
            mediaFileId: item.mediaFileId,
            versions: versions.get(item.id),
            picture: posterHref(item.posterPath, "w342"),
          })),
          total: result.total,
          librarySize: result.size,
          limit: PAGE_SIZE,
          offset,
          error: null,
          clients: context.downloads.listDownloadClients(),
          selected: url.searchParams.getAll("selected"),
        });
        return rememberView(
          htmlPage(body, {
            title: "Movies",
            active: "/movies",
            settings: context.settings,
          }),
          request,
        );
      } catch (error) {
        context.logger.error("movie library load failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        const body = movieListPage({
          title: "Movies",
          view: listView(request),
          filter,
          query,
          items: [],
          total: 0,
          librarySize: 0,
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
          crumb: ADD_TRAIL,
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
        return htmlPage(addErrorPage(tmdbSearchFailure(error), query.trim()), {
          title: "Add movie",
          active: "/movies/add",
          crumb: ADD_TRAIL,
          settings: context.settings,
        });
      }
      const list = results
        .map((result) =>
          asString(
            <tr>
              <td data-label="">
                {pictured(
                  posterHref(result.posterPath ?? "", "w92"),
                  asString(
                    <>
                      <strong>{escapeHtml(result.title)}</strong>
                      <span class="table__sub">{escapeHtml(result.overview)}</span>
                    </>,
                  ),
                )}
              </td>
              <td>{result.year === null ? "—" : String(result.year)}</td>
              <td class="table__num table__actions">
                <a href={`/movies/add/${result.id}/configure`} class="button button--small button--primary">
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
            <h2 class="card__title">Results for &quot;{escapeHtml(query)}&quot;</h2>
            <span class="section-head__meta">{countOf(results.length, "match", "matches")}</span>
          </div>
          {list === "" ? (
            <div class="empty">
              <h3 class="empty__title">Nothing found</h3>
              <p class="empty__text">
                TMDB returned no movies for &quot;{escapeHtml(query)}&quot;. Try the original title or a shorter query.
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
        crumb: ADD_TRAIL,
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
      const refused = refusedAdd(context, "movies", providerId);
      if (refused !== null) {
        return refused;
      }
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
          crumb: CONFIGURE_TRAIL,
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
        crumb: CONFIGURE_TRAIL,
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
          crumb: CONFIGURE_TRAIL,
          settings: context.settings,
        });
      }

      const year = yearRaw === "" || yearRaw === null ? null : Number(yearRaw);
      const monitor = monitorRaw === "true";
      const rootFolderId = rootFolderIdRaw === "" || rootFolderIdRaw === null ? null : Number(rootFolderIdRaw);
      const qualityProfileId =
        qualityProfileIdRaw === "" || qualityProfileIdRaw === null ? null : Number(qualityProfileIdRaw);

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
          crumb: CONFIGURE_TRAIL,
          settings: context.settings,
        });
      }

      // Asked last, as a series can have taken the number in the meantime.
      const refused = refusedAdd(context, "movies", providerId);
      if (refused !== null) {
        return refused;
      }
      const itemId = service.addMovie(movie, {
        title,
        year: Number.isNaN(year) ? null : year,
        monitor,
        rootFolderId: Number.isNaN(rootFolderId) ? null : rootFolderId,
        qualityProfileId: Number.isNaN(qualityProfileId) ? null : qualityProfileId,
      });

      if (monitor) {
        const states = createWanted({ db: context.db, settings: context.settings }).releaseStates(
          [itemId],
          todayFor(context.settings),
        );
        if (states.items.get(itemId) === "upcoming") {
          return redirectWithFlash("/movies", {
            type: "info",
            message: `Added "${title}". It is not released until ${states.releaseDates.get(itemId) ?? ""}.`,
          });
        }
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
            ? "Check Settings → Indexers and Settings → Download clients, then use Search and grab."
            : `Add ${missing} in Settings, then use Search and grab.`;
        return redirectWithFlash("/movies", {
          type: "error",
          message: `Added "${title}", but no release was grabbed. ${remediation}`,
          action: {
            href: configuredIndexers === 0 ? "/settings?section=indexers" : "/settings?section=download-clients",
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
        return itemNotFound(context, "movies");
      }
      const body = movieDetailPage({
        detail,
        error: null,
        clientNames: downloadClientNames(context.downloads, itemId),
        subtitles: hasModulePage(context.settings, "/subtitles"),
        timezone: timezoneOf(context.settings),
        lastSearch: lastSearches(context.db, itemId).item,
        blocked: blockedImports(context.downloads, itemId),
        downloads: createWanted({ db: context.db, settings: context.settings }).downloads([itemId]).get(itemId) ?? [],
        clients: context.downloads.listDownloadClients(),
        silent: context.downloadsService.silentClients(),
        versions: versionLines(context, { ...detail.item, module: "movies" }, detail.mediaFiles),
        replacements: buildReplacementNotices(context, itemId),
      });
      return htmlPage(body, {
        title: detail.item.year === null ? detail.item.title : `${detail.item.title} (${String(detail.item.year)})`,
        active: "/movies",
        crumb: { href: libraryFor("movies").basePath, label: libraryFor("movies").longLabel },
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
      return redirectWithFlash(`/movies/${itemId}`, {
        type: "success",
        message: "Metadata refreshed.",
      });
    })
    .use(searchAndGrabPages(context, "movies"))
    .use(itemPages(context, "movies"))
    .use(versionPages(context, "movies"))
    .use(importPages(context, "movies"));
}
