import type { Elysia, AnyElysia } from "elysia";
import type { Database } from "bun:sqlite";
import type { Logger } from "../core/logging";
import type { ModuleManifest, NavEntry } from "../core/modules";
import type { SettingsService } from "../core/settings";
import { createLibraryRepository } from "../core/library/repository";
import { registerModuleNavigation, shellPage } from "./layout";
import { redirectTo } from "../core/errors";

export interface ShellRoutesDeps {
  readonly db: Database;
  readonly logger: Logger;
  readonly settings: SettingsService;
  readonly nav?: readonly NavEntry[];
  readonly modules?: readonly ModuleManifest[];
}

const SECTIONS = [
  { id: "general", label: "General" },
  { id: "metadata", label: "Metadata" },
  { id: "indexers", label: "Indexers" },
  { id: "download-clients", label: "Download clients" },
  { id: "quality-profiles", label: "Quality profiles" },
  { id: "root-folders", label: "Root folders" },
  { id: "modules", label: "Modules" },
  { id: "about", label: "About / credits" },
] as const;

function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    return "";
  }
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function htmlResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

function mask(value: string | undefined): string {
  return value ?? "••••••••";
}

function redirectWithFlash(
  path: string,
  flash: { readonly type: string; readonly message: string },
): Response {
  const response = redirectTo(path);
  response.headers.append(
    "Set-Cookie",
    `cevarr_flash=${encodeURIComponent(JSON.stringify(flash))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5`,
  );
  return response;
}

