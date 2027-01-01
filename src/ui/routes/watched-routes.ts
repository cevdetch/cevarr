/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { Database } from "bun:sqlite";
import type { AnyElysia, Elysia } from "elysia";
import { readCoreSettings } from "../../core/core-settings";
import { activeLibraries, libraryFor } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import type { Logger } from "../../core/logging";
import type { MediaServer } from "../../core/media-servers/servers";
import type { ModuleManifest, PublishEvent } from "../../core/modules";
import type { SearchAndGrabDeps } from "../../core/search-and-grab";
import type { SettingsService } from "../../core/settings";
import { keepWatchedEntry, listKeptWatched, parseWatchedEntryKey, unkeepWatchedEntry } from "../../core/watched/kept";
import {
  enabledWatchedServers,
  MAX_WATCHED_MIN_AGE_DAYS,
  parseWatchedMinAgeDays,
  WATCHED_MIN_AGE_KEY,
} from "../../core/watched/settings";
import { listWatchedTitles } from "../../core/watched/watched-titles";
import { redirectWithFlash, unkeepWatchedAction } from "../flash";
import { countOf } from "../html";
import { registerWatchedEnabled } from "../layout";
import { errorPage, formValue, page } from "./responses";
import { keptWatchedPage, normalizeWatchedView, watchedTitlesPage } from "./watched";
import { withWatchedDeleteRoutes } from "./watched-delete-routes";

export interface WatchedRoutesDeps {
  readonly db: Database;
  readonly logger?: Logger;
  readonly settings: SettingsService;
  readonly modules?: readonly ModuleManifest[];
  readonly mediaServers?: readonly MediaServer[];
  readonly search?: SearchAndGrabDeps;
  readonly publish?: PublishEvent;
  readonly nowMs?: () => number;
}

const OFF_MESSAGE = "Watched suggestions are off. Turn them on for a media server first.";

function unkeepRedirect(
  db: Database,
  activeModules: readonly LibraryModule[],
  options: { readonly key: string; readonly toKept: boolean },
): Response {
  const removed = unkeepWatchedEntry(db, options.key);
  const back = options.toKept && listKeptWatched(db, activeModules).length > 0 ? "/watched?view=kept" : "/watched";
  return removed === null
    ? redirectWithFlash(back, { type: "info", message: "That title was already shown again." })
    : redirectWithFlash(back, { type: "success", message: `"${removed.label}" can appear on the watched list again.` });
}

async function handleDaysPost(deps: WatchedRoutesDeps, request: Request, isOn: () => boolean): Promise<Response> {
  if (!isOn()) {
    return errorPage(deps, "Watched", OFF_MESSAGE, 404);
  }
  const form = await request.formData();
  if (!isOn()) {
    return errorPage(deps, "Watched", OFF_MESSAGE, 404);
  }
  const days = parseWatchedMinAgeDays(formValue(form, "minAgeDays"));
  if (days === null) {
    return redirectWithFlash("/watched", {
      type: "error",
      message: `Enter a whole number of days between 0 and ${String(MAX_WATCHED_MIN_AGE_DAYS)}.`,
    });
  }
  deps.settings.set(WATCHED_MIN_AGE_KEY, String(days));
  const waitLabel = days === 0 ? "right away" : `after ${countOf(days, "day", "days")}`;
  return redirectWithFlash("/watched", { type: "success", message: `Watched titles now appear ${waitLabel}.` });
}

async function handleKeepPost(
  deps: WatchedRoutesDeps,
  request: Request,
  context: { readonly isOn: () => boolean; readonly activeModules: readonly LibraryModule[] },
): Promise<Response> {
  if (!context.isOn()) {
    return errorPage(deps, "Watched", OFF_MESSAGE, 404);
  }
  const form = await request.formData();
  if (!context.isOn()) {
    return errorPage(deps, "Watched", OFF_MESSAGE, 404);
  }
  const target = parseWatchedEntryKey(formValue(form, "key"));
  const kept = target === null ? null : keepWatchedEntry(deps.db, target, context.activeModules);
  if (kept === null) {
    return redirectWithFlash("/watched", { type: "info", message: "That title is no longer in the library." });
  }
  return redirectWithFlash("/watched", {
    type: "success",
    message: `Kept "${kept.label}". It is hidden under Kept until you show it again.`,
    ...unkeepWatchedAction(kept.key),
  });
}

export function withWatchedRoutes(app: AnyElysia, deps: WatchedRoutesDeps): AnyElysia {
  const { db, settings } = deps;
  const activeModules = activeLibraries(deps.modules);
  const videoModules = activeModules.filter((module) => libraryFor(module).media === "video");
  const servers = deps.mediaServers ?? [];
  const isOn = (): boolean => enabledWatchedServers(settings, servers, activeModules).length > 0;
  registerWatchedEnabled(settings, isOn);

  const routes = (app as Elysia)
    .get("/watched", async ({ request }): Promise<Response> => {
      if (!isOn()) {
        return errorPage(deps, "Watched", OFF_MESSAGE, 404);
      }
      const nowMs = deps.nowMs?.() ?? Date.now();
      const { timezone } = readCoreSettings(settings);
      const view = normalizeWatchedView(new URL(request.url).searchParams.get("view"));
      const keptList = listKeptWatched(db, activeModules);
      if (view === "kept") {
        return page(
          deps,
          keptWatchedPage({ keptList, timezone, nowMs }),
          "Watched",
          "/watched",
          200,
          "Titles hidden from watched suggestions",
        );
      }
      const report = await listWatchedTitles({ db, settings, mediaServers: servers, activeModules, nowMs });
      return page(
        deps,
        watchedTitlesPage({ report, keptCount: keptList.length, timezone, nowMs }),
        "Watched",
        "/watched",
        200,
        "Watched titles that can be cleared for space",
      );
    })
    .post("/watched/days", async ({ request }): Promise<Response> => {
      const response = await handleDaysPost(deps, request, isOn);
      return response;
    })
    .post("/watched/keep", async ({ request }): Promise<Response> => {
      const response = await handleKeepPost(deps, request, { isOn, activeModules });
      return response;
    })
    .post("/watched/unkeep", async ({ request }): Promise<Response> => {
      if (!isOn()) {
        return errorPage(deps, "Watched", OFF_MESSAGE, 404);
      }
      const form = await request.formData();
      if (!isOn()) {
        return errorPage(deps, "Watched", OFF_MESSAGE, 404);
      }
      return unkeepRedirect(db, activeModules, { key: formValue(form, "key") ?? "", toKept: true });
    })
    .post("/watched/unkeep/:key", ({ params }): Response => {
      if (!isOn()) {
        return errorPage(deps, "Watched", OFF_MESSAGE, 404);
      }
      return unkeepRedirect(db, activeModules, { key: params.key, toKept: false });
    });

  return withWatchedDeleteRoutes(routes, deps, { isOn, offMessage: OFF_MESSAGE, videoModules });
}
