/* eslint-disable import/max-dependencies -- settings routes compose the core services */
/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import { isDeepStrictEqual } from "node:util";
import type { TrustedProxies } from "../../core/auth/client-address";
import type { DownloadService } from "../../core/downloads/service";
import type { AnyElysia, Elysia } from "elysia";
import type { Database } from "bun:sqlite";
import type { Backups } from "../../core/backups";
import type { Restore } from "../../core/restore";
import { readCoreSettings, REMOVE_TORRENT } from "../../core/core-settings";
import type { Logger } from "../../core/logging";
import { isMetadataLanguage } from "../../core/metadata/languages";
import type { ModuleManifest } from "../../core/modules";
import { SETTING_KEYS } from "../../modules/books/settings";
import { isBookLanguage } from "./book-settings";
import { findSourceCard, saveSource, syncSource } from "./indexer-source-settings";
import { clientTestFailure, postedClientType } from "./client-fields";
import { postedProtocol } from "./protocol-fields";
import { APP_SETTINGS } from "../../core/settings";
import type { SettingsService } from "../../core/settings";
import { createDownloadRepository } from "../../core/downloads/repository";
import { createClientAdapter } from "../../core/downloads/client-adapters";
import { createIndexerRegistry } from "../../core/indexers/registry";
import { createLibraryRepository } from "../../core/library/repository";
import { createWanted } from "../../core/releases/wanted";
import { createReleasesRepository, defaultProfileFor, isCustomFormatCondition } from "../../core/releases";
import type { CustomFormatCondition, QualityProfile, ReleasesRepository } from "../../core/releases";
import { recordBlockEvent } from "../../core/releases/block-events";
import { blockedReleasesPath } from "./blocked-releases";
import { asString } from "../html";
import type { Crumb } from "../layout";
import { redirectWithFlash, undoAction } from "../flash";
import { registerSnapshot } from "../../core/undo";
import { findSwitch, SWITCH_TARGETS } from "./enabled-switch";
import type { SwitchTarget } from "./enabled-switch";
import {
  aboutSettings,
  customFormatFormFields,
  downloadClientEditPage,
  indexerEditPage,
  isSectionId,
  sectionNav,
  settingsPage,
} from "./settings";
import type { JobsBridge, SectionId } from "./settings";
import type { NotificationRoutesDeps } from "./notification-routes";
import { readAudioLanguages } from "./audio-languages";
import { readVideoPreferences } from "./video-preferences";
import { profileEditor } from "./profile-editor";
import { ladderValues, moveQuality, readLadder, sizeProblem, storedLadder } from "./quality-ladder";
import { unmonitorTargets } from "../unmonitor-wanted";
import { errorPage, formValue, page } from "./responses";
import { categoryField, isLibraryModule, LIBRARY_MODULES, libraryFor, NAV_ORDER_MODULES } from "../../core/libraries";

/** The trail above a page below one settings section. */
function settingsTrail(section: string, label: string): readonly Crumb[] {
  return [
    { href: "/settings", label: "Settings" },
    { href: `/settings?section=${section}`, label },
  ];
}

const INDEXER_TRAIL = settingsTrail("indexers", "Indexers");
const CLIENT_TRAIL = settingsTrail("download-clients", "Download clients");
const PROFILE_TRAIL = settingsTrail("quality-profiles", "Quality profiles");
const FORMAT_TRAIL = settingsTrail("custom-formats", "Custom formats");

export interface SettingsRoutesDeps {
  readonly db: Database;
  readonly logger: Logger;
  readonly trustedProxies?: TrustedProxies;
  readonly settings: SettingsService;
  readonly modules?: readonly ModuleManifest[];
  /** The variable that chose the modules. */
  readonly modulesSetBy?: string | null;
  readonly suggestedProfiles?: () => readonly string[] | null;
  readonly jobs?: JobsBridge;
  readonly backups?: Backups;
  readonly restore?: Restore;
  readonly notifier?: NotificationRoutesDeps["notifier"];
  readonly downloadsService: Pick<DownloadService, "silentClients">;
}

function isSecret(key: string): boolean {
  return APP_SETTINGS.some((setting) => setting.key === key && setting.secret === true);
}

/** The categories typed in; a library the form does not name keeps the one it has. */
function categoryMapFromForm(
  form: { readonly get: (name: string) => unknown },
  current: readonly { readonly module: string; readonly category: string }[] = [],
): { readonly module: string; readonly category: string }[] {
  const entries = LIBRARY_MODULES.map((module) => ({
    module,
    category:
      formValue(form, categoryField(module))?.trim() ??
      current.find((entry) => entry.module === module)?.category ??
      "",
  }));
  return entries.filter((entry) => entry.category !== "");
}

function pathMappingFromForm(form: {
  readonly get: (name: string) => unknown;
}): { readonly remote: string; readonly local: string }[] {
  const remote = formValue(form, "remotePath")?.trim() ?? "";
  const local = formValue(form, "localPath")?.trim() ?? "";
  if (remote === "" || local === "") {
    return [];
  }
  return [{ remote, local }];
}

