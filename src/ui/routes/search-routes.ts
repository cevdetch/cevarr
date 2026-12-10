import type { Elysia, AnyElysia } from "elysia";
import type { Database } from "bun:sqlite";
import type { SettingsService } from "../../core/settings";
import { createLibraryRepository, type ItemSummary } from "../../core/library/repository";
import { moduleHref } from "../html";
import { page } from "./responses";
import { searchPage } from "./search";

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
      let results: readonly ItemSummary[] = [];
      if (trimmed.length >= 2) {
        const library = createLibraryRepository(deps.db);
        results = [
          ...library.findItems({ module: "tv", query: trimmed, limit: 50, offset: 0 }).items,
          ...library.findItems({ module: "movies", query: trimmed, limit: 50, offset: 0 }).items,
        ];
      }
      return page(
        deps,
        searchPage({ query, results }),
        "Search",
        "/search",
        200,
        "Find a frame in the library",
      );
    })
    .get("/api/search", ({ request }): Response => {
      const url = new URL(request.url);
      const query = (url.searchParams.get("q") ?? "").trim();
      if (query.length < 2) {
        return Response.json({ results: [] }, { headers: { "cache-control": "no-store" } });
      }
      const library = createLibraryRepository(deps.db);
      const items = [
        ...library.findItems({ module: "tv", query, limit: 10, offset: 0 }).items,
        ...library.findItems({ module: "movies", query, limit: 10, offset: 0 }).items,
      ].slice(0, 10);
      return Response.json(
        {
          results: items.map((item) => ({
            id: item.id,
            title: item.title,
            year: item.year,
            module: item.module === "tv" ? "TV" : "Film",
            href: moduleHref(item.module, item.id) ?? "/",
          })),
        },
        { headers: { "cache-control": "no-store" } },
      );
    });
}
