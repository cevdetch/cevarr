import type { AnyElysia, Elysia } from "elysia";
import type { Database } from "bun:sqlite";
import type { SettingsService } from "../../core/settings";
import { withStatus } from "../../core/library/listing";
import type { ListedItem } from "../../core/library/listing";
import { createLibraryRepository } from "../../core/library/repository";
import { moduleHref } from "../html";
import { page } from "./responses";
import { searchPage } from "./search";
import { isLibraryModule, LIBRARY_MODULES, libraryFor } from "../../core/libraries";

export interface SearchRoutesDeps {
  readonly db: Database;
  readonly settings: SettingsService;
}

export function withSearchRoutes(app: AnyElysia, deps: SearchRoutesDeps): AnyElysia {
  const routes = app as Elysia;
  return routes
    .get("/search", ({ request }): Response => {
      const url = new URL(request.url);
      const query = url.searchParams.get("q") ?? "";
      const trimmed = query.trim();
      let results: readonly ListedItem[] = [];
      if (trimmed.length >= 2) {
        const library = createLibraryRepository(deps.db);
        const found = LIBRARY_MODULES.flatMap(
          (module) => library.findItems({ module, query: trimmed, limit: 50, offset: 0 }).items,
        );
        results = withStatus(deps.db, deps.settings, found);
      }
      return page(
        deps,
        searchPage({ query, results }),
        "Search",
        "/search",
        200,
        "Find a title in the library",
      );
    })
    .get("/api/search", ({ request }): Response => {
      const url = new URL(request.url);
      const query = (url.searchParams.get("q") ?? "").trim();
      if (query.length < 2) {
        return Response.json({ results: [] }, { headers: { "cache-control": "no-store" } });
      }
      const library = createLibraryRepository(deps.db);
      const items = LIBRARY_MODULES.flatMap(
        (module) => library.findItems({ module, query, limit: 10, offset: 0 }).items,
      ).slice(0, 10);
      return Response.json(
        {
          results: items.map((item) => ({
            id: item.id,
            title: item.title,
            year: item.year,
            module: isLibraryModule(item.module) ? libraryFor(item.module).shortLabel : "Movie",
            href: moduleHref(item.module, item.id) ?? "/",
          })),
        },
        { headers: { "cache-control": "no-store" } },
      );
    });
}
