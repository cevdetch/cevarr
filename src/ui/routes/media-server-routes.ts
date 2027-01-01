/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import { parseBaseUrl } from "../../core/base-url";
import { composeStarts } from "../../core/compose";
import { readCoreSettings } from "../../core/core-settings";
import { redirectTo } from "../../core/errors";
import { activeLibraries } from "../../core/libraries";
import type { ActionResult } from "../../core/media-servers/service";
import type { MediaServer } from "../../core/media-servers/servers";
import { FORMER_MODULE_IDS, mediaServerKeys } from "../../core/media-servers/settings";
import { MediaServerError } from "../../core/media-servers/types";
import type { ModuleManifest } from "../../core/modules";
import type { SettingsService } from "../../core/settings";
import {
  hasVideoLibrary,
  isWatchedServerOn,
  MAX_WATCHED_MIN_AGE_DAYS,
  parseWatchedMinAgeDays,
  setWatchedAccountIds,
  WATCHED_MIN_AGE_KEY,
  watchedAccountIds,
  watchedMinAgeDays,
  watchedServerKeys,
} from "../../core/watched/settings";
import { redirectWithFlash } from "../flash";
import { countOf } from "../html";
import { createSignIns } from "./media-server-sign-in";
import { mediaServersPage } from "./media-servers";
import type { WatchedServerPanel } from "./media-servers";
import { errorPage, formValue, page } from "./responses";

const PAGE = "/media-servers";