function conditionsFromForm(form: { readonly get: (name: string) => unknown }): readonly CustomFormatCondition[] {
  const conditions: CustomFormatCondition[] = [];
  for (let index = 0; index < 10; index += 1) {
    const field = formValue(form, `field_${String(index)}`)?.trim() ?? "";
    const operator = formValue(form, `operator_${String(index)}`)?.trim() ?? "is";
    const value = formValue(form, `value_${String(index)}`) ?? "";
    if (field === "") {
      continue;
    }
    const candidate: unknown = { field, operator, value };
    if (isCustomFormatCondition(candidate)) {
      conditions.push(candidate);
    }
  }
  return conditions;
}

/** The section again with the add form open, holding what was typed apart from secrets. */
// eslint-disable-next-line eslint/max-params -- the route's dependencies, section, form and error
export function rejectedAdd(
  deps: SettingsRoutesDeps,
  section: SectionId,
  form: { readonly entries: () => Iterable<[string, unknown]> },
  error: string,
): Response {
  const values = Object.fromEntries(
    [...form.entries()].flatMap(([name, value]) =>
      typeof value === "string" && name !== "apiKey" && name !== "password" ? [[name, value]] : [],
    ),
  );
  const body = settingsPage({
    section,
    settings: deps.settings,
    modules: deps.modules,
    db: deps.db,
    jobs: deps.jobs,
    logger: deps.logger,
    silent: deps.downloadsService.silentClients(),
    attempt: { error, values },
  });
  return page(deps, body, "Settings", "/settings", 400, "Wiring, sources and standards");
}

/** Enables or disables from the list, with undo when something changed. */
async function switchEnabled(
  deps: SettingsRoutesDeps,
  target: SwitchTarget,
  input: { readonly id: number; readonly request: Request },
): Promise<Response> {
  const { id, request } = input;
  const { noun, section } = SWITCH_TARGETS[target];
  const enabled = formValue(await request.formData(), "enabled") === "true";
  const row = findSwitch(deps.db, target, id);
  if (row === null) {
    return errorPage(
      deps,
      `${noun} not found`,
      `That ${noun.toLowerCase()} has already been removed.`,
      404,
      undefined,
      "/settings",
    );
  }
  const state = enabled ? "enabled" : "disabled";
  if (row.enabled === enabled) {
    return redirectWithFlash(section, {
      type: "info",
      message: `${noun} "${row.name}" is already ${state}.`,
    });
  }
  if (target === "indexer") {
    createIndexerRegistry(deps.db, deps.logger, deps.settings).update(id, { enabled });
  } else {
    createDownloadRepository(deps.db).updateDownloadClient(id, { enabled });
  }
  const token = registerSnapshot({
    kind: "enabled",
    target,
    id,
    name: row.name,
    url: row.url,
    before: row.enabled,
  });
  deps.logger.info(`${noun.toLowerCase()} ${state}`, { id });
  return redirectWithFlash(section, {
    type: "success",
    message: `${noun} "${row.name}" ${state}.`,
    action: { href: `/undo/${token}`, label: "Undo", method: "post" },
  });
}

function unknownSource(deps: SettingsRoutesDeps): Response {
  return errorPage(deps, "Page not found", "Cevarr does not sync from that application.", 404, undefined, "/settings");
}

function profileNotFound(deps: SettingsRoutesDeps): Response {
  return errorPage(deps, "Quality profile not found", "That profile no longer exists.", 404, undefined, "/settings");
}

/** A list button shows the form again with the list changed; anything else saves it. */
// eslint-disable-next-line eslint/max-params -- the route's dependencies, profile and form
function submitProfile(
  deps: SettingsRoutesDeps,
  repository: ReleasesRepository,
  profile: QualityProfile,
  form: Parameters<typeof readLadder>[0],
): Response {
  const formats = repository.listCustomFormats();
  const read = readLadder(form, profile);
  const draft = {
    name: formValue(form, "name") ?? "",
    ladder: read.ladder,
    languages: readAudioLanguages(form, profile),
    preferences: readVideoPreferences(form, profile),
    scores: new Map(formats.map((format) => [format.id, formValue(form, `formatScore_${String(format.id)}`) ?? "0"])),
  };
  const editor = (
    status: number,
    shown: Pick<Parameters<typeof profileEditor>[0], "draft" | "errors" | "moved">,
  ): Response =>
    page(
      deps,
      profileEditor({
        profile,
        formats,
        globalDelay: readCoreSettings(deps.settings).delayMinutes,
        unsaved: true,
        ...shown,
      }),
      "Edit quality profile",
      "/settings",
      status,
      undefined,
      PROFILE_TRAIL,
      "decides",
    );
  const cutoffGone = read.ladder.rungs.length === 0 ? undefined : "Choose where to stop upgrading.";

  const move = formValue(form, "move");
  if (move !== null) {
    const result = read.problem === undefined ? moveQuality(read.ladder, move, profile) : null;
    if (result === null) {
      return editor(400, {
        draft,
        errors: { list: read.problem ?? "That quality cannot be moved." },
      });
    }
    const lost = read.ladder.cutoff !== "" && result.ladder.cutoff === "";
    let cutoff: string | undefined;
    if (result.ladder.cutoff === "") {
      cutoff = lost ? `${read.ladder.cutoff} is no longer in the list. Choose where to stop upgrading.` : cutoffGone;
    }
    return editor(200, {
      draft: { ...draft, ladder: result.ladder },
      errors: { cutoff },
      moved: result.moved,
    });
  }

  const name = draft.name.trim();
  const errors = {
    name: name === "" ? "Enter a name." : undefined,
    list: read.problem ?? (read.ladder.rungs.length === 0 ? "Add at least one quality." : sizeProblem(read.ladder)),
    cutoff: read.ladder.cutoff === "" ? cutoffGone : undefined,
  };
  if (Object.values(errors).some((error) => error !== undefined)) {
    return editor(400, { draft, errors });
  }
  const { qualityDelays, sizeLimits, ...values } = ladderValues(read.ladder, profile);
  // Unchanged delays are left as stored, which may be shorter than the list.
  const sameDelays =
    qualityDelays.length === profile.qualityDelays.length &&
    qualityDelays.every((delay, index) => delay === profile.qualityDelays[index]);
  repository.updateQualityProfile(profile.id, {
    name,
    ...values,
    ...(sameDelays ? {} : { qualityDelays }),
    ...(isDeepStrictEqual(sizeLimits, profile.sizeLimits) ? {} : { sizeLimits }),
    languages: draft.languages,
    ...draft.preferences,
  });
  repository.setProfileFormatScores(
    profile.id,
    [...draft.scores]
      .map(([formatId, raw]) => {
        const score = Math.trunc(Number(raw));
        return { formatId, score: Number.isFinite(score) ? score : 0 };
      })
      .filter((entry) => entry.score !== 0),
  );
  deps.logger.info("quality profile updated", { id: profile.id });
  return redirectWithFlash("/settings?section=quality-profiles", {
    type: "success",
    message: `Quality profile "${name}" saved.`,
  });
}

