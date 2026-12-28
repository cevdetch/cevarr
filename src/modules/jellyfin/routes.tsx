/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import { parseBaseUrl } from "../../core/base-url";
import { readCoreSettings } from "../../core/core-settings";
import type { ActionResult, MediaServerService } from "../../core/media-servers/service";
import type { ModuleContext } from "../../core/modules";
import { redirectWithFlash } from "../../ui/flash";
import { formValue, page } from "../../ui/routes/responses";
import { isApiKey, SETTING_KEYS } from "./settings";
import { jellyfinPage } from "./views";

function report({ ok, message }: ActionResult): Response {
  return redirectWithFlash("/jellyfin", { type: ok ? "success" : "error", message });
}

export function jellyfinRoutes(
  { settings }: Pick<ModuleContext, "settings">,
  service: MediaServerService,
): AnyElysia {
  return new Elysia()
    .get("/jellyfin", (): Response => {
      const body = jellyfinPage({
        status: service.status(),
        baseUrl: settings.get(SETTING_KEYS.baseUrl) ?? "",
        maskedApiKey: settings.mask(SETTING_KEYS.apiKey) ?? null,
        timezone: readCoreSettings(settings).timezone,
      });
      return page(
        { settings },
        body,
        "Jellyfin",
        "/jellyfin",
        200,
        "Keeps your media server up to date",
      );
    })
    .post("/jellyfin", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const address = formValue(form, "baseUrl")?.trim() ?? "";
      const apiKey = formValue(form, "apiKey")?.trim() ?? "";
      const baseUrl = address === "" ? "" : parseBaseUrl(address);
      if (baseUrl === null) {
        return report({
          ok: false,
          message: "Not saved. The address must look like http://jellyfin:8096.",
        });
      }
      if (apiKey !== "" && !isApiKey(apiKey)) {
        return report({ ok: false, message: "Not saved. That is not a Jellyfin API key." });
      }
      settings.set(SETTING_KEYS.baseUrl, baseUrl);
      if (apiKey !== "") {
        settings.set(SETTING_KEYS.apiKey, apiKey);
      }
      return report(await service.connect());
    })
    .post("/jellyfin/refresh", async (): Promise<Response> => report(await service.scanAll()));
}
