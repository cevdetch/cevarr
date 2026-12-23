/* eslint-disable import/max-dependencies -- settings routes compose the core services */
/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { Elysia, AnyElysia } from "elysia";
import type { Database } from "bun:sqlite";
import type { Logger } from "../../core/logging";
import type { ModuleManifest } from "../../core/modules";
import type { SettingsService } from "../../core/settings";
import { createDownloadRepository } from "../../core/downloads/repository";
import { createQbittorrentAdapter } from "../../core/downloads/qbittorrent";
import { createIndexerRegistry } from "../../core/indexers/registry";
import { createLibraryRepository } from "../../core/library/repository";
import {
  createReleasesRepository,
  defaultProfileFor,
  isCustomFormatCondition,
  type CustomFormatCondition,
} from "../../core/releases";
import { asString, escapeHtml, frameCode } from "../html";
import { redirectWithFlash } from "../flash";
import { registerSnapshot } from "../../core/undo";
import {
  aboutSettings,
  customFormatFormFields,
  downloadClientEditPage,
  indexerEditPage,
  isSectionId,
  sectionNav,
  settingsPage,
  type JobsBridge,
} from "./settings";
import { errorPage, formValue, page } from "./responses";
import {
  categoryField,
  isLibraryModule,
  libraryFor,
  LIBRARY_MODULES,
  NAV_ORDER_MODULES,
} from "../../core/libraries";

export interface SettingsRoutesDeps {
  readonly db: Database;
  readonly logger: Logger;
  readonly settings: SettingsService;
  readonly modules?: readonly ModuleManifest[];
  readonly jobs?: JobsBridge;
}

