/* eslint-disable import/max-dependencies -- tv routes compose module services */
/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import { tmdbSearchFailure } from "../../core/metadata/tmdb-failure";
import type { TvDeps } from "../../core/modules";
import { itemPath, libraryFor } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import { createWanted } from "../../core/releases/wanted";
import { blockedImports } from "../../core/downloads/blocked-import";
import { lastSearches } from "../../core/search-outcomes";
import { registerSnapshot } from "../../core/undo";
import { hasModulePage, htmlPage, timezoneOf } from "../../ui/layout";
import { refusedAdd } from "../../ui/routes/refused-add";
import { errorPage } from "../../ui/routes/responses";
import { downloadClientNames, importPages, itemNotFound, itemPages, searchAndGrabPages } from "../../ui/item-pages";
import { asString, countOf, escapeHtml, formatDate } from "../../ui/html";
import { todayFor } from "../../core/day";
import { pictured } from "../../ui/poster";
import { posterHref } from "../../core/metadata/posters";
import { redirectWithFlash, undoAction } from "../../ui/flash";
import { versionPages } from "../../ui/version-pages";
import { buildReplacementNotices } from "../../ui/replacement-notice";
import { versionLines } from "../../ui/versions-card";
import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import { seriesSearchScope } from "./search-scope";
import type { SeasonDetails } from "../../core/metadata/types";
import { createTvService } from "./service";
import { linkRoutes } from "./link-routes";
import { listRoute } from "./list-route";
import { moveRoutes, moveTargets } from "./move-routes";
import { addErrorPage, seasonMonitoredField, seriesAddPage, seriesConfigurePage, seriesDetailPage } from "./views";
import type { SeriesConfigurePageOptions } from "./views";

function configureSeasons(
  seasons: readonly SeasonDetails[],
  isMonitored: (seasonNumber: number) => boolean,
): SeriesConfigurePageOptions["seasons"] {
  return [
    ...seasons.filter((season) => season.seasonNumber !== 0),
    ...seasons.filter((season) => season.seasonNumber === 0),
  ].map((season) => ({
    seasonNumber: season.seasonNumber,
    title: season.seasonNumber === 0 && season.title === "" ? "Specials" : season.title,
    overview: season.overview,
    posterPath: season.posterPath ?? "",
    monitored: isMonitored(season.seasonNumber),
  }));
}

/** Back to the series with the season open, at the row that changed. */
function backTo(target: {
  /** The page of the series. */
  readonly href: string;
  readonly seasonId: number;
  readonly anchor: string;
  readonly message: string;
}): Response {
  const { href, seasonId, anchor, message } = target;
  return redirectWithFlash(`${href}?season=${String(seasonId)}#${anchor}`, {
    type: "success",
    message,
  });
}

