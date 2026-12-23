/* eslint-disable import/max-dependencies -- tv routes compose module services */
/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { TvDeps } from "../../core/modules";
import type { Release } from "../../core/indexers/types";
import { registerSnapshot } from "../../core/undo";
import { htmlPage } from "../../ui/layout";
import { errorPage } from "../../ui/routes/responses";
import { asString, escapeHtml } from "../../ui/html";
import { redirectWithFlash } from "../../ui/flash";
import { Elysia, type AnyElysia } from "elysia";
import { redirectTo } from "../../core/errors";
import { defaultTvProfile, rankReleases } from "../../core/releases";
import { createTvService } from "./service";
import {
  seriesNotFoundCard,
  seriesAddPage,
  addErrorPage,
  seriesConfigurePage,
  importFormPage,
  manualSearchPage,
  seriesListPage,
  seriesDetailPage,
  seriesEditPage,
  seriesDeletePage,
} from "./views";

const PAGE_SIZE = 25;

export function tvRoutes(context: TvDeps): AnyElysia {
  const service = createTvService(context);

  return new Elysia()
    .get("/tv", ({ request }): Response => {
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
        const result = service.listSeries({
          filter,
          query,
          limit: PAGE_SIZE,
          offset,
        });
        const body = seriesListPage({
          title: "TV",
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
          title: "TV",
          active: "/tv",
          settings: context.settings,
        });
      } catch (error) {
        context.logger.error("tv library load failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        const body = seriesListPage({
          title: "TV",
          filter,
          query,
          items: [],
          total: 0,
          limit: PAGE_SIZE,
          offset,
          error: "Failed to load library.",
        });
        return htmlPage(body, {
          title: "TV",
          active: "/tv",
          settings: context.settings,
        });
      }
    })
    .get("/tv/add", async ({ request }): Promise<Response> => {
      const url = new URL(request.url);
      const query = url.searchParams.get("query");
      if (query === null || query.trim() === "") {
        return htmlPage(seriesAddPage(context.settings.mask("metadata.tmdbApiKey") ?? "", query), {
          title: "Add series",
          active: "/tv/add",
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
        return htmlPage(addErrorPage("TMDB search failed."), {
          title: "Add series",
          active: "/tv/add",
          settings: context.settings,
        });
      }
      const list = results
        .map((result) =>
          asString(
            <tr>
              <td>
                <strong>{escapeHtml(result.name)}</strong>
                <span class="table__sub">{escapeHtml(result.overview)}</span>
              </td>
              <td>{escapeHtml(result.firstAirDate ?? "—")}</td>
              <td class="table__num">
                <a
                  href={`/tv/add/${result.id}/configure`}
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
            <h2 class="card__title">Add series — results for &quot;{escapeHtml(query)}&quot;</h2>
            <span class="section-head__meta">{String(results.length)} matches</span>
          </div>
          {list === "" ? (
            <div class="empty">
              <p class="empty__code">NO MATCH</p>
              <h3 class="empty__title">Nothing found</h3>
              <p class="empty__text">
                TMDB returned no series for &quot;{escapeHtml(query)}&quot;. Try the original title
                or a shorter query.
              </p>
              <a class="button button--primary" href="/tv/add">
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
            <a href="/tv/add">New search</a>
          </p>
        </article>,
      );
      return htmlPage(body, {
        title: "Add series",
        active: "/tv/add",
        settings: context.settings,
      });
    })
    .post("/tv/add", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const query = form.get("query");
      const providerId = form.get("providerId");
      if (typeof query !== "string" || typeof providerId !== "string") {
        return new Response("Invalid request.", { status: 400 });
      }
      return new Response(null, {
        status: 303,
        headers: { Location: `/tv/add/${providerId}/configure` },
      });
    })
    .get("/tv/add/:providerId/configure", async ({ params }): Promise<Response> => {
      const { providerId } = params;
      let series;
      try {
        series = await context.metadata.getSeries(providerId);
      } catch (error) {
        context.logger.error("TMDB series lookup failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        return htmlPage(addErrorPage("TMDB lookup failed."), {
          title: "Configure series",
          active: "/tv/add",
          settings: context.settings,
        });
      }
      const rootFolders = context.library.findRootFolders("tv");
      const profiles = context.releases.listQualityProfilesByMediaType("tv");
      const body = seriesConfigurePage({
        providerId,
        title: series.name,
        firstAirDate: series.firstAirDate,
        seasons: series.seasons.map((season) => ({
          seasonNumber: season.seasonNumber,
          title: season.title,
          overview: season.overview,
          posterPath: season.posterPath ?? "",
          monitored: true,
        })),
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
        active: "/tv/add",
        settings: context.settings,
      });
    })
    .post("/tv/add/:providerId/configure", async ({ request, params }): Promise<Response> => {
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
          return htmlPage(addErrorPage("TMDB lookup failed."), {
            title: "Configure series",
            active: "/tv/add",
            settings: context.settings,
          });
        }
        const rootFolders = context.library.findRootFolders("tv");
        const profiles = context.releases.listQualityProfilesByMediaType("tv");
        const body = seriesConfigurePage({
          providerId,
          title: series.name,
          firstAirDate: series.firstAirDate,
          seasons: series.seasons.map((season) => ({
            seasonNumber: season.seasonNumber,
            title: season.title,
            overview: season.overview,
            posterPath: season.posterPath ?? "",
            monitored: true,
          })),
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
          active: "/tv/add",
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
        return htmlPage(addErrorPage("TMDB lookup failed."), {
          title: "Configure series",
          active: "/tv/add",
          settings: context.settings,
        });
      }

      const year =
        series.firstAirDate === null ? null : new Date(series.firstAirDate).getFullYear();
      const monitor = monitorRaw === "true";
      const rootFolderId =
        rootFolderIdRaw === "" || rootFolderIdRaw === null ? null : Number(rootFolderIdRaw);
      const qualityProfileId =
        qualityProfileIdRaw === "" || qualityProfileIdRaw === null
          ? null
          : Number(qualityProfileIdRaw);

      // Seasons/episodes (TVDB overlay applied) come from the service builder.
      let built;
      try {
        built = await service.buildSeriesSeasons(providerId);
      } catch (error) {
        context.logger.error("TMDB season lookup failed", {
          providerId,
          error: error instanceof Error ? error.message : String(error),
        });
        return htmlPage(addErrorPage("TMDB lookup failed."), {
          title: "Configure series",
          active: "/tv/add",
          settings: context.settings,
        });
      }
      const { tvdbId, seasons } = built;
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
        seasons,
      });

      if (monitor) {
        // No TV auto-search runs at add time (unlike movies): searching is
        // per-episode via Manual search, so say what did not happen instead
        // of a plain success that implies the loop is running.
        return redirectWithFlash(`/tv/${itemId}`, {
          type: "info",
          message: `Added "${title}". It is monitored — open the series and use Manual search to grab episodes.`,
          action: { href: `/tv/${itemId}`, label: "Open series" },
        });
      }
      const response = redirectTo(`/tv/${itemId}`);
      response.headers.append(
        "Set-Cookie",
        `cevarr_flash=${encodeURIComponent(JSON.stringify({ type: "success", message: `Added "${title}".` }))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5`,
      );
      return response;
    })
    .get("/tv/:id", ({ params }): Response => {
      const itemId = Number(params.id);
      const detail = service.getSeriesDetail(itemId);
      if (detail === null) {
        return htmlPage(seriesNotFoundCard(itemId), {
          title: "TV",
          active: "/tv",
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
      const body = seriesDetailPage({
        detail: { ...detail, item: { ...detail.item, status: derivedStatus } },
        error: null,
        clientNames,
      });
      return htmlPage(body, {
        title: detail.item.title,
        active: "/tv",
        settings: context.settings,
      });
    })
    .post("/tv/:id/refresh", async ({ params }): Promise<Response> => {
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
          { href: `/tv/${String(itemId)}`, label: "Back to series" },
        );
      }
      const response = redirectTo(`/tv/${itemId}`);
      response.headers.append(
        "Set-Cookie",
        `cevarr_flash=${encodeURIComponent(JSON.stringify({ type: "success", message: "Metadata refreshed." }))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5`,
      );
      return response;
    })
    .get("/tv/:id/edit", ({ params }): Response => {
      const itemId = Number(params.id);
      const detail = service.getSeriesDetail(itemId);
      if (detail === null) {
        return htmlPage(seriesNotFoundCard(itemId), {
          title: "TV",
          active: "/tv",
          settings: context.settings,
        });
      }
      const rootFolders = context.library.findRootFolders("tv");
      const profiles = context.releases.listQualityProfilesByMediaType("tv");
      const body = seriesEditPage({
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
        title: "Edit series",
        active: "/tv",
        settings: context.settings,
      });
    })
    .post("/tv/:id/edit", async ({ request, params }): Promise<Response> => {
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

      const detail = service.getSeriesDetail(itemId);
      if (detail === null) {
        return htmlPage(seriesNotFoundCard(itemId), {
          title: "TV",
          active: "/tv",
          settings: context.settings,
        });
      }

      service.updateSeries({
        itemId,
        monitor,
        rootFolderId: Number.isNaN(rootFolderId) ? null : rootFolderId,
        qualityProfileId: Number.isNaN(qualityProfileId) ? null : qualityProfileId,
      });

      const response = redirectTo(`/tv/${itemId}`);
      response.headers.append(
        "Set-Cookie",
        `cevarr_flash=${encodeURIComponent(JSON.stringify({ type: "success", message: `Updated "${detail.item.title}".` }))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5`,
      );
      return response;
    })
    .get("/tv/:id/delete", ({ params }): Response => {
      const itemId = Number(params.id);
      const detail = service.getSeriesDetail(itemId);
      if (detail === null) {
        return htmlPage(seriesNotFoundCard(itemId), {
          title: "TV",
          active: "/tv",
          settings: context.settings,
        });
      }
      const body = seriesDeletePage({
        itemId,
        itemTitle: detail.item.title,
        error: null,
      });
      return htmlPage(body, {
        title: "Delete series",
        active: "/tv",
        settings: context.settings,
      });
    })
    .post("/tv/:id/delete", async ({ request, params }): Promise<Response> => {
      const itemId = Number(params.id);
      const form = await request.formData();
      const deleteFilesRaw = form.get("deleteFiles");
      const deleteFiles = deleteFilesRaw === "on";

      const detail = service.getSeriesDetail(itemId);
      if (detail === null) {
        return htmlPage(seriesNotFoundCard(itemId), {
          title: "TV",
          active: "/tv",
          settings: context.settings,
        });
      }

      const itemRow = context.library.findItemById(itemId);
      const seasonRows = context.library.findSeasonsBySeries(itemId);
      const episodeRows = context.library.findEpisodesBySeries(itemId);
      const token =
        itemRow !== null && !deleteFiles
          ? registerSnapshot({
              kind: "item",
              module: "tv",
              item: itemRow,
              movie: null,
              series: detail.series,
              seasons: seasonRows.map((season) => ({
                seasonNumber: season.seasonNumber,
                title: season.title,
                overview: season.overview,
                posterPath: season.posterPath,
                monitored: season.monitored,
                episodes: episodeRows
                  .filter((episode) => episode.seasonId === season.id)
                  .map((episode) => ({
                    episodeNumber: episode.episodeNumber,
                    absoluteNumber: episode.absoluteNumber,
                    title: episode.title,
                    airDate: episode.airDate,
                    overview: episode.overview,
                    stillPath: episode.stillPath,
                    monitored: episode.monitored,
                    tvdbSeasonNumber: episode.tvdbSeasonNumber,
                    tvdbEpisodeNumber: episode.tvdbEpisodeNumber,
                    tvdbEpisodeId: episode.tvdbEpisodeId,
                  })),
              })),
            })
          : undefined;

      const removed = await service.deleteSeries({ itemId, deleteFiles });
      if (!removed) {
        return htmlPage(
          asString(
            <article class="card">
              <h2 class="card__title">Delete series</h2>
              <p class="form__error">Item {String(itemId)} could not be deleted.</p>
              <a href="/tv" class="button">
                Back
              </a>
            </article>,
          ),
          { title: "TV", active: "/tv", settings: context.settings },
        );
      }

      return redirectWithFlash("/tv", {
        type: "success",
        message: `Deleted "${detail.item.title}".`,
        ...(token === undefined
          ? {}
          : { action: { href: `/undo/${token}`, label: "Undo", method: "post" as const } }),
      });
    })
    .post("/tv/:id/monitor", async ({ request, params }): Promise<Response> => {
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
      const token = registerSnapshot({ kind: "monitor", module: "tv", previous });
      return redirectWithFlash("/tv", {
        type: "success",
        message: monitor
          ? `Monitoring enabled for ${count} series.`
          : `Monitoring disabled for ${count} series.`,
        action: { href: `/undo/${token}`, label: "Undo", method: "post" },
      });
    })
    .post("/tv/:id/seasons/:seasonId/monitor", ({ params }): Response => {
      const seasonId = Number(params.seasonId);
      const monitored = true;
      service.toggleSeasonMonitor(seasonId, monitored);
      const response = redirectTo(`/tv/${params.id}`);
      response.headers.append(
        "Set-Cookie",
        `cevarr_flash=${encodeURIComponent(JSON.stringify({ type: "success", message: "Season monitoring enabled." }))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5`,
      );
      return response;
    })
    .post("/tv/:id/seasons/:seasonId/unmonitor", ({ params }): Response => {
      const seasonId = Number(params.seasonId);
      service.toggleSeasonMonitor(seasonId, false);
      const response = redirectTo(`/tv/${params.id}`);
      response.headers.append(
        "Set-Cookie",
        `cevarr_flash=${encodeURIComponent(JSON.stringify({ type: "success", message: "Season monitoring disabled." }))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5`,
      );
      return response;
    })
    .post("/tv/:id/episodes/:episodeId/monitor", ({ params }): Response => {
      const episodeId = Number(params.episodeId);
      service.toggleEpisodeMonitor(episodeId, true);
      const response = redirectTo(`/tv/${params.id}`);
      response.headers.append(
        "Set-Cookie",
        `cevarr_flash=${encodeURIComponent(JSON.stringify({ type: "success", message: "Episode monitoring enabled." }))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5`,
      );
      return response;
    })
    .post("/tv/:id/episodes/:episodeId/unmonitor", ({ params }): Response => {
      const episodeId = Number(params.episodeId);
      service.toggleEpisodeMonitor(episodeId, false);
      const response = redirectTo(`/tv/${params.id}`);
      response.headers.append(
        "Set-Cookie",
        `cevarr_flash=${encodeURIComponent(JSON.stringify({ type: "success", message: "Episode monitoring disabled." }))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5`,
      );
      return response;
    })
    .get("/tv/:id/search", async ({ request, params }): Promise<Response> => {
      const itemId = Number(params.id);
      const item = context.library.findItemById(itemId);
      if (item === null) {
        return htmlPage(
          asString(
            <article class="card">
              <h2 class="card__title">TV item not found</h2>
              <p class="form__error">Item {String(itemId)} does not exist.</p>
              <a href="/tv" class="button">
                Back
              </a>
            </article>,
          ),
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
        searched = await context.indexers.search({
          query: query.trim(),
          mediaType: "tv",
        });
      } catch (searchError) {
        context.logger.error("tv manual search failed", {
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
        { title: "Manual search", active: "/tv", settings: context.settings },
      );
    })
    .post("/tv/grab", async ({ request, set }): Promise<Response> => {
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
      const item = context.library.findItemById(itemId);
      if (item === null) {
        return new Response(`Item ${itemId} not found.`, { status: 404 });
      }

      try {
        await service.grabSeries({ itemId, releaseTitle: title, link, indexerId });
      } catch (error) {
        context.logger.error("tv series grab failed", {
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
        if (
          error instanceof Error &&
          (error.message === "No default download client configured." ||
            error.message.startsWith("No download client configured") ||
            error.message.startsWith("Download client"))
        ) {
          return errorPage(
            { settings: context.settings },
            "No download client ready",
            "No download client is configured for grabs. Add a download client and mark it as the default in Settings → Download clients, then grab the release again.",
            400,
            { href: "/settings?section=download-clients", label: "Configure download clients" },
          );
        }
        return errorPage(
          { settings: context.settings },
          "Could not send to download client",
          `Cevarr could not hand "${title}" to your download client. Check that the client is reachable in Settings → Download clients, then try the grab again.`,
          502,
          { href: `/tv/${String(itemId)}/search`, label: "Back to manual search" },
        );
      }

      set.status = 200;
      return new Response(
        asString(
          <article class="card">
            <h2 class="card__title">Grabbed</h2>
            <p class="text-muted">Sent &quot;{escapeHtml(title)}&quot; to the download client.</p>
            <a href={`/tv/${String(itemId)}/search`} class="button">
              Back
            </a>
          </article>,
        ),
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
      );
    })
    .get("/tv/:id/import", ({ params }): Response => {
      const itemId = Number(params.id);
      const item = context.library.findItemById(itemId);
      if (item === null) {
        return htmlPage(
          asString(
            <article class="card">
              <h2 class="card__title">TV item not found</h2>
              <p class="form__error">Item {String(itemId)} does not exist.</p>
              <a href="/tv" class="button">
                Back
              </a>
            </article>,
          ),
          { title: "TV", active: "/tv", settings: context.settings },
        );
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
          `cevarr_flash=${encodeURIComponent(JSON.stringify({ type: "success", message: `Imported "${item.title}".` }))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5`,
        );
        return response;
      } catch (error) {
        context.logger.error("tv import failed", {
          itemId,
          error: error instanceof Error ? error.message : String(error),
        });
        const downloads = context.downloads.listDownloads({ itemId, status: "completed" });
        const body = `${importFormPage({
          itemId,
          itemTitle: item.title,
          module: "tv",
          downloads,
          error: "Import failed. Check the download client and source path, then try again.",
        })}${asString(
          <a href={`/tv/${String(itemId)}/import`} class="button">
            Try again
          </a>,
        )}`;
        return htmlPage(body, { title: "Import", active: "/tv", settings: context.settings });
      }
    });
}