function readAndClearFlash(
  cookieHeader: string | null,
): { readonly type: "success" | "error" | "info"; readonly message: string } | undefined {
  if (cookieHeader === null) {
    return undefined;
  }
  for (const part of cookieHeader.split(";")) {
    const [name, ..._rest] = part.split("=").map((segment) => segment.trim());
    if (name === "cevarr_flash") {
      const value = _rest.join("=");
      try {
        const parsed = JSON.parse(decodeURIComponent(value)) as unknown;
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          "type" in parsed &&
          "message" in parsed
        ) {
          const rawType = (parsed as { type: unknown }).type;
          const rawMessage = (parsed as { message: unknown }).message;
          if (
            typeof rawType === "string" &&
            typeof rawMessage === "string" &&
            (rawType === "success" || rawType === "error" || rawType === "info")
          ) {
            return { type: rawType, message: rawMessage };
          }
        }
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function generalSettings(settings: SettingsService, nav: string): string {
  return `
    <nav class="flex gap-2 mb-4" aria-label="Settings sections">${nav}</nav>
    <form method="post" action="/settings" class="form">
      <div class="form__field">
        <label class="form__label" for="app.name">App name</label>
        <input id="app.name" name="key" value="app.name" type="hidden" />
        <input
          id="app.name-value"
          name="value"
          class="form__control"
          value="${escapeHtml(settings.get("app.name") ?? "")}"
          required
        />
        <p class="form__hint">The name shown in the topbar and page titles.</p>
      </div>
      <div class="form__field">
        <label class="form__label" for="general.timezone">Timezone</label>
        <input id="general.timezone" name="key" value="general.timezone" type="hidden" />
        <input
          id="general.timezone-value"
          name="value"
          class="form__control"
          value="${escapeHtml(settings.get("general.timezone") ?? "")}"
          required
        />
        <p class="form__hint">Timezone used for calendar boundaries and scheduled jobs.</p>
      </div>
      <button type="submit" class="button button--primary">Save</button>
    </form>
  `;
}

function metadataSettings(settings: SettingsService, nav: string): string {
  const masked = settings.mask("metadata.tmdbApiKey");
  return `
    <nav class="flex gap-2 mb-4" aria-label="Settings sections">${nav}</nav>
    <form method="post" action="/settings" class="form">
      <div class="form__field">
        <label class="form__label" for="metadata.tmdbApiKey">TMDB API key</label>
        <input
          id="metadata.tmdbApiKey"
          name="key"
          value="metadata.tmdbApiKey"
          type="hidden"
        />
        <input
          id="metadata.tmdbApiKey-value"
          name="value"
          class="form__control"
          type="text"
          value="${escapeHtml(masked ?? "")}"
          readonly
        />
        <p class="form__hint">
          Stored value is masked in the UI. Enter a new key below to replace it.
        </p>
      </div>
      <div class="form__field">
        <label class="form__label" for="metadata.tmdbApiKey-new">New TMDB API key</label>
        <input
          id="metadata.tmdbApiKey-new"
          name="key"
          value="metadata.tmdbApiKey"
          type="hidden"
        />
        <input
          id="metadata.tmdbApiKey-new-value"
          name="value"
          class="form__control"
          type="password"
          placeholder="••••••••"
        />
        <p class="form__hint">Leave blank to keep the current key.</p>
      </div>
      <button type="button" class="button">Test connection</button>
      <button type="submit" class="button button--primary">Save</button>
    </form>
  `;
}

function placeholderSettings(section: string, nav: string): string {
  const labels: Record<string, string> = {
    indexers: "Indexers",
    "download-clients": "Download clients",
    "quality-profiles": "Quality profiles",
    "root-folders": "Root folders",
  };
  return `
    <nav class="flex gap-2 mb-4" aria-label="Settings sections">${nav}</nav>
    <article class="card">
      <h2 class="card__title">${escapeHtml(labels[section] ?? section)}</h2>
      <p class="text-muted">Placeholder — configured in a later ticket.</p>
    </article>
  `;
}

function aboutPlaceholder(nav: string): string {
  return `
    <nav class="flex gap-2 mb-4" aria-label="Settings sections">${nav}</nav>
    <article class="card">
      <h2 class="card__title">About / credits</h2>
      <p class="text-muted">See the About / credits tab.</p>
    </article>
  `;
}

function rootFoldersSettings(nav: string, db: Database): string {
  const repository = createLibraryRepository(db);
  const folders = [...repository.findRootFolders("movies"), ...repository.findRootFolders("tv")];
  const rows = folders
    .map(
      (folder) => `
      <tr>
        <td>${escapeHtml(folder.module)}</td>
        <td>${escapeHtml(folder.path)}</td>
        <td>
          <form method="post" action="/settings/root-folders/${folder.id}/delete" style="display:inline">
            <button type="submit" class="button button--danger">Delete</button>
          </form>
        </td>
      </tr>
    `,
    )
    .join("");

  return `
    <nav class="flex gap-2 mb-4" aria-label="Settings sections">${nav}</nav>
    <article class="card">
      <h2 class="card__title">Root folders</h2>
      <form method="post" action="/settings/root-folders" class="form">
        <div class="form__field">
          <label class="form__label" for="root-folder-module">Module</label>
          <select id="root-folder-module" name="module" class="form__control" required>
            <option value="movies">Movies</option>
            <option value="tv">TV</option>
          </select>
        </div>
        <div class="form__field">
          <label class="form__label" for="root-folder-path">Path</label>
          <input id="root-folder-path" name="path" class="form__control" required placeholder="/data/media/movies" />
        </div>
        <button type="submit" class="button button--primary">Add</button>
      </form>
      <table class="table">
        <thead>
          <tr><th>Module</th><th>Path</th><th></th></tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </article>
  `;
}

function modulesSettings(nav: string, modules: readonly ModuleManifest[]): string {
  const items =
    modules.length === 0
      ? `<p class="text-muted">No modules are active.</p>`
      : `<ul>
          ${modules
            .map((manifest) => {
              const requires =
                manifest.requires === undefined || manifest.requires.length === 0
                  ? ""
                  : `<p class="form__hint">
                      Requires: ${manifest.requires.map((id) => escapeHtml(id)).join(", ")}
                    </p>`;
              return `
                <li data-module-id="${escapeHtml(manifest.id)}">
                  <strong>${escapeHtml(manifest.name)}</strong>
                  <span class="text-muted">${escapeHtml(manifest.id)}</span>
                  ${requires}
                </li>
              `;
            })
            .join("")}
        </ul>`;

  return `
    <nav class="flex gap-2 mb-4" aria-label="Settings sections">${nav}</nav>
    <article class="card">
      <h2 class="card__title">Modules</h2>
      <p>
        Modules are chosen when Cevarr is installed. Activation is applied at boot, so
        changing it requires a config edit and a restart.
      </p>
      <p>
        To activate or deactivate a module, edit <code>cevarr.config.json</code> and restart
        Cevarr.
      </p>
      <h3>Active modules</h3>
      ${items}
    </article>
  `;
}

function settingsPage(options: {
  readonly section: (typeof SECTIONS)[number]["id"];
  readonly settings: SettingsService;
  readonly modules: readonly ModuleManifest[];
  readonly db: Database;
}): string {
  const { section, settings, modules, db } = options;
  const nav = SECTIONS.map(
    (item) => `
      <a
        href="/settings?section=${escapeHtml(item.id)}"
        class="button${item.id === section ? " button--primary" : ""}"
      >
        ${escapeHtml(item.label)}
      </a>
    `,
  ).join("");

  switch (section) {
    case "general": {
      return generalSettings(settings, nav);
    }
    case "metadata": {
      return metadataSettings(settings, nav);
    }
    case "modules": {
      return modulesSettings(nav, modules);
    }
    case "about": {
      return aboutPlaceholder(nav);
    }
    case "indexers":
    case "download-clients":
    case "quality-profiles": {
      return placeholderSettings(section, nav);
    }
    case "root-folders": {
      return rootFoldersSettings(nav, db);
    }
    default: {
      throw new Error(`Unknown settings section "${section as string}"`);
    }
  }
}

export function withShellRoutes(app: Elysia, deps: ShellRoutesDeps): AnyElysia {
  registerModuleNavigation(deps.settings, deps.nav ?? []);

  return app
    .get("/", ({ request }): Response => {
      const flash = readAndClearFlash(request.headers.get("cookie"));
      const body = `
        <p>Welcome to ${escapeHtml(deps.settings.get("app.name") ?? "Cevarr")}.</p>
        <p class="text-muted">Dashboard stub — recent history and upcoming releases appear here.</p>
      `;
      return htmlResponse(
        shellPage(body, { title: "Dashboard", active: "/", settings: deps.settings, flash }),
      );
    })
    .get("/settings", ({ request }): Response => {
      const url = new URL(request.url);
      const section = SECTIONS.find((s) => s.id === url.searchParams.get("section")) ?? SECTIONS[0];
      return htmlResponse(
        shellPage(
          settingsPage({
            section: section.id,
            settings: deps.settings,
            modules: deps.modules ?? [],
            db: deps.db,
          }),
          {
            title: "Settings",
            active: "/settings",
            settings: deps.settings,
          },
        ),
      );
    })
    .post("/settings", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const key = form.get("key");
      const value = form.get("value");

      if (typeof key !== "string" || typeof value !== "string") {
        return htmlResponse(
          shellPage("Invalid request.", {
            title: "Settings",
            active: "/settings",
            settings: deps.settings,
          }),
          400,
        );
      }

      deps.settings.set(key, value);
      deps.logger.info("setting saved", { key });

      const flash = { type: "success" as const, message: "Settings saved." };
      return redirectWithFlash("/", flash);
    })
    .get("/settings/about", (): Response => {
      const body = `
        <article class="card">
          <h2 class="card__title">About / credits</h2>
          <p>Cevarr is a self-hosted media automation application that replaces the arr stack.</p>
          <h3>Metadata provider</h3>
          <p>
            Cevarr uses data from
            <a href="https://www.themoviedb.org/">TMDB</a>, but this application is not endorsed
            or certified by TMDB.
          </p>
          <p>
            <a href="https://developer.themoviedb.org/docs/terms-of-use">TMDB Terms of Use</a>
          </p>
          <p>
            TMDB API key:
            <span class="text-muted">${mask(deps.settings.mask("metadata.tmdbApiKey"))}</span>
          </p>
        </article>
      `;
      return htmlResponse(
        shellPage(body, {
          title: "About / credits",
          active: "/settings?section=about",
          settings: deps.settings,
        }),
      );
    });
}
