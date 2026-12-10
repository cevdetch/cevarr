/* eslint-disable import/max-dependencies -- shell routes compose the core services */
/* eslint-disable eslint/no-use-before-define -- settings forwarding functions reference each other */
import type { Elysia, AnyElysia } from "elysia";
import type { Database } from "bun:sqlite";
import type { Logger } from "../core/logging";
import type { ModuleManifest, NavEntry } from "../core/modules";
import type { SettingsService } from "../core/settings";
import { createLibraryRepository, type ItemSummary } from "../core/library/repository";
import type { createScanService } from "../core/library/scan";
import { createDownloadRepository } from "../core/downloads/repository";
import { createReleasesRepository, defaultMovieProfile, defaultTvProfile } from "../core/releases";
import { createIndexerRegistry } from "../core/indexers/registry";
import { escapeHtml, formatDateTime, frameCode, moduleHref } from "./html";
import { registerModuleNavigation, shellPage } from "./layout";
import { redirectWithFlash } from "./flash";
import {
  calendarControls,
  weekRange,
  weekView,
  monthView,
  type CalendarContext,
} from "./routes/calendar";
import { dashboardPage } from "./routes/dashboard";
import { settingsPage, sectionNav, aboutSettings, isSectionId } from "./routes/settings";
import { searchPage } from "./routes/search";
import { scanService, scanPage, scanSessionPage } from "./routes/scan";

export interface ShellRoutesDeps {
  readonly db: Database;
  readonly logger: Logger;
  readonly settings: SettingsService;
  readonly metadata: Parameters<typeof createScanService>[0]["metadata"];
  readonly nav?: readonly NavEntry[];
  readonly modules?: readonly ModuleManifest[];
  readonly jobs?: {
    readonly list: () => readonly { readonly name: string; readonly intervalMs?: number }[];
    readonly isRunning: (jobName: string) => boolean;
    readonly run: (jobName: string) => Promise<void>;
    readonly listRuns: (options?: {
      readonly jobName?: string;
      readonly limit?: number;
    }) => readonly {
      readonly jobName: string;
      readonly startedAt: string;
      readonly finishedAt: string | null;
      readonly status: string;
      readonly error: string | null;
    }[];
  };
}

function htmlResponse(body: string, status: number): Response {
  const response = new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      vary: "Cookie",
    },
  });
  return response;
}

// eslint-disable-next-line eslint/max-params -- page assembles shell responses; grouping params would add indirection
function page(
  deps: ShellRoutesDeps,
  body: string,
  title: string,
  active: string,
  status = 200,
  subtitle?: string,
): Response {
  return htmlResponse(
    shellPage(body, {
      title,
      active,
      subtitle,
      settings: deps.settings,
    }),
    status,
  );
}

// eslint-disable-next-line eslint/max-params -- errorPage carries deps, title, message and status
function errorPage(
  deps: ShellRoutesDeps,
  title: string,
  message: string,
  status: number,
): Response {
  return page(
    deps,
    `<div class="card card--quiet">
      <p class="error-code">${String(status)}</p>
      <h2 class="card__title">${escapeHtml(title)}</h2>
      <p class="error-message">${escapeHtml(message)}</p>
      <a class="button" href="/">Back to dashboard</a>
    </div>`,
    title,
    "/",
    status,
  );
}

function calendarMessage(deps: ShellRoutesDeps, message: string): Response {
  return errorPage(deps, "Calendar", message, 400);
}

function formValue(form: { readonly get: (name: string) => unknown }, name: string): string | null {
  const value = form.get(name);
  return typeof value === "string" ? value : null;
}

