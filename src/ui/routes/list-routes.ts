/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { Database } from "bun:sqlite";
import type { AnyElysia, Elysia } from "elysia";
import { activeLibraries, isLibraryModule, libraryFor } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import { createLibraryRepository } from "../../core/library/repository";
import { parseListRef, parseListSource } from "../../core/lists/parse";
import { previewImportList, supportsTmdbLists } from "../../core/lists/preview";
import { createImportListRepository } from "../../core/lists/repository";
import { syncImportList } from "../../core/lists/sync";
import type { ListSyncOutcome } from "../../core/lists/sync";
import { hasTraktClientId, TRAKT_CLIENT_ID_KEY } from "../../core/lists/trakt";
import type { TraktFetch } from "../../core/lists/trakt";
import { isTraktSource } from "../../core/lists/types";
import type { ImportListRow, SaveImportListInput } from "../../core/lists/types";
import type { Logger } from "../../core/logging";
import type { MetadataProvider } from "../../core/metadata/types";
import type { ModuleManifest } from "../../core/modules";
import { createReleasesRepository } from "../../core/releases/repository";
import type { RequestSources } from "../../core/requests/types";
import type { SettingsService } from "../../core/settings";
import { redirectWithFlash } from "../flash";
import type { FlashType } from "../flash";
import { listEditPage, listFormChoices, listPreviewPage } from "./list-settings";
import { errorPage, formValue, page } from "./responses";
import { settingsTrail } from "./settings-routes";

export interface ListRoutesDeps {
  readonly db: Database;
  readonly settings: SettingsService;
  readonly logger: Logger;
  readonly metadata: MetadataProvider;
  readonly modules?: readonly ModuleManifest[];
  readonly requestSources?: RequestSources;
  readonly traktFetch?: TraktFetch;
  readonly onListsChanged?: () => void;
}

const LISTS_URL = "/settings?section=lists";
const LISTS_TRAIL = settingsTrail("lists", "Lists");
const MAX_NAME_LENGTH = 100;

function back(type: FlashType, message: string): Response {
  return redirectWithFlash(LISTS_URL, { type, message });
}

function parseOptionalId(raw: string | null): number | null | "invalid" {
  const value = raw?.trim() ?? "";
  if (value === "") {
    return null;
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : "invalid";
}

function validateChoiceIds(
  db: Database,
  module: LibraryModule,
  form: { readonly get: (name: string) => unknown },
):
  | { readonly ok: true; readonly rootFolderId: number | null; readonly qualityProfileId: number | null }
  | { readonly ok: false; readonly reason: string } {
  const rootFolderId = parseOptionalId(formValue(form, "rootFolderId"));
  const qualityProfileId = parseOptionalId(formValue(form, "qualityProfileId"));
  if (rootFolderId === "invalid" || qualityProfileId === "invalid") {
    return { ok: false, reason: "Choose a valid root folder and quality profile." };
  }
  if (rootFolderId !== null) {
    const folder = createLibraryRepository(db)
      .findRootFolders(module)
      .find((entry) => entry.id === rootFolderId);
    if (folder === undefined) {
      return { ok: false, reason: "That root folder does not belong to the chosen library." };
    }
  }
  if (qualityProfileId !== null) {
    const profile = createReleasesRepository(db)
      .listQualityProfilesByMediaType(module)
      .find((entry) => entry.id === qualityProfileId);
    if (profile === undefined) {
      return { ok: false, reason: "That quality profile does not belong to the chosen library." };
    }
  }
  return { ok: true, rootFolderId, qualityProfileId };
}

function parseTargetRef(
  deps: ListRoutesDeps,
  form: { readonly get: (name: string) => unknown },
  existing?: ImportListRow,
):
  | { readonly ok: true; readonly source: SaveImportListInput["source"]; readonly externalId: string }
  | { readonly ok: false; readonly reason: string } {
  const source = parseListSource(formValue(form, "source"));
  if (source === null) {
    return { ok: false, reason: "Choose a valid list source." };
  }
  if (isTraktSource(source) && !hasTraktClientId(deps.settings) && existing?.source !== source) {
    return { ok: false, reason: "Add a Trakt Client ID under Settings → Lists first." };
  }
  const externalId = parseListRef(source, formValue(form, "externalId") ?? "");
  if (externalId === null) {
    return {
      ok: false,
      reason: isTraktSource(source)
        ? "Enter a valid Trakt list/watchlist URL, ID, or username."
        : "Enter a valid TMDB ID or matching https://themoviedb.org URL.",
    };
  }
  return { ok: true, source, externalId };
}

function parseListForm(
  deps: ListRoutesDeps,
  form: { readonly get: (name: string) => unknown },
  existing?: ImportListRow,
): { readonly ok: true; readonly input: SaveImportListInput } | { readonly ok: false; readonly reason: string } {
  const name = (formValue(form, "name")?.trim() ?? "").slice(0, MAX_NAME_LENGTH);
  if (name === "") {
    return { ok: false, reason: "Enter a name for the list." };
  }
  const target = parseTargetRef(deps, form, existing);
  if (!target.ok) {
    return target;
  }
  const { source, externalId } = target;
  const rawModule = formValue(form, "module") ?? "";
  const allowedModules = activeLibraries(deps.modules).filter((id) => supportsTmdbLists(id));
  if (!isLibraryModule(rawModule) || (!allowedModules.includes(rawModule) && rawModule !== existing?.module)) {
    return { ok: false, reason: "Choose an active movie or series library." };
  }
  const module: LibraryModule = rawModule;
  if (source === "tmdb_collection" && libraryFor(module).itemType !== "movie") {
    return { ok: false, reason: "TMDB collections hold movies only. Choose a movie library." };
  }
  const ids = validateChoiceIds(deps.db, module, form);
  if (!ids.ok) {
    return ids;
  }
  return {
    ok: true,
    input: {
      name,
      source,
      externalId,
      module,
      rootFolderId: ids.rootFolderId,
      qualityProfileId: ids.qualityProfileId,
      monitored: formValue(form, "monitored") !== null,
      enabled: formValue(form, "enabled") !== null,
    },
  };
}

function findList(db: Database, rawId: string): ImportListRow | null {
  const id = Number(rawId);
  return Number.isInteger(id) && id > 0 ? createImportListRepository(db).findById(id) : null;
}

function listNotFound(deps: ListRoutesDeps): Response {
  return errorPage(
    deps,
    "List not found",
    "That list no longer exists.",
    404,
    { href: LISTS_URL, label: "Back to lists" },
    "/settings",
  );
}

function isUniqueError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("UNIQUE constraint failed");
}

