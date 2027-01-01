/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { Database } from "bun:sqlite";
import type { AnyElysia, Elysia } from "elysia";
import { readCoreSettings } from "../../core/core-settings";
import { activeLibraries } from "../../core/libraries";
import type { MediaServer } from "../../core/media-servers/servers";
import type { ModuleManifest } from "../../core/modules";
import type { SettingsService } from "../../core/settings";
import {
  enabledWatchedServers,
  MAX_WATCHED_MIN_AGE_DAYS,
  parseWatchedMinAgeDays,
  WATCHED_MIN_AGE_KEY,
} from "../../core/watched/settings";
import { listWatchedTitles } from "../../core/watched/watched-titles";
import { redirectWithFlash } from "../flash";
import { countOf } from "../html";
import { registerWatchedEnabled } from "../layout";
import { errorPage, formValue, page } from "./responses";
import { watchedTitlesPage } from "./watched";

export interface WatchedRoutesDeps {
  readonly db: Database;
  readonly settings: SettingsService;
  readonly modules?: readonly ModuleManifest[];
  readonly mediaServers?: readonly MediaServer[];
  readonly nowMs?: () => number;
}

const OFF_MESSAGE = "Watched suggestions are off. Turn them on for a media server first.";

export function withWatchedRoutes(app: AnyElysia, deps: WatchedRoutesDeps): AnyElysia {
  const { db, settings } = deps;
  const activeModules = activeLibraries(deps.modules);
  const servers = deps.mediaServers ?? [];
  const isOn = (): boolean => enabledWatchedServers(settings, servers, activeModules).length > 0;
  registerWatchedEnabled(settings, isOn);

  const routes = app as Elysia;
  return routes
    .get("/watched", async (): Promise<Response> => {
      if (!isOn()) {
        return errorPage(deps, "Watched", OFF_MESSAGE, 404);
      }
      const nowMs = deps.nowMs?.() ?? Date.now();
      const report = await listWatchedTitles({
        db,
        settings,
        mediaServers: servers,
        activeModules,
        nowMs,
      });
      const { timezone } = readCoreSettings(settings);
      return page(
        deps,
        watchedTitlesPage({ report, timezone, nowMs }),
        "Watched",
        "/watched",
        200,
        "Watched titles that can be cleared for space",
      );
    })
    .post("/watched/days", async ({ request }): Promise<Response> => {
      if (!isOn()) {
        return errorPage(deps, "Watched", OFF_MESSAGE, 404);
      }
      const form = await request.formData();
      // Re-check after awaiting the body so toggling off concurrently cannot write settings.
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
      settings.set(WATCHED_MIN_AGE_KEY, String(days));
      const waitLabel = days === 0 ? "right away" : `after ${countOf(days, "day", "days")}`;
      return redirectWithFlash("/watched", {
        type: "success",
        message: `Watched titles now appear ${waitLabel}.`,
      });
    });
}