function categoryMapFromForm(form: {
  readonly get: (name: string) => unknown;
}): { readonly module: string; readonly category: string }[] {
  const entries = LIBRARY_MODULES.map((module) => ({
    module,
    category: formValue(form, categoryField(module))?.trim() ?? "",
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

function conditionsFromForm(form: {
  readonly get: (name: string) => unknown;
}): readonly CustomFormatCondition[] {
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

export function withSettingsRoutes(app: AnyElysia, deps: SettingsRoutesDeps): AnyElysia {
  const routes = app as Elysia;
  return routes
    .get("/settings", ({ request }): Response => {
      const url = new URL(request.url);
      const section = url.searchParams.get("section");
      const body = settingsPage({
        section: isSectionId(section) ? section : "general",
        settings: deps.settings,
        modules: deps.modules ?? [],
        db: deps.db,
        jobs: deps.jobs,
        logger: deps.logger,
      });
      return page(deps, body, "Settings", "/settings", 200, "Wiring, sources and standards");
    })
    .post("/settings", async ({ request, set }): Promise<Response> => {
      const form = await request.formData();
      const key = formValue(form, "key");
      const value = formValue(form, "value");
      const pairs: [string, string][] = [];

      if (key !== null && value !== null) {
        pairs.push([key, value]);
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
      if (key !== null && key.startsWith("metadata.")) {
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
        return page(
          deps,
          asString(
            <div class="card">
              <h2 class="card__title">Indexer not added</h2>
              <p class="form__error">Name and URL are required.</p>
              <a class="button" href="/settings?section=indexers">
                Back
              </a>
            </div>,
          ),
          "Indexers",
          "/settings",
          400,
        );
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
        });
      } catch (error) {
        deps.logger.error("indexer add failed", { name, url, error });
        return page(
          deps,
          asString(
            <div class="card">
              <h2 class="card__title">Indexer not added</h2>
              <p class="form__error">Could not add that indexer.</p>
              <a class="button" href="/settings?section=indexers">
                Back
              </a>
            </div>,
          ),
          "Indexers",
          "/settings",
          400,
        );
      }
      deps.logger.info("indexer added", { name, mediaScope });
      return redirectWithFlash("/settings?section=indexers", {
        type: "success",
        message: `Indexer "${name}" added.`,
      });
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
        indexerEditPage({ indexer, error: null }),
        "Edit indexer",
        "/settings",
        200,
        "Indexers",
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
      if (name === "" || url === "") {
        return page(
          deps,
          indexerEditPage({
            indexer: { ...existing, name, url, mediaScope: mediaScopeRaw },
            error: "Name and URL are required.",
          }),
          "Edit indexer",
          "/settings",
          400,
          "Indexers",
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
      });
      deps.logger.info("indexer updated", { id, name });
      return redirectWithFlash("/settings?section=indexers", {
        type: "success",
        message: `Indexer "${name}" updated.`,
      });
    })
    .post("/settings/indexers/:id/delete", ({ params }): Response => {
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
      const token = registerSnapshot({ kind: "indexer", indexer });
      registry.remove(id);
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
        const ok = await registry.test(id, adapter);
        return redirectWithFlash("/settings?section=indexers", {
          type: ok ? "success" : "error",
          message: ok ? "Indexer test passed." : "Indexer test failed. Check the URL and API key.",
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
      if (name === "" || baseUrl === "") {
        return page(
          deps,
          asString(
            <div class="card">
              <h2 class="card__title">Client not added</h2>
              <p class="form__error">Name and base URL are required.</p>
              <a class="button" href="/settings?section=download-clients">
                Back
              </a>
            </div>,
          ),
          "Download clients",
          "/settings",
          400,
        );
      }
      try {
        const repository = createDownloadRepository(deps.db);
        const created = repository.createDownloadClient({
          name,
          type: "qbittorrent",
          baseUrl,
          username,
          password,
          categoryMap: categoryMapFromForm(form),
          pathMapping: pathMappingFromForm(form),
          enabled: true,
        });
        if ((deps.settings.get("downloads.defaultClient") ?? "") === "") {
          deps.settings.set("downloads.defaultClient", String(created.id));
        }
      } catch (error) {
        deps.logger.error("download client add failed", { name, error });
        return page(
          deps,
          asString(
            <div class="card">
              <h2 class="card__title">Client not added</h2>
              <p class="form__error">Could not add that download client.</p>
              <a class="button" href="/settings?section=download-clients">
                Back
              </a>
            </div>,
          ),
          "Download clients",
          "/settings",
          400,
        );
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
        downloadClientEditPage({ client, error: null }),
        "Edit download client",
        "/settings",
        200,
        "Download clients",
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
          }),
          "Edit download client",
          "/settings",
          400,
          "Download clients",
        );
      }
      const password = formValue(form, "password") ?? "";
      repository.updateDownloadClient(id, {
        name,
        baseUrl,
        username: formValue(form, "username") ?? "",
        password: password === "" ? existing.password : password,
        categoryMap: categoryMapFromForm(form),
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
      const removeTorrent = form.get("removeTorrentAfterImport") === "on";
      deps.settings.set("imports.removeTorrentAfterImport", removeTorrent ? "true" : "false");
      const delayRaw = form.get("delayMinutes");
      const delayMinutes = typeof delayRaw === "string" ? Math.trunc(Number(delayRaw)) : 0;
      deps.settings.set(
        "downloads.delayMinutes",
        Number.isFinite(delayMinutes) && delayMinutes > 0 ? String(delayMinutes) : "0",
      );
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
        const adapter = createQbittorrentAdapter({
          baseUrl: client.baseUrl,
          username: client.username,
          password: client.password,
        });
        await adapter.login();
        const torrents = await adapter.listTorrents();
        return redirectWithFlash("/settings?section=download-clients", {
          type: "success",
          message: `Connected to "${client.name}". ${String(torrents.length)} torrent(s) visible.`,
        });
      } catch (error) {
        deps.logger.error("download client test failed", { id, error });
        return redirectWithFlash("/settings?section=download-clients", {
          type: "error",
          message: `Could not connect to "${client.name}". Check the URL and credentials.`,
        });
      }
    })
    .post("/settings/download-clients/:id/delete", ({ params }): Response => {
      const id = Number(params.id);
      const repository = createDownloadRepository(deps.db);
      const client = repository.findDownloadClient(id);
      const token =
        client === null ? undefined : registerSnapshot({ kind: "downloadClient", client });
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
        ...(token === undefined
          ? {}
          : { action: { href: `/undo/${token}`, label: "Undo", method: "post" as const } }),
      });
    })
    .post("/settings/root-folders", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const module = formValue(form, "module");
      const path = formValue(form, "path")?.trim() ?? "";
      if (!isLibraryModule(module) || path === "") {
        return page(
          deps,
          asString(
            <div class="card">
              <h2 class="card__title">Folder not added</h2>
              <p class="form__error">Choose a module and enter an absolute path.</p>
              <a class="button" href="/settings?section=root-folders">
                Back
              </a>
            </div>,
          ),
          "Root folders",
          "/settings",
          400,
        );
      }
      try {
        createLibraryRepository(deps.db).addRootFolder(module, path);
      } catch (error) {
        deps.logger.error("root folder add failed", { module, path, error });
        return page(
          deps,
          asString(
            <div class="card">
              <h2 class="card__title">Folder not added</h2>
              <p class="form__error">Could not add that root folder.</p>
              <a class="button" href="/settings?section=root-folders">
                Back
              </a>
            </div>,
          ),
          "Root folders",
          "/settings",
          400,
        );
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
        return page(
          deps,
          asString(
            <div class="card">
              <h2 class="card__title">Profile not created</h2>
              <p class="form__error">Enter a name and choose a media type.</p>
              <a class="button" href="/settings?section=quality-profiles">
                Back
              </a>
            </div>,
          ),
          "Quality profiles",
          "/settings",
          400,
        );
      }
      const template = defaultProfileFor(mediaType);
      createReleasesRepository(deps.db).createQualityProfile({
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
      return redirectWithFlash("/settings?section=quality-profiles", {
        type: "success",
        message: `Quality profile "${name}" created.`,
      });
    })
    .get("/settings/quality-profiles/:id", ({ params }): Response => {
      const id = Number(params.id);
      const profile = createReleasesRepository(deps.db).findQualityProfile(id);
      if (profile === null) {
        return errorPage(
          deps,
          "Quality profile not found",
          "That profile no longer exists.",
          404,
          undefined,
          "/settings",
        );
      }
      const qualityRows = profile.qualities
        .map((quality, index) =>
          asString(
            <tr>
              <td class="table__num">{String(index + 1)}</td>
              <td>{escapeHtml(quality.resolution)}</td>
              <td>{escapeHtml(quality.source)}</td>
              <td>
                <input
                  id={`quality-delay-${String(index)}`}
                  name={`qualityDelay_${String(index)}`}
                  type="number"
                  min="0"
                  step="1"
                  class="form__control"
                  value={String(profile.qualityDelays[index] ?? 0)}
                />
              </td>
            </tr>,
          ),
        )
        .join("");
      const scoreByFormatId = new Map(
        profile.formatScores.map((entry) => [entry.formatId, entry.score]),
      );
      const formatRows = createReleasesRepository(deps.db)
        .listCustomFormats()
        .map((format) => {
          const conditions =
            format.conditions.length === 0
              ? "no conditions"
              : format.conditions.map((c) => `${c.field} ${c.operator} "${c.value}"`).join(" AND ");
          return asString(
            <tr>
              <td>
                <strong>{escapeHtml(format.name)}</strong>
                <span class="table__sub">{escapeHtml(conditions)}</span>
              </td>
              <td>
                <input
                  id={`format-score-${String(format.id)}`}
                  name={`formatScore_${String(format.id)}`}
                  type="number"
                  step="1"
                  class="form__control"
                  value={String(scoreByFormatId.get(format.id) ?? 0)}
                />
              </td>
            </tr>,
          );
        })
        .join("");
      const body = asString(
        <div class="settings">
          {sectionNav("quality-profiles")}
          <div class="settings__panel">
            <article class="card">
              <div class="section-head">
                <h2 class="card__title">Edit quality profile</h2>
                <span class="section-head__meta">{frameCode(profile.id)}</span>
              </div>
              <form
                method="post"
                action={`/settings/quality-profiles/${String(profile.id)}`}
                class="form form--wide"
              >
                <div class="form__field">
                  <label class="form__label" for="profile-name">
                    Name
                  </label>
                  <input
                    id="profile-name"
                    name="name"
                    class="form__control"
                    required
                    value={profile.name}
                  />
                </div>
                <div class="form__field">
                  <label class="form__label" for="profile-cutoff">
                    Cutoff rank
                  </label>
                  <input
                    id="profile-cutoff"
                    name="cutoff"
                    type="number"
                    min="1"
                    max={String(profile.qualities.length)}
                    class="form__control"
                    value={String(profile.cutoff + 1)}
                    required
                  />
                  <p class="form__hint">
                    Stops upgrades once a file reaches this rank. Rank 1 is the top of the ladder.
                  </p>
                </div>
                <h3 class="card__title">Qualities</h3>
                <div class="table-wrap">
                  <table class="table">
                    <thead>
                      <tr>
                        <th class="table__num">#</th>
                        <th>{libraryFor(profile.mediaType).qualityLabels.resolution}</th>
                        <th>{libraryFor(profile.mediaType).qualityLabels.source}</th>
                        <th>Delay (min)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {qualityRows.length === 0 ? (
                        <tr>
                          <td colspan="4" class="text-muted">
                            No qualities.
                          </td>
                        </tr>
                      ) : (
                        qualityRows
                      )}
                    </tbody>
                  </table>
                </div>
                <p class="form__hint">
                  Codec, HDR and language preferences are kept from the media-type template. A
                  rung's delay holds below-cutoff releases of that quality as stopgaps until they
                  have been seen that long — 0 falls back to the global delay in Download clients.
                </p>
                <h3 class="card__title">Custom format scores</h3>
                <div class="table-wrap">
                  <table class="table">
                    <thead>
                      <tr>
                        <th>Format</th>
                        <th>Score</th>
                      </tr>
                    </thead>
                    <tbody>
                      {formatRows.length === 0 ? (
                        <tr>
                          <td colspan="2" class="text-muted">
                            No custom formats yet — create some under Custom formats.
                          </td>
                        </tr>
                      ) : (
                        formatRows
                      )}
                    </tbody>
                  </table>
                </div>
                <p class="form__hint">
                  Releases matching a format gain its score; higher totals rank first between equal
                  qualities. 0 leaves the format unattached.
                </p>
                <div class="form__actions">
                  <button type="submit" class="button button--primary">
                    Save profile
                  </button>
                  <a href="/settings?section=quality-profiles" class="button button--ghost">
                    Back to profiles
                  </a>
                </div>
              </form>
            </article>
          </div>
        </div>,
      );
      return page(deps, body, "Edit quality profile", "/settings");
    })
    .post("/settings/quality-profiles/:id", async ({ params, request }): Promise<Response> => {
      const id = Number(params.id);
      const form = await request.formData();
      const name = formValue(form, "name")?.trim() ?? "";
      const cutoffRaw = Number(formValue(form, "cutoff") ?? "1");
      const profile = createReleasesRepository(deps.db).findQualityProfile(id);
      if (profile === null) {
        return errorPage(
          deps,
          "Quality profile not found",
          "That profile no longer exists.",
          404,
          undefined,
          "/settings",
        );
      }
      if (name === "") {
        return page(
          deps,
          asString(
            <div class="card">
              <h2 class="card__title">Profile not saved</h2>
              <p class="form__error">Name is required.</p>
              <a class="button" href={`/settings/quality-profiles/${String(id)}`}>
                Back
              </a>
            </div>,
          ),
          "Quality profile",
          "/settings",
          400,
        );
      }
      const cutoff = Number.isFinite(cutoffRaw)
        ? Math.max(0, Math.min(profile.qualities.length - 1, Math.trunc(cutoffRaw) - 1))
        : profile.cutoff;
      const qualityDelays = profile.qualities.map((_quality, index) => {
        const raw = formValue(form, `qualityDelay_${String(index)}`);
        const parsed = raw === null ? 0 : Math.trunc(Number(raw));
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
      });
      const repository = createReleasesRepository(deps.db);
      repository.updateQualityProfile(id, { name, cutoff, qualityDelays });
      const scores = repository
        .listCustomFormats()
        .map((format) => {
          const raw = formValue(form, `formatScore_${String(format.id)}`);
          const parsed = raw === null ? 0 : Math.trunc(Number(raw));
          return { formatId: format.id, score: Number.isFinite(parsed) ? parsed : 0 };
        })
        .filter((entry) => entry.score !== 0);
      repository.setProfileFormatScores(id, scores);
      deps.logger.info("quality profile updated", { id });
      return redirectWithFlash("/settings?section=quality-profiles", {
        type: "success",
        message: `Quality profile "${name}" saved.`,
      });
    })
    .post("/settings/quality-profiles/:id/delete", ({ params }): Response => {
      const id = Number(params.id);
      const repository = createReleasesRepository(deps.db);
      const profile = repository.findQualityProfile(id);
      const token =
        profile === null ? undefined : registerSnapshot({ kind: "qualityProfile", profile });
      const removed = repository.deleteQualityProfile(id);
      if (!removed) {
        return errorPage(
          deps,
          "Quality profile not found",
          "That profile has already been removed.",
          404,
          undefined,
          "/settings",
        );
      }
      deps.logger.info("quality profile deleted", { id });
      return redirectWithFlash("/settings?section=quality-profiles", {
        type: "success",
        message: "Quality profile deleted.",
        ...(token === undefined
          ? {}
          : { action: { href: `/undo/${token}`, label: "Undo", method: "post" as const } }),
      });
    })
    .post("/settings/custom-formats", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const name = formValue(form, "name")?.trim() ?? "";
      if (name === "") {
        return page(
          deps,
          asString(
            <div class="card">
              <h2 class="card__title">Format not created</h2>
              <p class="form__error">Enter a name for the format.</p>
              <a class="button" href="/settings?section=custom-formats">
                Back
              </a>
            </div>,
          ),
          "Custom formats",
          "/settings",
          400,
        );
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
        return errorPage(
          deps,
          "Custom format not found",
          "That format no longer exists.",
          404,
          undefined,
          "/settings",
        );
      }
      const body = asString(
        <div class="settings">
          {sectionNav("custom-formats")}
          <div class="settings__panel">
            <article class="card">
              <div class="section-head">
                <h2 class="card__title">Edit custom format</h2>
                <span class="section-head__meta">{frameCode(format.id)}</span>
              </div>
              <form
                method="post"
                action={`/settings/custom-formats/${String(format.id)}/edit`}
                class="form form--wide"
              >
                {customFormatFormFields(format.conditions, format.name)}
                <div class="form__actions">
                  <button type="submit" class="button button--primary">
                    Save format
                  </button>
                  <a href="/settings?section=custom-formats" class="button button--ghost">
                    Back to formats
                  </a>
                </div>
              </form>
            </article>
          </div>
        </div>,
      );
      return page(deps, body, "Edit custom format", "/settings");
    })
    .post("/settings/custom-formats/:id/edit", async ({ params, request }): Promise<Response> => {
      const id = Number(params.id);
      const form = await request.formData();
      const name = formValue(form, "name")?.trim() ?? "";
      const format = createReleasesRepository(deps.db).findCustomFormat(id);
      if (format === null) {
        return errorPage(
          deps,
          "Custom format not found",
          "That format no longer exists.",
          404,
          undefined,
          "/settings",
        );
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
      const token =
        format === null ? undefined : registerSnapshot({ kind: "customFormat", format });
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
        ...(token === undefined
          ? {}
          : { action: { href: `/undo/${token}`, label: "Undo", method: "post" as const } }),
      });
    })
    .post("/settings/jobs/:name/run", async ({ params }): Promise<Response> => {
      const { name } = params;
      if (typeof name !== "string" || name.length === 0) {
        return errorPage(
          deps,
          "Invalid job",
          "A job name is required.",
          400,
          undefined,
          "/settings",
        );
      }
      if (deps.jobs === undefined) {
        return errorPage(
          deps,
          "Jobs unavailable",
          "The scheduler is not configured.",
          500,
          undefined,
          "/settings",
        );
      }
      try {
        await deps.jobs.run(name);
      } catch (error) {
        deps.logger.error("manual job run failed", { job: name, error });
        return redirectWithFlash("/settings?section=jobs", {
          type: "error",
          message: `Job "${name}" failed. Check the job configuration and logs, then run it again.`,
        });
      }
      deps.logger.info("manual job run triggered", { job: name });
      return redirectWithFlash("/settings?section=jobs", {
        type: "success",
        message: `Job "${name}" started.`,
      });
    })
    .post("/settings/blocklist/:id/remove", ({ params }): Response => {
      const id = Number(params.id);
      const repository = createReleasesRepository(deps.db);
      const blocklistEntry = repository.listBlocklist().find((entry) => entry.id === id);
      if (blocklistEntry === undefined) {
        return errorPage(
          deps,
          "Blocklist entry not found",
          "That entry has already been removed.",
          404,
          undefined,
          "/settings",
        );
      }
      const removed = repository.removeFromBlocklist(id);
      if (!removed) {
        return errorPage(
          deps,
          "Blocklist entry not found",
          "That entry has already been removed.",
          404,
          undefined,
          "/settings",
        );
      }
      deps.logger.info("blocklist entry removed", { id });
      const token = registerSnapshot({
        kind: "blocklist",
        entries: [
          {
            itemId: blocklistEntry.item_id,
            releaseTitle: blocklistEntry.release_title,
            indexerId: blocklistEntry.indexer_id,
            reason: blocklistEntry.reason,
          },
        ],
      });
      return redirectWithFlash("/settings?section=blocklist", {
        type: "success",
        message: "Blocklist entry removed.",
        action: { href: `/undo/${token}`, label: "Undo", method: "post" as const },
      });
    })
    .post("/settings/blocklist/prune", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const days = Number(formValue(form, "days") ?? "");
      if (!Number.isInteger(days) || days < 0) {
        return redirectWithFlash("/settings?section=blocklist", {
          type: "error",
          message: "Enter a whole number of days (0 or more) to prune by.",
        });
      }
      const removed = createReleasesRepository(deps.db).pruneBlocklistOlderThan(days);
      deps.logger.info("blocklist pruned", { days, removed });
      return redirectWithFlash("/settings?section=blocklist", {
        type: "success",
        message: `Pruned ${String(removed)} blocklist ${removed === 1 ? "entry" : "entries"} older than ${String(days)} days.`,
      });
    })
    .post("/settings/library/unmonitor-wanted", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const moduleField = formValue(form, "module")?.trim() ?? "";
      const scope = isLibraryModule(moduleField) ? moduleField : undefined;
      const library = createLibraryRepository(deps.db);
      const wantedIds = library.findWantedItemIds(scope);
      const previous = new Map<number, boolean>(wantedIds.map((id) => [id, true]));
      const count = library.unmonitorWanted(scope);
      deps.logger.info("wanted items unmonitored", { module: scope ?? "both", count });
      const token =
        count > 0
          ? registerSnapshot({
              kind: "monitor",
              module: scope ?? "both",
              previous,
            })
          : undefined;
      return redirectWithFlash("/settings?section=blocklist", {
        type: "success",
        message: `Unmonitored ${String(count)} wanted ${count === 1 ? "item" : "items"}.`,
        ...(token === undefined
          ? {}
          : { action: { href: `/undo/${token}`, label: "Undo", method: "post" as const } }),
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