function report({ ok, message }: ActionResult, anchor?: string): Response {
  const target = anchor === undefined ? PAGE : `${PAGE}#${anchor}`;
  return redirectWithFlash(target, { type: ok ? "success" : "error", message });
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

async function loadWatchedPanels(
  settings: SettingsService,
  servers: readonly MediaServer[],
  videoActive: boolean,
): Promise<ReadonlyMap<string, WatchedServerPanel>> {
  const panels = new Map<string, WatchedServerPanel>();
  if (!videoActive) {
    return panels;
  }
  const minAgeDays = watchedMinAgeDays(settings);
  await Promise.all(
    servers.map(async ({ adapter, service }) => {
      if (adapter.supportsWatched !== true || !service.status().on) {
        return;
      }
      const enabled = isWatchedServerOn(settings, adapter.id);
      const selectedAccountIds = watchedAccountIds(settings, adapter.id);
      if (!enabled) {
        panels.set(adapter.id, { enabled: false, selectedAccountIds, accounts: [], accountsError: null, minAgeDays });
        return;
      }
      try {
        const accounts = await service.watchedAccounts();
        panels.set(adapter.id, { enabled: true, selectedAccountIds, accounts, accountsError: null, minAgeDays });
      } catch (error) {
        if (!(error instanceof MediaServerError)) {
          throw error;
        }
        panels.set(adapter.id, {
          enabled: true,
          selectedAccountIds,
          accounts: [],
          accountsError: error.message,
          minAgeDays,
        });
      }
    }),
  );
  return panels;
}

async function toggleWatched(
  settings: SettingsService,
  { adapter, service }: MediaServer,
  request: Request,
): Promise<ActionResult> {
  const form = await request.formData();
  const on = formValue(form, "enabled") === "true";
  if (on && !service.status().on) {
    return { ok: false, message: `Enable ${adapter.name} before turning on watched suggestions.` };
  }
  settings.set(watchedServerKeys(adapter.id).enabled, String(on));
  return {
    ok: true,
    message: on
      ? `Watched suggestions are on for ${adapter.name}. Tick whose watching counts below.`
      : `Watched suggestions are off for ${adapter.name}.`,
  };
}

async function saveWatchedSettings(
  settings: SettingsService,
  { adapter, service }: MediaServer,
  request: Request,
): Promise<ActionResult> {
  if (!isWatchedServerOn(settings, adapter.id)) {
    return { ok: false, message: `Turn on watched suggestions for ${adapter.name} first.` };
  }
  const form = await request.formData();
  const minAgeDays = parseWatchedMinAgeDays(formValue(form, "minAgeDays"));
  if (minAgeDays === null) {
    return {
      ok: false,
      message: `Enter a whole number of days between 0 and ${String(MAX_WATCHED_MIN_AGE_DAYS)}.`,
    };
  }
  let accounts: Awaited<ReturnType<MediaServer["service"]["watchedAccounts"]>>;
  try {
    accounts = await service.watchedAccounts();
  } catch (error) {
    if (!(error instanceof MediaServerError)) {
      throw error;
    }
    return { ok: false, message: `Could not verify accounts on ${adapter.name}: ${error.message}` };
  }
  if (!isWatchedServerOn(settings, adapter.id)) {
    return { ok: false, message: `Watched suggestions were turned off for ${adapter.name}. Nothing was saved.` };
  }
  const validIds = new Set(accounts.map(({ id }) => id));
  const chosen = [
    ...new Set(
      form.getAll("accounts").filter((entry): entry is string => typeof entry === "string" && validIds.has(entry)),
    ),
  ];
  setWatchedAccountIds(settings, adapter.id, chosen);
  settings.set(WATCHED_MIN_AGE_KEY, String(minAgeDays));
  if (chosen.length === 0) {
    return { ok: true, message: `Saved. Tick at least one account on ${adapter.name} whose watching counts.` };
  }
  return {
    ok: true,
    message: `Saved watched settings for ${adapter.name} (${countOf(chosen.length, "account", "accounts")}, ${countOf(minAgeDays, "day", "days")}).`,
  };
}

interface MediaServerRoutesDeps {
  readonly settings: SettingsService;
  /** What the Compose file was told to start; null without it. */
  readonly composeProfiles?: readonly string[] | null;
  /** Active modules, used to know whether video libraries are enabled. */
  readonly modules?: readonly ModuleManifest[];
}

async function renderMediaServersPage(
  deps: MediaServerRoutesDeps,
  servers: readonly MediaServer[],
  videoActive: boolean,
): Promise<Response> {
  const { settings } = deps;
  const watchedPanels = await loadWatchedPanels(settings, servers, videoActive);
  const body = mediaServersPage({
    servers,
    formFor: (serverId) => {
      const keys = mediaServerKeys(serverId);
      const watched = watchedPanels.get(serverId);
      return {
        baseUrl: settings.get(keys.baseUrl) ?? "",
        startedByCompose: composeStarts(deps.composeProfiles ?? [], serverId),
        maskedApiKey: settings.mask(keys.apiKey) ?? null,
        ...(watched === undefined ? {} : { watched }),
      };
    },
    timezone: readCoreSettings(settings).timezone,
  });
  return page(deps, body, "Media servers", PAGE, 200, "Told of new files right away");
}

export function mediaServerRoutes(deps: MediaServerRoutesDeps, servers: readonly MediaServer[]): AnyElysia {
  const { settings } = deps;
  const videoActive = hasVideoLibrary(activeLibraries(deps.modules));
  const signIns = createSignIns(deps);

  function find(serverId: string): MediaServer | undefined {
    return servers.find(({ adapter }) => adapter.id === serverId);
  }

  function findWatched(serverId: string): MediaServer | undefined {
    if (!videoActive) {
      return undefined;
    }
    const server = find(serverId);
    return server?.adapter.supportsWatched === true ? server : undefined;
  }

  function unknown(): Response {
    return errorPage(deps, "Media servers", "There is no such media server.", 404);
  }

  const app = new Elysia()
    .get(PAGE, async (): Promise<Response> => {
      const response = await renderMediaServersPage(deps, servers, videoActive);
      return response;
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
    })
    .post(`${PAGE}/:id/watched/enabled`, async ({ params, request }): Promise<Response> => {
      const server = findWatched(params.id);
      return server === undefined
        ? unknown()
        : report(await toggleWatched(settings, server, request), server.adapter.id);
    })
    .post(`${PAGE}/:id/watched`, async ({ params, request }): Promise<Response> => {
      const server = findWatched(params.id);
      return server === undefined
        ? unknown()
        : report(await saveWatchedSettings(settings, server, request), server.adapter.id);
    });
  for (const id of FORMER_MODULE_IDS) {
    app.get(`/${id}`, (): Response => redirectTo(`${PAGE}#${id}`));
  }
  return app;
}
