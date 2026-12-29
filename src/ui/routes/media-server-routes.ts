/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import { parseBaseUrl } from "../../core/base-url";
import { composeStarts } from "../../core/compose";
import { readCoreSettings } from "../../core/core-settings";
import { redirectTo } from "../../core/errors";
import type { ActionResult } from "../../core/media-servers/service";
import type { MediaServer } from "../../core/media-servers/servers";
import { FORMER_MODULE_IDS, mediaServerKeys } from "../../core/media-servers/settings";
import type { SettingsService } from "../../core/settings";
import { redirectWithFlash } from "../flash";
import { createSignIns } from "./media-server-sign-in";
import { mediaServersPage } from "./media-servers";
import { errorPage, formValue, page } from "./responses";

const PAGE = "/media-servers";

function report({ ok, message }: ActionResult): Response {
  return redirectWithFlash(PAGE, { type: ok ? "success" : "error", message });
}

async function save(
  settings: SettingsService,
  { adapter, service }: MediaServer,
  request: Request,
): Promise<ActionResult> {
  const { id, name, exampleAddress, isApiKey } = adapter;
  const form = await request.formData();
  const address = formValue(form, "baseUrl")?.trim() ?? "";
  const apiKey = formValue(form, "apiKey")?.trim() ?? "";
  const baseUrl = address === "" ? "" : parseBaseUrl(address);
  if (baseUrl === null) {
    return { ok: false, message: `Not saved. The address must look like ${exampleAddress}.` };
  }
  if (apiKey !== "" && !isApiKey(apiKey)) {
    return { ok: false, message: `Not saved. That is not an API key of ${name}.` };
  }
  const keys = mediaServerKeys(id);
  settings.set(keys.baseUrl, baseUrl);
  if (apiKey !== "") {
    settings.set(keys.apiKey, apiKey);
  }
  return service.switchOn(true);
}

export function mediaServerRoutes(
  deps: {
    readonly settings: SettingsService;
    /** What the Compose file was told to start; null without it. */
    readonly composeProfiles?: readonly string[] | null;
  },
  servers: readonly MediaServer[],
): AnyElysia {
  const { settings } = deps;
  const signIns = createSignIns(deps);

  function find(serverId: string): MediaServer | undefined {
    return servers.find(({ adapter }) => adapter.id === serverId);
  }

  function unknown(): Response {
    return errorPage(deps, "Media servers", "There is no such media server.", 404);
  }

  const app = new Elysia()
    .get(PAGE, (): Response => {
      const body = mediaServersPage({
        servers,
        formFor: (serverId) => {
          const keys = mediaServerKeys(serverId);
          return {
            baseUrl: settings.get(keys.baseUrl) ?? "",
            startedByCompose: composeStarts(deps.composeProfiles ?? [], serverId),
            maskedApiKey: settings.mask(keys.apiKey) ?? null,
          };
        },
        timezone: readCoreSettings(settings).timezone,
      });
      return page(deps, body, "Media servers", PAGE, 200, "Told of new files right away");
    })
    .post(`${PAGE}/:id`, async ({ params, request }): Promise<Response> => {
      const server = find(params.id);
      return server === undefined ? unknown() : report(await save(settings, server, request));
    })
    .post(`${PAGE}/:id/sign-in`, async ({ params, request }): Promise<Response> => {
      const server = find(params.id);
      if (server === undefined) {
        return unknown();
      }
      const begun = await signIns.start(server, request);
      return begun instanceof Response ? begun : report(begun);
    })
    .get(`${PAGE}/:id/signed-in`, async ({ params }): Promise<Response> => {
      const server = find(params.id);
      return server === undefined ? unknown() : report(await signIns.finish(server));
    })
    .post(`${PAGE}/:id/enabled`, async ({ params, request }): Promise<Response> => {
      const server = find(params.id);
      const form = await request.formData();
      const on = formValue(form, "enabled") === "true";
      return server === undefined ? unknown() : report(await server.service.switchOn(on));
    })
    .post(`${PAGE}/:id/test`, async ({ params }): Promise<Response> => {
      const server = find(params.id);
      return server === undefined ? unknown() : report(await server.service.connect());
    })
    .post(`${PAGE}/:id/scan`, async ({ params }): Promise<Response> => {
      const server = find(params.id);
      return server === undefined ? unknown() : report(await server.service.scanAll());
    });
  for (const id of FORMER_MODULE_IDS) {
    app.get(`/${id}`, (): Response => redirectTo(`${PAGE}#${id}`));
  }
  return app;
}