async function createList(deps: ListRoutesDeps, request: Request): Promise<Response> {
  const form = await request.formData();
  const parsed = parseListForm(deps, form);
  if (!parsed.ok) {
    return back("error", `Not saved. ${parsed.reason}`);
  }
  if (parsed.input.enabled) {
    return back("error", "Not saved. Save the list disabled and preview it before switching it on.");
  }
  try {
    createImportListRepository(deps.db).create(parsed.input);
  } catch (error) {
    return isUniqueError(error)
      ? back("error", "That list is already saved for this library.")
      : back("error", "The list could not be saved.");
  }
  deps.logger.info("import list saved", { source: parsed.input.source, module: parsed.input.module });
  return back("success", "List saved. Preview it before switching it on.");
}

async function updateList(deps: ListRoutesDeps, rawId: string, request: Request): Promise<Response> {
  const form = await request.formData();
  const existing = findList(deps.db, rawId);
  if (existing === null) {
    return listNotFound(deps);
  }
  const parsed = parseListForm(deps, form, existing);
  if (!parsed.ok) {
    return redirectWithFlash(`/settings/lists/${String(existing.id)}/edit`, {
      type: "error",
      message: `Not saved. ${parsed.reason}`,
    });
  }
  const sameTarget =
    existing.source === parsed.input.source &&
    existing.externalId === parsed.input.externalId &&
    existing.module === parsed.input.module;
  if (parsed.input.enabled && (!sameTarget || existing.previewedAt === null)) {
    return redirectWithFlash(`/settings/lists/${String(existing.id)}/edit`, {
      type: "error",
      message: "Not saved. Preview this list before switching it on.",
    });
  }
  try {
    createImportListRepository(deps.db).update(existing.id, parsed.input);
  } catch (error) {
    return isUniqueError(error)
      ? redirectWithFlash(`/settings/lists/${String(existing.id)}/edit`, {
          type: "error",
          message: "That list is already saved for this library.",
        })
      : back("error", "The list could not be saved.");
  }
  deps.onListsChanged?.();
  deps.logger.info("import list updated", { id: existing.id, source: parsed.input.source });
  return back("success", "List updated.");
}

function syncFlash(outcome: ListSyncOutcome): { readonly type: FlashType; readonly message: string } {
  if (!outcome.ok) {
    return { type: "error", message: outcome.reason };
  }
  const parts = [`Added ${String(outcome.added)} ${outcome.added === 1 ? "title" : "titles"}.`];
  if (outcome.capped > 0) {
    parts.push(`${String(outcome.capped)} left for the next day (limit 20/day).`);
  }
  if (outcome.failed > 0) {
    parts.push(`${String(outcome.failed)} failed.`);
  }
  return { type: outcome.failed > 0 ? "info" : "success", message: parts.join(" ") };
}