/** The pages of a library of series. */
export function tvRoutes(context: TvDeps, module: LibraryModule = "tv"): AnyElysia {
  const { basePath, longLabel } = libraryFor(module);
  const addPath = `${basePath}/add`;
  const addTrail = [{ href: basePath, label: longLabel }];
  const configureTrail = [...addTrail, { href: addPath, label: "Add series" }];
  const service = createTvService(context, module);
  const scope = seriesSearchScope(context.library, (itemId) =>
    service.getSeriesDetail(itemId, todayFor(context.settings)),
  );

  function setSeasonMonitor(params: { readonly id: string; readonly seasonId: string }, monitored: boolean): Response {
    const itemId = Number(params.id);
    const change = service.toggleSeasonMonitor(itemId, Number(params.seasonId), monitored);
    if (change === null) {
      return itemNotFound(context, module);
    }
    const href = itemPath(module, itemId);
    const back = `${href}?season=${String(change.seasonId)}#season-${String(change.seasonId)}`;
    const token = registerSnapshot({
      kind: "monitor",
      module,
      previous: new Map(),
      seasons: new Map([[change.seasonId, change.previousSeasonMonitored]]),
      previousEpisodes: change.previousEpisodes,
      backHref: back,
    });
    return redirectWithFlash(back, {
      type: "success",
      message: monitored ? "Season monitoring enabled." : "Season monitoring disabled.",
      ...undoAction(token),
    });
  }

  function setEpisodeMonitor(
    params: { readonly id: string; readonly episodeId: string },
    monitored: boolean,
  ): Response {
    const itemId = Number(params.id);
    const episodeId = Number(params.episodeId);
    const seasonId = service.toggleEpisodeMonitor(itemId, episodeId, monitored);
    if (seasonId === null) {
      return itemNotFound(context, module);
    }
    return backTo({
      href: itemPath(module, itemId),
      seasonId,
      anchor: `episode-${String(episodeId)}`,
      message: monitored ? "Episode monitoring enabled." : "Episode monitoring disabled.",
    });
  }

  return new Elysia()
    .get(addPath, async ({ request }): Promise<Response> => {
      const url = new URL(request.url);
      const query = url.searchParams.get("query");
      if (query === null || query.trim() === "") {
        return htmlPage(seriesAddPage(module, context.settings.mask("metadata.tmdbApiKey") ?? "", query), {
          title: "Add series",
          active: addPath,
          crumb: addTrail,
          settings: context.settings,
        });
      }
      let results;
      try {
        results = await context.metadata.searchSeries(query.trim());
      } catch (error) {
        context.logger.error("TMDB series search failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        return htmlPage(addErrorPage(module, tmdbSearchFailure(error), query.trim()), {
          title: "Add series",
          active: addPath,
          crumb: addTrail,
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
                      <strong>{escapeHtml(result.name)}</strong>
                      <span class="table__sub">{escapeHtml(result.overview)}</span>
                    </>,
                  ),
                )}
              </td>
              <td>{escapeHtml(formatDate(result.firstAirDate))}</td>
              <td class="table__num table__actions">
                <a href={`${addPath}/${result.id}/configure`} class="button button--small button--primary">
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
                TMDB returned no series for &quot;{escapeHtml(query)}&quot;. Try the original title or a shorter query.
              </p>
              <a class="button button--primary" href={addPath}>
                New search
              </a>
            </div>
          ) : (
            <div class="table-wrap">
              <table class="table">
                <thead>
                  <tr>
                    <th>Series</th>
                    <th>First air date</th>
                    <th class="table__num"></th>
                  </tr>
                </thead>
                <tbody>{list}</tbody>
              </table>
            </div>
          )}
          <p class="form__hint mt-4">
            <a href={addPath}>New search</a>
          </p>
        </article>,
      );
      return htmlPage(body, {
        title: "Add series",
        active: addPath,
        crumb: addTrail,
        settings: context.settings,
      });
    })
    .post(addPath, async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const query = form.get("query");
      const providerId = form.get("providerId");
      if (typeof query !== "string" || typeof providerId !== "string") {
        return new Response("Invalid request.", { status: 400 });
      }
      return new Response(null, {
        status: 303,
        headers: { Location: `${addPath}/${providerId}/configure` },
      });
    })
    .get(`${addPath}/:providerId/configure`, async ({ params }): Promise<Response> => {
      const { providerId } = params;
      const refused = refusedAdd(context, module, providerId);
      if (refused !== null) {
        return refused;
      }
      let series;
      try {
        series = await context.metadata.getSeries(providerId);
      } catch (error) {
        context.logger.error("TMDB series lookup failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        return htmlPage(addErrorPage(module, "TMDB lookup failed."), {
          title: "Configure series",
          active: addPath,
          crumb: configureTrail,
          settings: context.settings,
        });
      }
      const rootFolders = context.library.findRootFolders(module);
      const profiles = context.releases.listQualityProfilesByMediaType(module);
      const body = seriesConfigurePage({
        module,
        providerId,
        title: series.name,
        firstAirDate: series.firstAirDate,
        seasons: configureSeasons(series.seasons, (seasonNumber) => seasonNumber !== 0),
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
        title: "Configure series",
        active: addPath,
        crumb: configureTrail,
        settings: context.settings,
      });
    })
    .post(`${addPath}/:providerId/configure`, async ({ request, params }): Promise<Response> => {
      const { providerId } = params;
      const form = await request.formData();
      const titleRaw = form.get("title");
      const monitorRaw = form.get("monitor");
      const rootFolderIdRaw = form.get("rootFolderId");
      const qualityProfileIdRaw = form.get("qualityProfileId");

      if (typeof titleRaw !== "string") {
        return new Response("Invalid request.", { status: 400 });
      }

      const title = titleRaw.trim();
      if (title === "") {
        let series;
        try {
          series = await context.metadata.getSeries(providerId);
        } catch (error) {
          context.logger.error("TMDB series lookup failed", {
            providerId,
            error: error instanceof Error ? error.message : String(error),
          });
          return htmlPage(addErrorPage(module, "TMDB lookup failed."), {
            title: "Configure series",
            active: addPath,
            crumb: configureTrail,
            settings: context.settings,
          });
        }
        const rootFolders = context.library.findRootFolders(module);
        const profiles = context.releases.listQualityProfilesByMediaType(module);
        const body = seriesConfigurePage({
          module,
          providerId,
          title: series.name,
          firstAirDate: series.firstAirDate,
          seasons: configureSeasons(series.seasons, (seasonNumber) => form.has(seasonMonitoredField(seasonNumber))),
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
          title: "Configure series",
          active: addPath,
          crumb: configureTrail,
          settings: context.settings,
        });
      }

      let series;
      try {
        series = await context.metadata.getSeries(providerId);
      } catch (error) {
        context.logger.error("TMDB series lookup failed", {
          providerId,
          error: error instanceof Error ? error.message : String(error),
        });
        return htmlPage(addErrorPage(module, "TMDB lookup failed."), {
          title: "Configure series",
          active: addPath,
          crumb: configureTrail,
          settings: context.settings,
        });
      }

      const year = series.firstAirDate === null ? null : new Date(series.firstAirDate).getUTCFullYear();
      const monitor = monitorRaw === "true";
      const rootFolderId = rootFolderIdRaw === "" || rootFolderIdRaw === null ? null : Number(rootFolderIdRaw);
      const qualityProfileId =
        qualityProfileIdRaw === "" || qualityProfileIdRaw === null ? null : Number(qualityProfileIdRaw);

      // Seasons/episodes (TVDB overlay applied) come from the service builder.
      let built;
      try {
        const seasonMonitored = new Map(
          series.seasons.map(({ seasonNumber }) => [seasonNumber, form.has(seasonMonitoredField(seasonNumber))]),
        );
        built = await service.buildSeriesSeasons(providerId, seasonMonitored);
      } catch (error) {
        context.logger.error("TMDB season lookup failed", {
          providerId,
          error: error instanceof Error ? error.message : String(error),
        });
        return htmlPage(addErrorPage(module, "TMDB lookup failed."), {
          title: "Configure series",
          active: addPath,
          crumb: configureTrail,
          settings: context.settings,
        });
      }
      const { tvdbId, seasons } = built;
      // Asked last, as another library can have taken the series in the meantime.
      const refused = refusedAdd(context, module, providerId);
      if (refused !== null) {
        return refused;
      }
      const itemId = service.addSeries({
        providerId,
        title,
        sortTitle: title,
        year,
        overview: series.overview,
        posterPath: series.posterPath ?? "",
        monitor,
        rootFolderId,
        qualityProfileId,
        tvdbId,
        firstAirDate: series.firstAirDate,
        originalLanguage: series.originalLanguage,
        titles: series.titles,
        seasons,
      });

      if (monitor) {
        // No TV auto-search runs at add time (unlike movies), so say what did
        // not happen instead of a plain success that implies the loop is running.
        return redirectWithFlash(itemPath(module, itemId), {
          type: "info",
          message: `Added "${title}". It is monitored. Open the series and use Search and grab, or Manual search to pick a release.`,
          action: { href: itemPath(module, itemId), label: "Open series" },
        });
      }
      return redirectWithFlash(itemPath(module, itemId), { type: "success", message: `Added "${title}".` });
    })
    .get(`${basePath}/:id`, ({ params, request }): Response => {
      const itemId = Number(params.id);
      const timezone = timezoneOf(context.settings);
      const detail = service.getSeriesDetail(itemId, todayFor(context.settings));
      if (detail === null) {
        return itemNotFound(context, module);
      }
      const searches = lastSearches(context.db, itemId);
      const releases = createWanted({ db: context.db, settings: context.settings });
      const wanted = new Set(
        releases
          .targets(itemId)
          .filter((target) => target.upgradeFrom === null && target.replacement !== true)
          .map((target) => target.episodeId),
      );
      const body = seriesDetailPage({
        lastSearch: searches.item,
        episodeSearches: new Map([...searches.episodes].filter(([episodeId]) => wanted.has(episodeId))),
        blocked: blockedImports(context.downloads, itemId),
        downloads: releases.downloads([itemId]).get(itemId) ?? [],
        clients: context.downloads.listDownloadClients(),
        silent: context.downloadsService.silentClients(),
        episodes: context.library.findEpisodesBySeries(itemId),
        detail,
        error: null,
        clientNames: downloadClientNames(context.downloads, itemId),
        subtitles: hasModulePage(context.settings, "/subtitles"),
        moveTo: moveTargets(context.settings, module),
        timezone,
        versions: versionLines(context, detail.item, detail.mediaFiles),
        replacements: buildReplacementNotices(context, itemId),
        openSeasonId: Number(new URL(request.url).searchParams.get("season")),
      });
      return htmlPage(body, {
        title: detail.item.year === null ? detail.item.title : `${detail.item.title} (${String(detail.item.year)})`,
        active: basePath,
        crumb: { href: basePath, label: longLabel },
        settings: context.settings,
      });
    })
    .post(`${basePath}/:id/refresh`, async ({ params }): Promise<Response> => {
      const itemId = Number(params.id);
      try {
        await service.refreshSeriesMetadata(itemId);
      } catch (error) {
        context.logger.error("series metadata refresh failed", {
          itemId,
          error: error instanceof Error ? error.message : String(error),
        });
        return errorPage(
          { settings: context.settings },
          "Metadata refresh failed",
          "Cevarr could not refresh this series from TMDB. Check the TMDB API key in Settings → Metadata, then try the refresh again.",
          502,
          { href: itemPath(module, itemId), label: "Back to series" },
        );
      }
      return redirectWithFlash(itemPath(module, itemId), {
        type: "success",
        message: "Metadata refreshed.",
      });
    })
    .post(`${basePath}/:id/seasons/:seasonId/monitor`, ({ params }): Response => setSeasonMonitor(params, true))
    .post(`${basePath}/:id/seasons/:seasonId/unmonitor`, ({ params }): Response => setSeasonMonitor(params, false))
    .post(`${basePath}/:id/episodes/:episodeId/monitor`, ({ params }): Response => setEpisodeMonitor(params, true))
    .post(`${basePath}/:id/episodes/:episodeId/unmonitor`, ({ params }): Response => setEpisodeMonitor(params, false))
    .use(searchAndGrabPages(context, module, { scope }))
    .use(itemPages(context, module, { grab: service.grabSeries, scope }))
    .use(versionPages(context, module))
    .use(importPages(context, module))
    .use(linkRoutes(context, module))
    .use(moveRoutes(context, module))
    .use(listRoute(context, module));
}
