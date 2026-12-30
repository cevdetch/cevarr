import type { AnyElysia, Elysia } from "elysia";
import { createAccessKey, isAccessKey, removeAccessKey } from "../../core/auth/access-keys";
import { requestOrigin } from "../../core/auth/sessions";
import { redirectWithFlash } from "../flash";
import { errorPage, page } from "./responses";
import { settingsPage } from "./settings";
import type { SettingsRoutesDeps } from "./settings-routes";

const SECTION_PATH = "/settings?section=access";

function unknownKey(deps: SettingsRoutesDeps): Response {
  return errorPage(
    deps,
    "Page not found",
    "There is no such key.",
    404,
    { href: SECTION_PATH, label: "API and calendar" },
    "/settings",
  );
}

/** Answers with the page itself: a redirect would have to carry the key in a cookie or an address. */
function makeKey(deps: SettingsRoutesDeps, name: string, request: Request): Response {
  if (!isAccessKey(name)) {
    return unknownKey(deps);
  }
  const key = createAccessKey(deps.settings, name);
  deps.logger.info("access key made", { name });
  const body = settingsPage({
    section: "access",
    settings: deps.settings,
    modules: deps.modules,
    db: deps.db,
    logger: deps.logger,
    silent: deps.downloadsService.silentClients(),
    newKey: { name, key, origin: requestOrigin(request) },
  });
  return page(deps, body, "Settings", "/settings", 200, "Wiring, sources and standards");
}

/** Makes and takes back the keys other programs read Cevarr with. */
export function withAccessRoutes(app: AnyElysia, deps: SettingsRoutesDeps): AnyElysia {
  return (app as Elysia)
    .post("/settings/access/:name", ({ params, request }): Response => makeKey(deps, params.name, request))
    .post("/settings/access/:name/remove", ({ params }): Response => {
      if (!isAccessKey(params.name)) {
        return unknownKey(deps);
      }
      removeAccessKey(deps.settings, params.name);
      deps.logger.info("access key removed", { name: params.name });
      return redirectWithFlash(SECTION_PATH, {
        type: "success",
        message: params.name === "api" ? "The API key is off." : "The calendar address is off.",
      });
    });
}