export function withSettingsRoutes(app: AnyElysia, deps: SettingsRoutesDeps): AnyElysia {
  const routes = app as Elysia;
  return routes
    .get("/settings", ({ request }): Response => {
      const url = new URL(request.url);
      const section = url.searchParams.get("section");
      const body = settingsPage({
        section: isSectionId(section) ? section : "general",
        listed: !isSectionId(section),
        settings: deps.settings,
        modules: deps.modules,
        modulesSetBy: deps.modulesSetBy,
        suggestedProfiles: deps.suggestedProfiles,
        db: deps.db,
        jobs: deps.jobs,
        backups: deps.backups,
        restore: deps.restore,
        notifier: deps.notifier,
        logger: deps.logger,
        silent: deps.downloadsService.silentClients(),
        page: Number(url.searchParams.get("page") ?? "1"),
      });
      return page(deps, body, "Settings", "/settings", 200, "Wiring, sources and standards");
    })
    .post("/settings", async ({ request, set }): Promise<Response> => {
      const form = await request.formData();
      const key = formValue(form, "key");
      const value = formValue(form, "value");
      const pairs: [string, string][] = [];

      if (key !== null && value !== null) {
        // A masked field comes back blank when the stored secret is to be kept.
        if (value.trim() !== "" || !isSecret(key)) {
          pairs.push([key, value]);
        }
      } else {
        for (const name of ["app.name", "general.timezone"] as const) {
          const fieldValue = formValue(form, name);
          if (fieldValue !== null && fieldValue.trim() !== "") {
            pairs.push([name, fieldValue.trim()]);
          }
        }
      }

      if (pairs.length === 0) {
        set.status = 400;
        return page(
          deps,
          asString(
            <div class="card">
              <h2 class="card__title">Nothing to save</h2>
              <p class="text-muted">Fill in a field before saving.</p>
              <a class="button" href="/settings">
                Back to settings
              </a>
            </div>,
          ),
          "Settings",
          "/settings",
          400,
        );
      }

      try {
        for (const [pairKey, pairValue] of pairs) {
          if (pairKey === "metadata.language" && !isMetadataLanguage(pairValue)) {
            throw new Error(`Unknown metadata language "${pairValue}"`);
          }
          if (pairKey === SETTING_KEYS.defaultLanguage && !isBookLanguage(pairValue)) {
            throw new Error(`Unknown book language "${pairValue}"`);
          }
          deps.settings.set(pairKey, pairValue);
        }
      } catch (error) {
        deps.logger.error("setting save failed", { key, error });
        set.status = 400;
        return page(
          deps,
          asString(
            <div class="card">
              <h2 class="card__title">Could not save</h2>
              <p class="form__error">Could not save that setting.</p>
              <a class="button" href="/settings">
                Back to settings
              </a>
            </div>,
          ),
          "Settings",
          "/settings",
          400,
        );
      }

      deps.logger.info("settings saved", { keys: pairs.map(([pairKey]) => pairKey) });
      let section = "/settings?section=general";
      if (key?.startsWith("metadata.") === true || key?.startsWith("books.") === true) {
        section = "/settings?section=metadata";
      } else if (key !== null && (key.startsWith("downloads.") || key.startsWith("imports."))) {
        section = "/settings?section=download-clients";
      }
      return redirectWithFlash(section, { type: "success", message: "Settings saved." });
    })
    .post("/settings/indexers", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const name = formValue(form, "name")?.trim() ?? "";
      const url = formValue(form, "url")?.trim() ?? "";
      const apiKey = formValue(form, "apiKey")?.trim() ?? "";
      const mediaScopeRaw = formValue(form, "mediaScope") ?? "both";
      const priority = Number(formValue(form, "priority") ?? "0");
      if (name === "" || url === "") {
        return rejectedAdd(deps, "indexers", form, "Name and URL are required.");
      }
      const mediaScope = isLibraryModule(mediaScopeRaw) ? mediaScopeRaw : "both";
      try {
        createIndexerRegistry(deps.db, deps.logger, deps.settings).add({
          name,
          url,
          apiKey: apiKey === "" ? null : apiKey,
          enabled: true,
          priority: Number.isFinite(priority) ? Math.max(0, Math.trunc(priority)) : 0,
          mediaScope,
          rateLimitMs: 0,
          ...postedProtocol(formValue(form, "protocol")),
        });
      } catch (error) {
        deps.logger.error("indexer add failed", { name, url, error });
        return rejectedAdd(deps, "indexers", form, "Could not add that indexer.");
      }
      deps.logger.info("indexer added", { name, mediaScope });
      return redirectWithFlash("/settings?section=indexers", {
        type: "success",
        message: `Indexer "${name}" added.`,
      });
    })
    .post("/settings/indexers/sources/:source", async ({ params, request }): Promise<Response> => {
      const card = findSourceCard(params.source);
      return card === undefined ? unknownSource(deps) : saveSource(card, deps.settings, await request.formData());
    })
    .post("/settings/indexers/sources/:source/sync", async ({ params, request }): Promise<Response> => {
      const card = findSourceCard(params.source);
      if (card === undefined) {
        return unknownSource(deps);
      }
      const { db, logger, settings } = deps;
      const indexers = createIndexerRegistry(db, logger, settings);
      const response = await syncSource(card, { indexers, settings, logger }, await request.formData());
      return response;
    })
    .get("/settings/indexers/:id/edit", ({ params }): Response => {
      const id = Number(params.id);
      const registry = createIndexerRegistry(deps.db, deps.logger, deps.settings);
      const indexer = registry.findById(id);
      if (indexer === null) {
        return errorPage(
          deps,
          "Indexer not found",
          "That indexer has already been removed.",
          404,
          undefined,
          "/settings",
        );
      }
      return page(
        deps,
        indexerEditPage({ indexer, error: null, takesUsenet: registry.takes("usenet"), modules: deps.modules }),
        "Edit indexer",
        "/settings",
        200,
        undefined,
        INDEXER_TRAIL,
      );
    })
    .post("/settings/indexers/:id/edit", async ({ request, params }): Promise<Response> => {
      const id = Number(params.id);
      const registry = createIndexerRegistry(deps.db, deps.logger, deps.settings);
      const existing = registry.findById(id);
      if (existing === null) {
        return errorPage(
          deps,
          "Indexer not found",
          "That indexer has already been removed.",
          404,
          undefined,
          "/settings",
        );
      }

      const form = await request.formData();
      const name = formValue(form, "name")?.trim() ?? "";
      const url = formValue(form, "url")?.trim() ?? "";
      const apiKey = formValue(form, "apiKey")?.trim() ?? "";
      const mediaScopeRaw = formValue(form, "mediaScope") ?? "both";
      const priority = Number(formValue(form, "priority") ?? "0");
      const protocol = postedProtocol(formValue(form, "protocol"));
      if (name === "" || url === "") {
        return page(
          deps,
          indexerEditPage({
            indexer: { ...existing, name, url, mediaScope: mediaScopeRaw, ...protocol },
            error: "Name and URL are required.",
            takesUsenet: registry.takes("usenet"),
            modules: deps.modules,
          }),
          "Edit indexer",
          "/settings",
          400,
          undefined,
          INDEXER_TRAIL,
        );
      }
      const mediaScope = isLibraryModule(mediaScopeRaw) ? mediaScopeRaw : "both";
      registry.update(id, {
        name,
        url,
        apiKey: apiKey === "" ? existing.apiKey : apiKey,
        mediaScope,
        priority: Number.isFinite(priority) ? Math.max(0, Math.trunc(priority)) : 0,
        enabled: form.get("enabled") === "on",
        ...protocol,
      });
      deps.logger.info("indexer updated", { id, name });
      return redirectWithFlash("/settings?section=indexers", {
        type: "success",
        message: `Indexer "${name}" updated.`,
      });
    })
    .post("/settings/indexers/:id/enabled", async ({ params, request }): Promise<Response> => {
      const response = await switchEnabled(deps, "indexer", { id: Number(params.id), request });
      return response;
    })
    .post("/settings/indexers/:id/delete", ({ params }): Response => {
      const id = Number(params.id);
      const registry = createIndexerRegistry(deps.db, deps.logger, deps.settings);
      const indexer = registry.findById(id);
      const removed = registry.remove(id);
      if (indexer === null || removed === null) {
        return errorPage(
          deps,
          "Indexer not found",
          "That indexer has already been removed.",
          404,
          undefined,
          "/settings",
        );
      }
      const token = registerSnapshot({ kind: "indexer", name: indexer.name, removed });
      deps.logger.info("indexer removed", { id });
      return redirectWithFlash("/settings?section=indexers", {
        type: "success",
        message: `Indexer "${indexer.name}" removed.`,
        action: { href: `/undo/${token}`, label: "Undo", method: "post" },
      });
    })
    .post("/settings/indexers/:id/test", async ({ params }): Promise<Response> => {
      const id = Number(params.id);
      const registry = createIndexerRegistry(deps.db, deps.logger, deps.settings);
      const adapter = registry.adapterFor(id);
      if (adapter === undefined) {
        return errorPage(
          deps,
          "Indexer not found",
          "That indexer has already been removed.",
          404,
          undefined,
          "/settings",
        );
      }
      try {
        const { ok, reason } = await registry.test(id, adapter);
        const failed =
          reason === null
            ? "Indexer test failed. Check the URL and API key."
            : `Indexer test failed. The indexer answered: ${reason}.`;
        return redirectWithFlash("/settings?section=indexers", {
          type: ok ? "success" : "error",
          message: ok ? "Indexer test passed." : failed,
        });
      } catch (error) {
        deps.logger.error("indexer test failed", { id, error });
        return redirectWithFlash("/settings?section=indexers", {
          type: "error",
          message: "Indexer test failed. Check the URL and API key.",
        });
      }
    })
    .post("/settings/download-clients", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const name = formValue(form, "name")?.trim() ?? "";
      const baseUrl = formValue(form, "baseUrl")?.trim() ?? "";
      const username = formValue(form, "username") ?? "";
      const password = formValue(form, "password") ?? "";
      const type = postedClientType(formValue(form, "type"));
      if (name === "" || baseUrl === "") {
        return rejectedAdd(deps, "download-clients", form, "Name and base URL are required.");
      }
      if (type === null) {
        return rejectedAdd(deps, "download-clients", form, "Choose the type of the client.");
      }
      try {
        const repository = createDownloadRepository(deps.db);
        const created = repository.createDownloadClient({
          name,
          type,
          baseUrl,
          username,
          password,
          categoryMap: categoryMapFromForm(form),
          pathMapping: pathMappingFromForm(form),
          enabled: true,
        });
        if (readCoreSettings(deps.settings).defaultClientId === null) {
          deps.settings.set("downloads.defaultClient", String(created.id));
        }
      } catch (error) {
        deps.logger.error("download client add failed", { name, error });
        return rejectedAdd(deps, "download-clients", form, "Could not add that download client.");
      }
      deps.logger.info("download client created", { name });
      return redirectWithFlash("/settings?section=download-clients", {
        type: "success",
        message: `Download client "${name}" added.`,
      });
    })
    .get("/settings/download-clients/:id/edit", ({ params }): Response => {
      const id = Number(params.id);
      const client = createDownloadRepository(deps.db).findDownloadClient(id);
      if (client === null) {
        return errorPage(
          deps,
          "Client not found",
          "That client has already been removed.",
          404,
          undefined,
          "/settings",
        );
      }
      return page(
        deps,
        downloadClientEditPage({ client, error: null, modules: deps.modules }),
        "Edit download client",
        "/settings",
        200,
        undefined,
        CLIENT_TRAIL,
      );
    })
    .post("/settings/download-clients/:id/edit", async ({ request, params }): Promise<Response> => {
      const id = Number(params.id);
      const repository = createDownloadRepository(deps.db);
      const existing = repository.findDownloadClient(id);
      if (existing === null) {
        return errorPage(
          deps,
          "Client not found",
          "That client has already been removed.",
          404,
          undefined,
          "/settings",
        );
      }

      const form = await request.formData();
      const name = formValue(form, "name")?.trim() ?? "";
      const baseUrl = formValue(form, "baseUrl")?.trim() ?? "";
      if (name === "" || baseUrl === "") {
        return page(
          deps,
          downloadClientEditPage({
            client: existing,
            error: "Name and base URL are required.",
            modules: deps.modules,
          }),
          "Edit download client",
          "/settings",
          400,
          undefined,
          CLIENT_TRAIL,
        );
      }
      const password = formValue(form, "password") ?? "";
      repository.updateDownloadClient(id, {
        name,
        baseUrl,
        username: formValue(form, "username") ?? "",
        password: password === "" ? existing.password : password,
        categoryMap: categoryMapFromForm(form, existing.categoryMap),
        pathMapping: pathMappingFromForm(form),
        enabled: form.get("enabled") === "on",
      });
      deps.logger.info("download client updated", { id, name });
      return redirectWithFlash("/settings?section=download-clients", {
        type: "success",
        message: `Download client "${name}" updated.`,
      });
    })
    .post("/settings/download-clients/auto-import", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const enabled = form.get("autoImport") === "on";
      deps.settings.set("downloads.autoImport", enabled ? "true" : "false");
      const removeTorrent = form.get("removeTorrentAfterImport");
      deps.settings.set(
        "imports.removeTorrentAfterImport",
        typeof removeTorrent === "string" && REMOVE_TORRENT.has(removeTorrent) ? removeTorrent : "false",
      );
      const delayRaw = form.get("delayMinutes");
      const delayMinutes = typeof delayRaw === "string" ? Math.trunc(Number(delayRaw)) : 0;
      deps.settings.set(
        "downloads.delayMinutes",
        Number.isFinite(delayMinutes) && delayMinutes > 0 ? String(delayMinutes) : "0",
      );
      const stalledRaw = form.get("stalledHours");
      if (typeof stalledRaw === "string") {
        const stalledHours = Math.trunc(Number(stalledRaw));
        deps.settings.set("downloads.stalledHours", stalledHours > 0 ? String(stalledHours) : "0");
      }
      const { protocol: preferred } = postedProtocol(formValue(form, "preferredProtocol"));
      if (preferred !== undefined) {
        deps.settings.set("downloads.preferredProtocol", preferred);
      }
      return redirectWithFlash("/settings?section=download-clients", {
        type: "success",
        message: enabled
          ? "Completed downloads will be imported automatically."
          : "Automatic import disabled. Import from the queue when a download finishes.",
      });
    })
    .post("/settings/download-clients/:id/default", ({ params }): Response => {
      const id = Number(params.id);
      const client = createDownloadRepository(deps.db).findDownloadClient(id);
      if (client === null) {
        return errorPage(
          deps,
          "Client not found",
          "That client has already been removed.",
          404,
          undefined,
          "/settings",
        );
      }
      deps.settings.set("downloads.defaultClient", String(id));
      return redirectWithFlash("/settings?section=download-clients", {
        type: "success",
        message: `"${client.name}" is now the default download client.`,
      });
    })
    .post("/settings/download-clients/:id/test", async ({ params }): Promise<Response> => {
      const id = Number(params.id);
      const client = createDownloadRepository(deps.db).findDownloadClient(id);
      if (client === null) {
        return errorPage(
          deps,
          "Client not found",
          "That client has already been removed.",
          404,
          undefined,
          "/settings",
        );
      }
      try {
        const adapter = createClientAdapter(client);
        await adapter.login();
        const visible = await adapter.list();
        return redirectWithFlash("/settings?section=download-clients", {
          type: "success",
          message: `Connected to "${client.name}". ${String(visible.length)} download(s) visible.`,
        });
      } catch (error) {
        deps.logger.error("download client test failed", { id, error });
        return redirectWithFlash("/settings?section=download-clients", {
          type: "error",
          message: clientTestFailure(client, error),
        });
      }
    })
    .post("/settings/download-clients/:id/enabled", async ({ params, request }): Promise<Response> => {
      const response = await switchEnabled(deps, "downloadClient", {
        id: Number(params.id),
        request,
      });
      return response;
    })
    .post("/settings/download-clients/:id/delete", ({ params }): Response => {
      const id = Number(params.id);
      const repository = createDownloadRepository(deps.db);
      const client = repository.findDownloadClient(id);
      if (client !== null && repository.hasDownloads(id)) {
        return redirectWithFlash("/settings?section=download-clients", {
          type: "error",
          message: `"${client.name}" was not removed, because downloads in the queue or history belong to it. Keep it disabled instead.`,
        });
      }
      const token = client === null ? undefined : registerSnapshot({ kind: "downloadClient", client });
      const removed = repository.deleteDownloadClient(id);
      if (!removed) {
        return errorPage(
          deps,
          "Download client not found",
          "That client has already been removed.",
          404,
          undefined,
          "/settings",
        );
      }
      deps.logger.info("download client deleted", { id });
      return redirectWithFlash("/settings?section=download-clients", {
        type: "success",
        message: "Download client removed.",
        ...(token === undefined ? {} : { action: { href: `/undo/${token}`, label: "Undo", method: "post" as const } }),
      });
    })
    .post("/settings/root-folders", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const module = formValue(form, "module");
      const path = formValue(form, "path")?.trim() ?? "";
      if (!isLibraryModule(module) || path === "") {
        return rejectedAdd(deps, "root-folders", form, "Choose a module and enter an absolute path.");
      }
      try {
        createLibraryRepository(deps.db).addRootFolder(module, path);
      } catch (error) {
        deps.logger.error("root folder add failed", { module, path, error });
        return rejectedAdd(deps, "root-folders", form, "Could not add that root folder.");
      }
      deps.logger.info("root folder added", { module, path });
      return redirectWithFlash("/settings?section=root-folders", {
        type: "success",
        message: "Root folder added.",
      });
    })
    .post("/settings/root-folders/:id/delete", ({ params }): Response => {
      const id = Number(params.id);
      const library = createLibraryRepository(deps.db);
      const folders = NAV_ORDER_MODULES.flatMap((module) => library.findRootFolders(module));
      const folder = folders.find((candidate) => candidate.id === id);
      if (folder === undefined) {
        return errorPage(
          deps,
          "Root folder not found",
          "That root folder has already been removed.",
          404,
          undefined,
          "/settings",
        );
      }
      const token = registerSnapshot({ kind: "rootFolder", folder });
      library.deleteRootFolder(id);
      deps.logger.info("root folder removed", { id, path: folder.path });
      return redirectWithFlash("/settings?section=root-folders", {
        type: "success",
        message: "Root folder removed.",
        action: { href: `/undo/${token}`, label: "Undo", method: "post" },
      });
    })
    .post("/settings/quality-profiles", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const name = formValue(form, "name")?.trim() ?? "";
      const mediaType = formValue(form, "mediaType");
      if (name === "" || !isLibraryModule(mediaType)) {
        return rejectedAdd(deps, "quality-profiles", form, "Enter a name and choose a media type.");
      }
      const template = defaultProfileFor(mediaType);
      const created = createReleasesRepository(deps.db).createQualityProfile({
        name,
        mediaType,
        qualities: template.qualities,
        codecPreference: template.codecPreference,
        hdrPreference: template.hdrPreference,
        languages: template.languages,
        cutoff: template.cutoff,
        qualityDelays: template.qualityDelays,
      });
      deps.logger.info("quality profile created", { name, mediaType });
      return redirectWithFlash(`/settings/quality-profiles/${String(created.id)}`, {
        type: "success",
        message: `Quality profile "${name}" created.`,
      });
    })
    .get("/settings/quality-profiles/:id", ({ params }): Response => {
      const repository = createReleasesRepository(deps.db);
      const profile = repository.findQualityProfile(Number(params.id));
      if (profile === null) {
        return profileNotFound(deps);
      }
      const body = profileEditor({
        profile,
        formats: repository.listCustomFormats(),
        globalDelay: readCoreSettings(deps.settings).delayMinutes,
        draft: {
          name: profile.name,
          ladder: storedLadder(profile),
          languages: profile.languages,
          preferences: profile,
          scores: new Map(profile.formatScores.map((entry) => [entry.formatId, String(entry.score)])),
        },
      });
      const title = "Edit quality profile";
      return page(deps, body, title, "/settings", 200, undefined, PROFILE_TRAIL, "decides");
    })
    .post("/settings/quality-profiles/:id", async ({ params, request }): Promise<Response> => {
      const id = Number(params.id);
      const form = await request.formData();
      const repository = createReleasesRepository(deps.db);
      const profile = repository.findQualityProfile(id);
      if (profile === null) {
        return profileNotFound(deps);
      }
      return submitProfile(deps, repository, profile, form);
    })
    .post("/settings/quality-profiles/:id/delete", ({ params }): Response => {
      const id = Number(params.id);
      const repository = createReleasesRepository(deps.db);
      const profile = repository.findQualityProfile(id);
      const removed = repository.deleteQualityProfile(id);
      if (profile === null || removed === null) {
        return errorPage(
          deps,
          "Quality profile not found",
          "That profile has already been removed.",
          404,
          undefined,
          "/settings",
        );
      }
      const token = registerSnapshot({ kind: "qualityProfile", name: profile.name, removed });
      deps.logger.info("quality profile deleted", { id });
      return redirectWithFlash("/settings?section=quality-profiles", {
        type: "success",
        message: "Quality profile deleted.",
        action: { href: `/undo/${token}`, label: "Undo", method: "post" },
      });
    })
    .post("/settings/custom-formats", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const name = formValue(form, "name")?.trim() ?? "";
      if (name === "") {
        return rejectedAdd(deps, "custom-formats", form, "Enter a name for the format.");
      }
      createReleasesRepository(deps.db).createCustomFormat({
        name,
        conditions: conditionsFromForm(form),
      });
      deps.logger.info("custom format created", { name });
      return redirectWithFlash("/settings?section=custom-formats", {
        type: "success",
        message: `Custom format "${name}" created.`,
      });
    })
    .get("/settings/custom-formats/:id/edit", ({ params }): Response => {
      const id = Number(params.id);
      const format = createReleasesRepository(deps.db).findCustomFormat(id);
      if (format === null) {
        return errorPage(deps, "Custom format not found", "That format no longer exists.", 404, undefined, "/settings");
      }
      const body = asString(
        <div class="settings">
          {sectionNav("custom-formats")}
          <div class="settings__panel">
            <article class="card">
              <div class="section-head">
                <h2 class="card__title">Edit custom format</h2>
              </div>
              <form method="post" action={`/settings/custom-formats/${String(format.id)}/edit`} class="form form--wide">
                {customFormatFormFields(format.conditions, format.name)}
                <div class="form__actions">
                  <button type="submit" class="button button--primary">
                    Save format
                  </button>
                  <a href="/settings?section=custom-formats" class="button button--ghost">
                    Cancel
                  </a>
                </div>
              </form>
            </article>
          </div>
        </div>,
      );
      return page(deps, body, "Edit custom format", "/settings", 200, undefined, FORMAT_TRAIL);
    })
    .post("/settings/custom-formats/:id/edit", async ({ params, request }): Promise<Response> => {
      const id = Number(params.id);
      const form = await request.formData();
      const name = formValue(form, "name")?.trim() ?? "";
      const format = createReleasesRepository(deps.db).findCustomFormat(id);
      if (format === null) {
        return errorPage(deps, "Custom format not found", "That format no longer exists.", 404, undefined, "/settings");
      }
      if (name === "") {
        return page(
          deps,
          asString(
            <div class="card">
              <h2 class="card__title">Format not saved</h2>
              <p class="form__error">Name is required.</p>
              <a class="button" href={`/settings/custom-formats/${String(id)}/edit`}>
                Back
              </a>
            </div>,
          ),
          "Custom format",
          "/settings",
          400,
          undefined,
          FORMAT_TRAIL,
        );
      }
      createReleasesRepository(deps.db).updateCustomFormat(id, {
        name,
        conditions: conditionsFromForm(form),
      });
      deps.logger.info("custom format updated", { id });
      return redirectWithFlash("/settings?section=custom-formats", {
        type: "success",
        message: `Custom format "${name}" saved.`,
      });
    })
    .post("/settings/custom-formats/:id/delete", ({ params }): Response => {
      const id = Number(params.id);
      const repository = createReleasesRepository(deps.db);
      const format = repository.findCustomFormat(id);
      const token = format === null ? undefined : registerSnapshot({ kind: "customFormat", format });
      const removed = repository.deleteCustomFormat(id);
      if (!removed) {
        return errorPage(
          deps,
          "Custom format not found",
          "That format has already been removed.",
          404,
          undefined,
          "/settings",
        );
      }
      deps.logger.info("custom format deleted", { id });
      return redirectWithFlash("/settings?section=custom-formats", {
        type: "success",
        message: "Custom format deleted.",
        ...(token === undefined ? {} : { action: { href: `/undo/${token}`, label: "Undo", method: "post" as const } }),
      });
    })
    .post("/settings/jobs/:name/run", async ({ params }): Promise<Response> => {
      const { name } = params;
      if (typeof name !== "string" || name.length === 0) {
        return errorPage(deps, "Invalid job", "A job name is required.", 400, undefined, "/settings");
      }
      if (deps.jobs === undefined) {
        return errorPage(deps, "Jobs unavailable", "The scheduler is not configured.", 500, undefined, "/settings");
      }
      const label = deps.jobs.list().find((job) => job.name === name)?.label ?? name;
      try {
        await deps.jobs.run(name);
      } catch (error) {
        deps.logger.error("manual job run failed", { job: name, error });
        return redirectWithFlash("/settings?section=jobs", {
          type: "error",
          message: `"${label}" failed. Check the job configuration and logs, then run it again.`,
        });
      }
      deps.logger.info("manual job run triggered", { job: name });
      return redirectWithFlash("/settings?section=jobs", {
        type: "success",
        message: `"${label}" started.`,
      });
    })
    .post("/settings/blocklist/:id/remove", async ({ params, request }): Promise<Response> => {
      const id = Number(params.id);
      const repository = createReleasesRepository(deps.db);
      const entry = repository.listBlocklist().find((row) => row.id === id);
      if (entry === undefined || !repository.removeFromBlocklist(id)) {
        return errorPage(
          deps,
          "Blocked release not found",
          "That release has already been unblocked.",
          404,
          undefined,
          "/settings",
        );
      }
      deps.logger.info("release unblocked", { id });
      const unblocked = {
        itemId: entry.item_id,
        releaseTitle: entry.release_title,
        indexerId: entry.indexer_id,
        reason: entry.reason,
        createdAt: entry.created_at,
      };
      recordBlockEvent(
        {
          downloads: createDownloadRepository(deps.db),
          library: createLibraryRepository(deps.db),
        },
        "release_unblocked",
        {
          itemId: unblocked.itemId,
          episodeId: null,
          releaseTitle: unblocked.releaseTitle,
          reason: unblocked.reason,
        },
      );
      const token = registerSnapshot({ kind: "blocklist", entries: [unblocked] });
      const form = request.headers.has("content-type") ? await request.formData() : null;
      const listPage = form === null ? 1 : Number(formValue(form, "page") ?? "1");
      return redirectWithFlash(blockedReleasesPath(Number.isInteger(listPage) ? listPage : 1), {
        type: "success",
        message: repository.isBlocklisted(entry.release_title)
          ? `${entry.release_title} unblocked. It is still blocked by another entry in this list.`
          : `${entry.release_title} unblocked. Nothing was grabbed.`,
        ...undoAction(token, "Block again"),
      });
    })
    .post("/settings/blocklist/prune", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const days = Number(formValue(form, "days") ?? "");
      if (!Number.isInteger(days) || days < 0) {
        return redirectWithFlash("/settings?section=blocklist", {
          type: "error",
          message: "Enter a whole number of days (0 or more).",
        });
      }
      const removed = createReleasesRepository(deps.db).pruneBlocklistOlderThan(days);
      deps.logger.info("blocked releases pruned", { days, removed });
      return redirectWithFlash("/settings?section=blocklist", {
        type: "success",
        message: `Unblocked ${String(removed)} ${removed === 1 ? "release" : "releases"} blocked more than ${String(days)} days ago.`,
      });
    })
    .post("/settings/library/unmonitor-wanted", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const moduleField = formValue(form, "module")?.trim() ?? "";
      const scope = isLibraryModule(moduleField) ? moduleField : undefined;
      const from = formValue(form, "from") ?? "";
      const back = isLibraryModule(from) ? from : (scope ?? "movies");
      const missing = createWanted({ db: deps.db, settings: deps.settings }).missing(scope);
      const { token, message, ...counts } = unmonitorTargets(deps.db, missing, {
        module: scope ?? "both",
      });
      deps.logger.info("wanted items unmonitored", { module: scope ?? "both", ...counts });
      return redirectWithFlash(`${libraryFor(back).basePath}?filter=wanted`, {
        type: missing.length === 0 ? "info" : "success",
        message: missing.length === 0 ? "Nothing is wanted, so nothing was unmonitored." : message,
        ...undoAction(token),
      });
    })
    .get("/settings/about", (): Response =>
      page(
        deps,
        asString(
          <div class="settings">
            {sectionNav("about")}
            <div class="settings__panel">{aboutSettings(deps.settings)}</div>
          </div>,
        ),
        "About / credits",
        "/settings",
      ),
    );
}