export function withShellRoutes(app: Elysia, deps: ShellRoutesDeps): AnyElysia {
  registerModuleNavigation(deps.settings, deps.nav ?? []);
  const timezone = (): string => deps.settings.get("general.timezone") ?? "UTC";

  return app
    .get("/", (): Response =>
      page(
        deps,
        dashboardPage({
          deps,
          formatDate: (date) => {
            const year = date.getUTCFullYear();
            const month = String(date.getUTCMonth() + 1).padStart(2, "0");
            const day = String(date.getUTCDate()).padStart(2, "0");
            return `${year}-${month}-${day}`;
          },
          formatDay: (date, tz) =>
            new Intl.DateTimeFormat("en-GB", {
              day: "numeric",
              month: "short",
              timeZone: tz,
            }).format(new Date(date ?? "")),
          formatDateTime: (createdAt, tz) =>
            new Intl.DateTimeFormat("en-GB", {
              dateStyle: "medium",
              timeStyle: "short",
              timeZone: tz,
            }).format(new Date(createdAt)),
        }),
        "Dashboard",
        "/",
        200,
        "Contact sheet of the library",
      ),
    )
    .get("/calendar", ({ request }): Response => {
      const url = new URL(request.url);
      const monitored = url.searchParams.get("monitored") === "true";
      const view = url.searchParams.get("view") === "month" ? "month" : "week";
      const dateRaw = url.searchParams.get("date");
      const referenceDate = dateRaw === null ? new Date() : new Date(`${dateRaw}T00:00:00Z`);
      if (Number.isNaN(referenceDate.getTime())) {
        return calendarMessage(deps, "That date could not be read. Pick a date and try again.");
      }

      const { from, to } = weekRange(referenceDate);
      const context: CalendarContext = {
        deps,
        from,
        to,
        monitored,
        timezone: timezone(),
      };
      const body = `${calendarControls({
        view,
        referenceDate,
        monitored,
        from,
        to,
      })}
      ${view === "week" ? weekView(context) : monthView(context)}`;

      return page(
        deps,
        body,
        "Calendar",
        "/calendar",
        200,
        view === "week" ? "This week's transmissions" : "Month at a glance",
      );
    })
    .get("/history", ({ request }): Response => {
      const url = new URL(request.url);
      const itemIdRaw = url.searchParams.get("itemId");
      const itemId =
        itemIdRaw === null || itemIdRaw.trim() === "" || Number.isNaN(Number(itemIdRaw))
          ? undefined
          : Number(itemIdRaw);
      const limitRaw = url.searchParams.get("limit");
      const limit = limitRaw === null ? 50 : Math.max(1, Math.min(200, Number(limitRaw) || 50));
      const offsetRaw = url.searchParams.get("offset");
      const offset = offsetRaw === null ? 0 : Math.max(0, Number(offsetRaw) || 0);

      const downloads = createDownloadRepository(deps.db);
      const library = createLibraryRepository(deps.db);
      const history = downloads.listHistory({ itemId, limit, offset });

      const rows = history
        .map((event) => {
          const item = event.itemId === null ? null : library.findItemById(event.itemId);
          const href = item === null ? null : moduleHref(item.module, item.id);
          let title: string;
          if (item === null) {
            title = event.itemId === null ? "—" : `Item ${String(event.itemId)}`;
          } else {
            // eslint-disable-next-line eslint/prefer-destructuring -- item narrowed to non-null here
            title = item.title;
          }
          const details = Object.entries(event.data)
            .filter(([key]) => key !== "title")
            .slice(0, 3)
            .map(
              ([key, value]) =>
                `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`,
            )
            .join(" · ");
          return `<tr>
            <td>${escapeHtml(formatDateTime(event.createdAt, timezone()))}</td>
            <td><span class="badge">${escapeHtml(event.eventType)}</span></td>
            <td>${
              href === null
                ? escapeHtml(title)
                : `<a href="${escapeHtml(href)}">${escapeHtml(title)}</a>`
            }</td>
            <td class="table__mono">${escapeHtml(details === "" ? "—" : details)}</td>
          </tr>`;
        })
        .join("");

      const query = (nextOffset: number): string =>
        `/history?limit=${String(limit)}&offset=${String(nextOffset)}${itemId === undefined ? "" : `&itemId=${String(itemId)}`}`;

      const body = `<article class="card">
        <div class="section-head">
          <h2 class="card__title">History</h2>
          <span class="section-head__meta">${String(history.length)} events</span>
        </div>
        <form method="get" action="/history" class="toolbar">
          <div class="form">
            <div class="form__field">
              <label class="form__label" for="history-item-id">Item ID</label>
              <input
                id="history-item-id"
                name="itemId"
                type="number"
                min="1"
                class="form__control"
                value="${escapeHtml(itemIdRaw ?? "")}"
              />
            </div>
          </div>
          <div class="toolbar__actions">
            <button type="submit" class="button">Filter</button>
            <a href="/history" class="button button--ghost">Reset</a>
          </div>
        </form>
        <div class="table-wrap">
          <table class="table mt-4">
            <thead><tr><th>When</th><th>Event</th><th>Item</th><th>Details</th></tr></thead>
            <tbody>${rows.length === 0 ? `<tr><td colspan="4" class="text-muted">No history events recorded.</td></tr>` : rows}</tbody>
          </table>
        </div>
        <div class="pagination">
          <span>Showing ${String(history.length)} events from offset ${String(offset)}</span>
          <span class="pagination__links">
            ${offset > 0 ? `<a class="button button--small" href="${query(Math.max(0, offset - limit))}">Newer</a>` : ""}
            ${history.length === limit ? `<a class="button button--small" href="${query(offset + limit)}">Older</a>` : ""}
          </span>
        </div>
      </article>`;

      return page(deps, body, "History", "/history", 200, "Everything Cevarr has done");
    })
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
    })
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
          `<div class="card"><h2 class="card__title">Nothing to save</h2><p class="text-muted">Fill in a field before saving.</p><a class="button" href="/settings">Back to settings</a></div>`,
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
          `<div class="card"><h2 class="card__title">Could not save</h2><p class="form__error">${escapeHtml(error instanceof Error ? error.message : "Unknown setting.")}</p><a class="button" href="/settings">Back to settings</a></div>`,
          "Settings",
          "/settings",
          400,
        );
      }

      deps.logger.info("settings saved", { keys: pairs.map(([pairKey]) => pairKey) });
      return redirectWithFlash("/", { type: "success", message: "Settings saved." });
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
          `<div class="card"><h2 class="card__title">Indexer not added</h2><p class="form__error">Name and URL are required.</p><a class="button" href="/settings?section=indexers">Back</a></div>`,
          "Indexers",
          "/settings",
          400,
        );
      }
      const mediaScope =
        mediaScopeRaw === "movies" || mediaScopeRaw === "tv" ? mediaScopeRaw : "both";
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
        return page(
          deps,
          `<div class="card"><h2 class="card__title">Indexer not added</h2><p class="form__error">${escapeHtml(error instanceof Error ? error.message : "Unknown error.")}</p><a class="button" href="/settings?section=indexers">Back</a></div>`,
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
    .post("/settings/indexers/:id/delete", ({ params }): Response => {
      const id = Number(params.id);
      const registry = createIndexerRegistry(deps.db, deps.logger, deps.settings);
      const indexer = registry.findById(id);
      if (indexer === null) {
        return errorPage(deps, "Indexer not found", "That indexer has already been removed.", 404);
      }
      registry.remove(id);
      deps.logger.info("indexer removed", { id });
      return redirectWithFlash("/settings?section=indexers", {
        type: "success",
        message: `Indexer "${indexer.name}" removed.`,
      });
    })
    .post("/settings/indexers/:id/test", async ({ params }): Promise<Response> => {
      const id = Number(params.id);
      const registry = createIndexerRegistry(deps.db, deps.logger, deps.settings);
      const adapter = registry.adapterFor(id);
      if (adapter === undefined) {
        return errorPage(deps, "Indexer not found", "That indexer has already been removed.", 404);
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
          `<div class="card"><h2 class="card__title">Client not added</h2><p class="form__error">Name and base URL are required.</p><a class="button" href="/settings?section=download-clients">Back</a></div>`,
          "Download clients",
          "/settings",
          400,
        );
      }
      try {
        createDownloadRepository(deps.db).createDownloadClient({
          name,
          type: "qbittorrent",
          baseUrl,
          username,
          password,
          categoryMap: [],
          pathMapping: [],
          enabled: true,
        });
      } catch (error) {
        return page(
          deps,
          `<div class="card"><h2 class="card__title">Client not added</h2><p class="form__error">${escapeHtml(error instanceof Error ? error.message : "Unknown error.")}</p><a class="button" href="/settings?section=download-clients">Back</a></div>`,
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
    .post("/settings/download-clients/:id/delete", ({ params }): Response => {
      const id = Number(params.id);
      const removed = createDownloadRepository(deps.db).deleteDownloadClient(id);
      if (!removed) {
        return errorPage(
          deps,
          "Download client not found",
          "That client has already been removed.",
          404,
        );
      }
      deps.logger.info("download client deleted", { id });
      return redirectWithFlash("/settings?section=download-clients", {
        type: "success",
        message: "Download client removed.",
      });
    })
    .post("/settings/root-folders", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const module = formValue(form, "module");
      const path = formValue(form, "path")?.trim() ?? "";
      if ((module !== "tv" && module !== "movies") || path === "") {
        return page(
          deps,
          `<div class="card"><h2 class="card__title">Folder not added</h2><p class="form__error">Choose a module and enter an absolute path.</p><a class="button" href="/settings?section=root-folders">Back</a></div>`,
          "Root folders",
          "/settings",
          400,
        );
      }
      try {
        createLibraryRepository(deps.db).addRootFolder(module, path);
      } catch (error) {
        return page(
          deps,
          `<div class="card"><h2 class="card__title">Folder not added</h2><p class="form__error">${escapeHtml(error instanceof Error ? error.message : "The path may already exist.")}</p><a class="button" href="/settings?section=root-folders">Back</a></div>`,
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
      const folders = [...library.findRootFolders("tv"), ...library.findRootFolders("movies")];
      const folder = folders.find((candidate) => candidate.id === id);
      if (folder === undefined) {
        return errorPage(
          deps,
          "Root folder not found",
          "That root folder has already been removed.",
          404,
        );
      }
      library.deleteRootFolder(id);
      deps.logger.info("root folder removed", { id, path: folder.path });
      return redirectWithFlash("/settings?section=root-folders", {
        type: "success",
        message: "Root folder removed.",
      });
    })
    .post("/settings/quality-profiles", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const name = formValue(form, "name")?.trim() ?? "";
      const mediaType = formValue(form, "mediaType");
      if (name === "" || (mediaType !== "tv" && mediaType !== "movies")) {
        return page(
          deps,
          `<div class="card"><h2 class="card__title">Profile not created</h2><p class="form__error">Enter a name and choose a media type.</p><a class="button" href="/settings?section=quality-profiles">Back</a></div>`,
          "Quality profiles",
          "/settings",
          400,
        );
      }
      const template = mediaType === "movies" ? defaultMovieProfile() : defaultTvProfile();
      createReleasesRepository(deps.db).createQualityProfile({
        name,
        mediaType,
        qualities: template.qualities,
        codecPreference: template.codecPreference,
        hdrPreference: template.hdrPreference,
        languages: template.languages,
        cutoff: template.cutoff,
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
        return errorPage(deps, "Quality profile not found", "That profile no longer exists.", 404);
      }
      const qualityRows = profile.qualities
        .map(
          (quality, index) => `<tr>
            <td class="table__num">${String(index + 1)}</td>
            <td>${escapeHtml(quality.resolution)}</td>
            <td>${escapeHtml(quality.source)}</td>
          </tr>`,
        )
        .join("");
      const body = `<div class="settings">
        ${sectionNav("quality-profiles")}
        <div class="settings__panel">
          <article class="card">
            <div class="section-head">
              <h2 class="card__title">Edit quality profile</h2>
              <span class="section-head__meta">${frameCode(profile.id)}</span>
            </div>
            <form method="post" action="/settings/quality-profiles/${String(profile.id)}" class="form form--wide">
              <div class="form__field">
                <label class="form__label" for="profile-name">Name</label>
                <input id="profile-name" name="name" class="form__control" required value="${escapeHtml(profile.name)}" />
              </div>
              <div class="form__field">
                <label class="form__label" for="profile-cutoff">Cutoff rank</label>
                <input id="profile-cutoff" name="cutoff" type="number" min="1" max="${String(profile.qualities.length)}" class="form__control" value="${String(profile.cutoff + 1)}" required />
                <p class="form__hint">Stops upgrades once a file reaches this rank. Rank 1 is the top of the ladder.</p>
              </div>
              <h3 class="card__title">Qualities</h3>
              <div class="table-wrap">
                <table class="table">
                  <thead><tr><th class="table__num">#</th><th>Resolution</th><th>Source</th></tr></thead>
                  <tbody>${qualityRows.length === 0 ? `<tr><td colspan="3" class="text-muted">No qualities.</td></tr>` : qualityRows}</tbody>
                </table>
              </div>
              <p class="form__hint">Codec, HDR and language preferences are kept from the media-type template.</p>
              <div class="form__actions">
                <button type="submit" class="button button--primary">Save profile</button>
                <a href="/settings?section=quality-profiles" class="button button--ghost">Back to profiles</a>
              </div>
            </form>
          </article>
        </div>
      </div>`;
      return page(deps, body, "Edit quality profile", "/settings");
    })
    .post("/settings/quality-profiles/:id", async ({ params, request }): Promise<Response> => {
      const id = Number(params.id);
      const form = await request.formData();
      const name = formValue(form, "name")?.trim() ?? "";
      const cutoffRaw = Number(formValue(form, "cutoff") ?? "1");
      const profile = createReleasesRepository(deps.db).findQualityProfile(id);
      if (profile === null) {
        return errorPage(deps, "Quality profile not found", "That profile no longer exists.", 404);
      }
      if (name === "") {
        return page(
          deps,
          `<div class="card"><h2 class="card__title">Profile not saved</h2><p class="form__error">Name is required.</p><a class="button" href="/settings/quality-profiles/${String(id)}">Back</a></div>`,
          "Quality profile",
          "/settings",
          400,
        );
      }
      const cutoff = Number.isFinite(cutoffRaw)
        ? Math.max(0, Math.min(profile.qualities.length - 1, Math.trunc(cutoffRaw) - 1))
        : profile.cutoff;
      createReleasesRepository(deps.db).updateQualityProfile(id, { name, cutoff });
      deps.logger.info("quality profile updated", { id });
      return redirectWithFlash("/settings?section=quality-profiles", {
        type: "success",
        message: `Quality profile "${name}" saved.`,
      });
    })
    .post("/settings/quality-profiles/:id/delete", ({ params }): Response => {
      const id = Number(params.id);
      const removed = createReleasesRepository(deps.db).deleteQualityProfile(id);
      if (!removed) {
        return errorPage(
          deps,
          "Quality profile not found",
          "That profile has already been removed.",
          404,
        );
      }
      deps.logger.info("quality profile deleted", { id });
      return redirectWithFlash("/settings?section=quality-profiles", {
        type: "success",
        message: "Quality profile deleted.",
      });
    })
    .post("/settings/jobs/:name/run", async ({ params }): Promise<Response> => {
      const { name } = params;
      if (typeof name !== "string" || name.length === 0) {
        return errorPage(deps, "Invalid job", "A job name is required.", 400);
      }
      if (deps.jobs === undefined) {
        return errorPage(deps, "Jobs unavailable", "The scheduler is not configured.", 500);
      }
      try {
        await deps.jobs.run(name);
      } catch (error) {
        deps.logger.error("manual job run failed", { job: name, error });
        return redirectWithFlash("/settings?section=jobs", {
          type: "error",
          message: `Job "${name}" failed: ${error instanceof Error ? error.message : "unknown error"}`,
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
      const removed = createReleasesRepository(deps.db).removeFromBlocklist(id);
      if (!removed) {
        return errorPage(
          deps,
          "Blocklist entry not found",
          "That entry has already been removed.",
          404,
        );
      }
      deps.logger.info("blocklist entry removed", { id });
      return redirectWithFlash("/settings?section=blocklist", {
        type: "success",
        message: "Blocklist entry removed.",
      });
    })
    .get("/settings/about", (): Response =>
      page(
        deps,
        `<div class="settings">${sectionNav("about")}<div class="settings__panel">${aboutSettings(deps.settings)}</div></div>`,
        "About / credits",
        "/settings",
      ),
    )
    .get("/scan", (): Response =>
      page(deps, scanPage(deps), "Library scan", "/scan", 200, "Match files against TMDB"),
    )
    .post("/scan/start", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const moduleRaw = formValue(form, "module");
      const rootFolderIdRaw = formValue(form, "rootFolderId");
      if (
        (moduleRaw !== "tv" && moduleRaw !== "movies") ||
        rootFolderIdRaw === null ||
        rootFolderIdRaw.trim() === ""
      ) {
        return errorPage(deps, "Scan not started", "Choose a module and a root folder.", 400);
      }
      const module = moduleRaw;
      const rootFolderId = Number(rootFolderIdRaw);
      const folders = createLibraryRepository(deps.db).findRootFolders(module);
      if (!folders.some((folder) => folder.id === rootFolderId)) {
        return errorPage(
          deps,
          "Scan not started",
          "That root folder does not belong to the chosen module.",
          400,
        );
      }
      try {
        const sessionId = scanService(deps).startScan({ rootFolderId, module });
        deps.logger.info("scan started", { sessionId, module });
        return redirectWithFlash(`/scan/${String(sessionId)}`, {
          type: "success",
          message: "Scan session created. Execute it to list candidates.",
        });
      } catch (error) {
        deps.logger.error("scan start failed", { module, rootFolderId, error });
        return errorPage(
          deps,
          "Scan not started",
          error instanceof Error ? error.message : "Unknown error.",
          500,
        );
      }
    })
    .get("/scan/:sessionId", ({ params }): Response => {
      const sessionId = Number(params.sessionId);
      const service = scanService(deps);
      const session = service.getSession(sessionId);
      if (session === null) {
        return errorPage(
          deps,
          "Scan session not found",
          "That scan session no longer exists.",
          404,
        );
      }
      const results = service.listResults(sessionId);
      return page(deps, scanSessionPage(session, results), "Scan session", "/scan");
    })
    .post("/scan/:sessionId/execute", async ({ params }): Promise<Response> => {
      const sessionId = Number(params.sessionId);
      try {
        await scanService(deps).executeScan(sessionId);
      } catch (error) {
        deps.logger.error("scan execution failed", { sessionId, error });
        return errorPage(
          deps,
          "Scan failed",
          error instanceof Error ? error.message : "Unknown error.",
          500,
        );
      }
      deps.logger.info("scan completed", { sessionId });
      return redirectWithFlash(`/scan/${String(sessionId)}`, {
        type: "success",
        message: "Scan completed. Review the remaining matches.",
      });
    })
    .post("/scan/:sessionId/results/:resultId/confirm", ({ params }): Response => {
      const resultId = Number(params.resultId);
      const sessionId = Number(params.sessionId);
      const service = scanService(deps);
      const results = service.listResults(sessionId);
      const result = results.find((candidate) => candidate.id === resultId);
      if (result === undefined) {
        return errorPage(deps, "Scan result not found", "That result no longer exists.", 404);
      }
      service.confirmResult({
        resultId,
        matchedProviderId: result.matchedProviderId,
        matchedTitle: result.matchedTitle,
        matchedYear: result.matchedYear,
        matchedType: result.matchedType === "movie" ? "movie" : "series",
      });
      deps.logger.info("scan result confirmed", { resultId });
      return redirectWithFlash(`/scan/${String(sessionId)}`, {
        type: "success",
        message: "Match confirmed.",
      });
    })
    .post("/scan/:sessionId/results/:resultId/skip", ({ params }): Response => {
      const sessionId = Number(params.sessionId);
      const resultId = Number(params.resultId);
      scanService(deps).skipResult(resultId);
      deps.logger.info("scan result skipped", { resultId });
      return redirectWithFlash(`/scan/${String(sessionId)}`, {
        type: "info",
        message: "Match skipped.",
      });
    });
}
