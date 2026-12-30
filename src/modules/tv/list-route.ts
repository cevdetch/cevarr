import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import { libraryFor } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import { libraryFilter, listLibrary } from "../../core/library/listing";
import { posterHref } from "../../core/metadata/posters";
import type { TvDeps } from "../../core/modules";
import { htmlPage } from "../../ui/layout";
import { listView, rememberView } from "../../ui/list-view";
import { furtherVersionNames } from "../../ui/versions-card";
import { seriesListPage } from "./views";

/** Fills whole rows of the grid at most widths. */
const PAGE_SIZE = 24;

/** The list of a library of series. */
export function listRoute(context: TvDeps, module: LibraryModule): AnyElysia {
  const { basePath, longLabel } = libraryFor(module);
  return new Elysia().get(basePath, ({ request }): Response => {
    const url = new URL(request.url);
    const filter = libraryFilter(url.searchParams.get("filter"));
    const query = url.searchParams.get("query") ?? null;
    const offsetRaw = url.searchParams.get("offset");
    const offset = offsetRaw === null ? 0 : Math.max(0, Number(offsetRaw) || 0);
    const listed = {
      module,
      title: longLabel,
      view: listView(request),
      filter,
      query,
      limit: PAGE_SIZE,
      offset,
    };

    try {
      const result = listLibrary(context.db, context.settings, {
        module,
        filter,
        query,
        limit: PAGE_SIZE,
        offset,
      });
      const versions = furtherVersionNames(
        context.db,
        result.items.map(({ id }) => id),
      );
      const body = seriesListPage({
        ...listed,
        items: result.items.map((item) => ({
          versions: versions.get(item.id),
          picture: posterHref(item.posterPath, "w342"),
          missing: item.missing,
          id: item.id,
          title: item.title,
          year: item.year,
          status: item.status,
          failed: item.failed,
          stopped: item.stopped,
          monitor: item.monitor,
          quality: item.quality,
          mediaFileId: item.mediaFileId,
        })),
        total: result.total,
        librarySize: result.size,
        error: null,
        clients: context.downloads.listDownloadClients(),
        selected: url.searchParams.getAll("selected"),
      });
      return rememberView(
        htmlPage(body, {
          title: longLabel,
          active: basePath,
          settings: context.settings,
        }),
        request,
      );
    } catch (error) {
      context.logger.error("tv library load failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      const body = seriesListPage({
        ...listed,
        items: [],
        total: 0,
        librarySize: 0,
        error: "Failed to load library.",
      });
      return htmlPage(body, {
        title: longLabel,
        active: basePath,
        settings: context.settings,
      });
    }
  });
}