async function syncList(deps: ListRoutesDeps, rawId: string): Promise<Response> {
  const list = findList(deps.db, rawId);
  if (list === null) {
    return listNotFound(deps);
  }
  const outcome = await syncImportList(
    {
      db: deps.db,
      settings: deps.settings,
      logger: deps.logger,
      metadata: deps.metadata,
      sources: deps.requestSources ?? new Map(),
      traktFetch: deps.traktFetch,
    },
    list,
  );
  const flash = syncFlash(outcome);
  return back(flash.type, flash.message);
}

function hasInvalidHeaderChar(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 32 || code >= 127) {
      return true;
    }
  }
  return false;
}

async function saveTraktKey(deps: ListRoutesDeps, request: Request): Promise<Response> {
  const form = await request.formData();
  const clientId = formValue(form, "clientId")?.trim() ?? "";
  if (clientId === "") {
    return hasTraktClientId(deps.settings)
      ? back("info", "Trakt Client ID unchanged.")
      : back("error", "Enter a Trakt Client ID first.");
  }
  if (clientId.length > 256 || hasInvalidHeaderChar(clientId)) {
    return back("error", "Not saved. A Trakt Client ID must be printable characters without spaces.");
  }
  deps.settings.set(TRAKT_CLIENT_ID_KEY, clientId);
  deps.logger.info("trakt client id saved", {});
  return back("success", "Trakt Client ID saved. Trakt sources are now available.");
}

function removeTraktKey(deps: ListRoutesDeps): Response {
  deps.settings.set(TRAKT_CLIENT_ID_KEY, "");
  deps.logger.info("trakt client id removed", {});
  return back("success", "Trakt Client ID removed. Trakt sources are off.");
}

async function previewList(deps: ListRoutesDeps, rawId: string): Promise<Response> {
  const list = findList(deps.db, rawId);
  if (list === null) {
    return listNotFound(deps);
  }
  const outcome = await previewImportList({
    db: deps.db,
    settings: deps.settings,
    metadata: deps.metadata,
    list,
    traktFetch: deps.traktFetch,
  });
  if (!outcome.ok) {
    return back("error", outcome.reason);
  }
  deps.onListsChanged?.();
  return page(
    deps,
    listPreviewPage(outcome.preview),
    `Preview: ${outcome.preview.list.name}`,
    "/settings",
    200,
    "Preview only — nothing was added",
    LISTS_TRAIL,
  );
}

/** Admin-only list management, Trakt Client ID, live preview, and manual sync routes. */
export function withListRoutes(app: AnyElysia, deps: ListRoutesDeps): AnyElysia {
  return (app as Elysia)
    .post("/settings/lists/trakt", async ({ request }): Promise<Response> => {
      const response = await saveTraktKey(deps, request);
      return response;
    })
    .post("/settings/lists/trakt/remove", (): Response => removeTraktKey(deps))
    .post("/settings/lists", async ({ request }): Promise<Response> => {
      const response = await createList(deps, request);
      return response;
    })
    .get("/settings/lists/:id/edit", ({ params }): Response => {
      const list = findList(deps.db, params.id);
      if (list === null) {
        return listNotFound(deps);
      }
      return page(
        deps,
        listEditPage({ list, choices: listFormChoices(deps.db, deps.modules, list.module), settings: deps.settings }),
        `Edit ${list.name}`,
        "/settings",
        200,
        "Settings for this list",
        LISTS_TRAIL,
      );
    })
    .post("/settings/lists/:id", async ({ params, request }): Promise<Response> => {
      const response = await updateList(deps, params.id, request);
      return response;
    })
    .post("/settings/lists/:id/preview", async ({ params }): Promise<Response> => {
      const response = await previewList(deps, params.id);
      return response;
    })
    .post("/settings/lists/:id/sync", async ({ params }): Promise<Response> => {
      const response = await syncList(deps, params.id);
      return response;
    })
    .post("/settings/lists/:id/delete", ({ params }): Response => {
      const list = findList(deps.db, params.id);
      if (list === null) {
        return listNotFound(deps);
      }
      createImportListRepository(deps.db).remove(list.id);
      deps.onListsChanged?.();
      deps.logger.info("import list removed", { id: list.id });
      return back("success", "List removed.");
    });
}
