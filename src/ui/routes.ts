import type { Elysia, AnyElysia } from "elysia";
import type { Database } from "bun:sqlite";
import type { Logger } from "../core/logging";
import type { ModuleManifest, NavEntry } from "../core/modules";
import type { SettingsService } from "../core/settings";
import { createLibraryRepository } from "../core/library/repository";
import { createScanService } from "../core/library/scan";
import { createDownloadRepository } from "../core/downloads/repository";
import { createReleasesRepository, defaultMovieProfile, defaultTvProfile } from "../core/releases";
import { escapeHtml, registerModuleNavigation, shellPage } from "./layout";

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

const SECTIONS = [
  { id: "general", label: "General" },
  { id: "metadata", label: "Metadata" },
  { id: "indexers", label: "Indexers" },
  { id: "download-clients", label: "Download clients" },
  { id: "quality-profiles", label: "Quality profiles" },
  { id: "root-folders", label: "Root folders" },
  { id: "jobs", label: "Jobs" },
  { id: "blocklist", label: "Blocklist" },
  { id: "modules", label: "Modules" },
  { id: "about", label: "About / credits" },
] as const;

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
  const response = new Response(null, {
    status: 303,
    headers: { location: path },
  });
  response.headers.append(
    "Set-Cookie",
    `cevarr_flash=${encodeURIComponent(JSON.stringify(flash))}; Path=/; HttpOnly; SameSite=Lax; Max-Age=5`,
  );
  return response;
}

function pageStartDate(date: Date): Date {
  const start = new Date(date);
  start.setHours(0, 0, 0, 0);
  return start;
}

function formatDate(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function weekRange(date: Date): { readonly from: string; readonly to: string } {
  const start = pageStartDate(date);
  const day = start.getDay();
  const monday = new Date(start);
  monday.setDate(start.getDate() - ((day + 6) % 7));
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  return {
    from: formatDate(monday),
    to: formatDate(sunday),
  };
}

function formatWeekday(date: Date): string {
  return date.toLocaleDateString("en-US", { weekday: "short" });
}

function addDays(date: Date, days: number): Date {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

function calendarPage({
  from,
  to,
  days,
  monitored,
}: {
  readonly from: string;
  readonly to: string;
  readonly days: {
    readonly date: string;
    readonly label: string;
    readonly items: readonly {
      readonly seriesTitle: string;
      readonly title: string;
      readonly seasonNumber: number;
      readonly episodeNumber: number;
      readonly airDate: string | null;
      readonly itemId: number;
      readonly seriesId: number;
    }[];
  }[];
  readonly monitored: boolean;
}): string {
  const dayRows = days
    .map(
      (day) => `
      <tr>
        <td class="calendar__day">
          <strong>${escapeHtml(day.label)}</strong><br />
          ${escapeHtml(day.date)}
        </td>
        <td>
          ${
            day.items.length === 0
              ? `<p class="text-muted">No monitored episodes</p>`
              : `<ul>
              ${day.items
                .map(
                  (item) => `
                  <li>
                    <a href="/tv/${item.itemId}">${escapeHtml(item.seriesTitle)}</a>
                    S${item.seasonNumber}E${item.episodeNumber}: ${escapeHtml(item.title)}
                    ${item.airDate === null ? "" : ` — ${escapeHtml(item.airDate)}`}
                  </li>
                `,
                )
                .join("")}
            </ul>`
          }
        </td>
      </tr>
    `,
    )
    .join("");

  return `
    <nav class="flex gap-2 mb-4" aria-label="Calendar filter">
      <form method="get" action="/calendar" class="form flex gap-2 items-center">
        <label class="form__label" for="calendar-monitored">Monitored only</label>
        <input
          id="calendar-monitored"
          name="monitored"
          type="checkbox"
          ${monitored ? "checked" : ""}
        />
        <button type="submit" class="button button--primary">Filter</button>
        <a href="/calendar" class="button">Reset</a>
      </form>
      <div class="text-muted flex gap-2 mt-2">
        <span>Week of ${escapeHtml(from)} to ${escapeHtml(to)}</span>
        <a href="/calendar?date=${escapeHtml(from)}" class="button">Previous</a>
        <a href="/calendar?date=${escapeHtml(to)}" class="button">Next</a>
      </div>
    </nav>
    <article class="card">
      <h2 class="card__title">Calendar</h2>
      <table class="table">
        <thead><tr><th>Day</th><th>Upcoming episodes</th></tr></thead>
        <tbody>${dayRows}</tbody>
      </table>
    </article>
  `;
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

function downloadClientsSettings(nav: string, db: Database): string {
  const repository = createDownloadRepository(db);
  const clients = repository.listDownloadClients();
  const rows = clients
    .map(
      (client) => `
      <tr>
        <td>${escapeHtml(client.name)}</td>
        <td>${escapeHtml(client.type)}</td>
        <td>${escapeHtml(client.baseUrl)}</td>
        <td>${escapeHtml(String(client.categoryMap.length))}</td>
        <td>${client.enabled ? "Enabled" : "Disabled"}</td>
        <td>
          <form method="post" action="/settings/download-clients/${client.id}/delete" style="display:inline">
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
      <h2 class="card__title">Download clients</h2>
      <p class="text-muted">
        Add a qBittorrent client so Cevarr can send grabs to it. Path mapping lets you rewrite
        remote paths from your client to local paths on this machine.
      </p>
      <form method="post" action="/settings/download-clients" class="form mt-4">
        <div class="form__field">
          <label class="form__label" for="download-client-name">Name</label>
          <input
            id="download-client-name"
            name="name"
            class="form__control"
            required
            placeholder="e.g. qBittorrent"
          />
        </div>
        <div class="form__field">
          <label class="form__label" for="download-client-base-url">Base URL</label>
          <input
            id="download-client-base-url"
            name="baseUrl"
            class="form__control"
            required
            placeholder="http://localhost:8080"
          />
        </div>
        <div class="form__field">
          <label class="form__label" for="download-client-username">Username</label>
          <input id="download-client-username" name="username" class="form__control" />
        </div>
        <div class="form__field">
          <label class="form__label" for="download-client-password">Password</label>
          <input id="download-client-password" name="password" class="form__control" type="password" />
        </div>
        <div class="form__field">
          <label class="form__label" for="download-client-category">Category</label>
          <input id="download-client-category" name="category" class="form__control" placeholder="cevarr" />
        </div>
        <button type="submit" class="button button--primary">Add client</button>
      </form>
      <table class="table mt-4">
        <thead>
          <tr><th>Name</th><th>Type</th><th>Base URL</th><th>Category</th><th>Enabled</th><th></th></tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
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

function jobsSettings(nav: string, jobs: ShellRoutesDeps["jobs"]): string {
  const jobDefinitions = jobs?.list() ?? [];
  const rows = jobDefinitions
    .map(
      (job) => `
      <tr>
        <td>${escapeHtml(job.name)}</td>
        <td>${job.intervalMs === undefined ? "Manual only" : `${String(Math.trunc(job.intervalMs / 1000 / 60))} min`}</td>
        <td>${jobs?.isRunning(job.name) === true ? "Running" : "Idle"}</td>
        <td>
          <form method="post" action="/settings/jobs/${escapeHtml(job.name)}/run" style="display:inline">
            <button type="submit" class="button button--primary" ${jobs?.isRunning(job.name) === true ? "disabled" : ""}>
              Run now
            </button>
          </form>
        </td>
      </tr>
    `,
    )
    .join("");

  const runs = jobs?.listRuns?.({ limit: 20 }) ?? [];
  const runRows = runs
    .map(
      (run) => `
      <tr>
        <td>${escapeHtml(run.jobName)}</td>
        <td>${escapeHtml(run.startedAt)}</td>
        <td>${run.finishedAt === null ? "—" : escapeHtml(run.finishedAt)}</td>
        <td>${escapeHtml(run.status)}</td>
        <td>${run.error === null ? "—" : escapeHtml(run.error)}</td>
      </tr>
    `,
    )
    .join("");

  return `
    <nav class="flex gap-2 mb-4" aria-label="Settings sections">${nav}</nav>
    <article class="card">
      <h2 class="card__title">Jobs</h2>
      <p class="text-muted">
        Scheduled and manual jobs. Use "Run now" to trigger a job immediately. The table below
        shows the most recent job runs with their status and any errors.
      </p>
      <table class="table mt-4">
        <thead>
          <tr><th>Job</th><th>Schedule</th><th>Status</th><th></th></tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
      <article class="card mt-4">
        <h2 class="card__title">Recent runs</h2>
        <table class="table mt-2">
          <thead>
            <tr><th>Job</th><th>Started at</th><th>Finished at</th><th>Status</th><th>Error</th></tr>
          </thead>
          <tbody>${runRows}</tbody>
        </table>
      </article>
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

function qualityProfilesSettings(nav: string, db: Database): string {
  const repository = createReleasesRepository(db);
  const profiles = repository.listQualityProfiles();
  const rows = profiles
    .map(
      (profile) => `
      <tr>
        <td>${escapeHtml(profile.name)}</td>
        <td>${escapeHtml(profile.mediaType)}</td>
        <td>${escapeHtml(String(profile.qualities.length))}</td>
        <td>${escapeHtml(String(profile.cutoff + 1))}</td>
        <td>
          <form method="get" action="/settings/quality-profiles/${profile.id}" style="display:inline">
            <button type="submit" class="button">Edit</button>
          </form>
          <form method="post" action="/settings/quality-profiles/${profile.id}/delete" style="display:inline">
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
      <h2 class="card__title">Quality profiles</h2>
      <p class="text-muted">
        A profile is an ordered ladder of qualities (resolution + source) plus codec,
        HDR, and language preferences and a cutoff. Items are assigned a profile so
        search results can be ranked and accepted/rejected against it.
      </p>
      <form method="post" action="/settings/quality-profiles" class="form mt-4">
        <div class="form__field">
          <label class="form__label" for="quality-profile-name">Name</label>
          <input
            id="quality-profile-name"
            name="name"
            class="form__control"
            required
            placeholder="e.g. TV Standard"
          />
        </div>
        <div class="form__field">
          <label class="form__label" for="quality-profile-media-type">Media type</label>
          <select id="quality-profile-media-type" name="mediaType" class="form__control" required>
            <option value="movies">Movies</option>
            <option value="tv">TV</option>
          </select>
        </div>
        <button type="submit" class="button button--primary">Create profile</button>
      </form>
      <table class="table mt-4">
        <thead>
          <tr><th>Name</th><th>Media type</th><th>Qualities</th><th>Cutoff</th><th></th></tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </article>
  `;
}

function blocklistSettings(nav: string, db: Database): string {
  const repository = createReleasesRepository(db);
  const entries = repository.listBlocklist();
  const rows = entries
    .map(
      (entry) => `
      <tr>
        <td>${escapeHtml(entry.release_title)}</td>
        <td>${escapeHtml(entry.item_id === null ? "—" : String(entry.item_id))}</td>
        <td>${escapeHtml(entry.indexer_id === null ? "—" : String(entry.indexer_id))}</td>
        <td>${escapeHtml(entry.reason)}</td>
        <td>
          <form method="post" action="/settings/blocklist/${entry.id}/remove" style="display:inline">
            <button type="submit" class="button button--danger">Remove</button>
          </form>
        </td>
      </tr>
    `,
    )
    .join("");

  return `
    <nav class="flex gap-2 mb-4" aria-label="Settings sections">${nav}</nav>
    <article class="card">
      <h2 class="card__title">Blocklist</h2>
      <p class="text-muted">
        Blocklisted releases are excluded from ranking and grabbing. Failed downloads are
        automatically added here. Removing an entry lets the release be tried again.
      </p>
      <table class="table mt-4">
        <thead>
          <tr><th>Release</th><th>Item</th><th>Indexer</th><th>Reason</th><th></th></tr>
        </thead>
        <tbody>
          ${
            rows.length === 0
              ? `<tr><td colspan="5" class="text-muted">No blocklisted releases.</td></tr>`
              : rows
          }
        </tbody>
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
  readonly jobs?: ShellRoutesDeps["jobs"];
}): string {
  const { section, settings, modules, db, jobs } = options;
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
    case "download-clients": {
      return downloadClientsSettings(nav, db);
    }
    case "quality-profiles": {
      return qualityProfilesSettings(nav, db);
    }
    case "root-folders": {
      return rootFoldersSettings(nav, db);
    }
    case "jobs": {
      return jobsSettings(nav, jobs);
    }
    case "blocklist": {
      return blocklistSettings(nav, db);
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
    .get("/calendar", ({ request }): Response => {
      const url = new URL(request.url);
      const monitoredRaw = url.searchParams.get("monitored");
      const monitored = monitoredRaw === "true";
      const dateRaw = url.searchParams.get("date");
      const referenceDate = dateRaw === null ? new Date() : new Date(`${dateRaw}T00:00:00Z`);
      if (Number.isNaN(referenceDate.getTime())) {
        return htmlResponse(
          shellPage("Invalid date.", {
            title: "Calendar",
            active: "/calendar",
            settings: deps.settings,
          }),
          400,
        );
      }

      const library = createLibraryRepository(deps.db);
      const { from, to } = weekRange(referenceDate);

      const upcoming = library.findUpcomingEpisodes({ from, to, monitored });
      const byDay = new Map<
        string,
        {
          readonly seriesTitle: string;
          readonly title: string;
          readonly seasonNumber: number;
          readonly episodeNumber: number;
          readonly airDate: string | null;
          readonly itemId: number;
          readonly seriesId: number;
        }[]
      >();
      for (const episode of upcoming) {
        const day = episode.airDate ?? from;
        const existing = byDay.get(day);
        if (existing === undefined) {
          byDay.set(day, [episode]);
        } else {
          existing.push(episode);
        }
      }

      const current = new Date(from);
      const weekDays: {
        readonly date: string;
        readonly label: string;
        readonly items: readonly {
          readonly seriesTitle: string;
          readonly title: string;
          readonly seasonNumber: number;
          readonly episodeNumber: number;
          readonly airDate: string | null;
          readonly itemId: number;
          readonly seriesId: number;
        }[];
      }[] = [];
      for (let offset = 0; offset < 7; offset++) {
        const day = addDays(current, offset);
        const dateString = formatDate(day);
        weekDays.push({
          date: dateString,
          label: formatWeekday(day),
          items: byDay.get(dateString) ?? [],
        });
      }

      const body = calendarPage({
        from,
        to,
        days: weekDays,
        monitored,
      });
      return htmlResponse(
        shellPage(body, {
          title: "Calendar",
          active: "/calendar",
          settings: deps.settings,
        }),
      );
    })
    .get("/history", ({ request }): Response => {
      const url = new URL(request.url);
      const itemIdRaw = url.searchParams.get("itemId");
      const itemId = itemIdRaw === null ? undefined : Number(itemIdRaw);
      const limitRaw = url.searchParams.get("limit");
      const limit = limitRaw === null ? 50 : Math.max(1, Math.min(200, Number(limitRaw) || 50));
      const offsetRaw = url.searchParams.get("offset");
      const offset = offsetRaw === null ? 0 : Math.max(0, Number(offsetRaw) || 0);

      const downloads = createDownloadRepository(deps.db);
      const history = downloads.listHistory({ itemId, limit, offset });

      const rows = history
        .map(
          (event) => `
          <tr>
            <td>${escapeHtml(event.createdAt)}</td>
            <td>${escapeHtml(event.eventType)}</td>
            <td>${escapeHtml(String(event.itemId ?? "—"))}</td>
            <td>${escapeHtml(String(event.episodeId ?? "—"))}</td>
            <td>${escapeHtml(JSON.stringify(event.data))}</td>
          </tr>
        `,
        )
        .join("");

      const body = `
        <article class="card">
          <h2 class="card__title">History</h2>
          <form method="get" action="/history" class="form flex gap-2 items-center mb-4">
            <div class="form__field">
              <label class="form__label" for="history-item-id">Item ID</label>
              <input
                id="history-item-id"
                name="itemId"
                type="number"
                class="form__control"
                value="${escapeHtml(itemIdRaw ?? "")}"
              />
            </div>
            <button type="submit" class="button button--primary">Filter</button>
            <a href="/history" class="button">Reset</a>
          </form>
          <table class="table">
            <thead>
              <tr><th>Created</th><th>Event</th><th>Item</th><th>Episode</th><th>Data</th></tr>
            </thead>
            <tbody>
              ${rows.length === 0 ? `<tr><td colspan="5" class="text-muted">No history events.</td></tr>` : rows}
            </tbody>
          </table>
          ${history.length > 0 ? `<p class="text-muted mt-3">Showing ${history.length} events (offset ${offset}).</p>` : ""}
        </article>
      `;
      return htmlResponse(
        shellPage(body, {
          title: "History",
          active: "/history",
          settings: deps.settings,
        }),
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
            jobs: deps.jobs,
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
    .post("/settings/download-clients", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const name = form.get("name");
      const baseUrl = form.get("baseUrl");
      const username = form.get("username");
      const password = form.get("password");
      const category = form.get("category");

      if (
        typeof name !== "string" ||
        typeof baseUrl !== "string" ||
        typeof username !== "string" ||
        typeof password !== "string" ||
        typeof category !== "string"
      ) {
        return htmlResponse(
          shellPage("Invalid request.", {
            title: "Settings",
            active: "/settings",
            settings: deps.settings,
          }),
          400,
        );
      }

      const repository = createDownloadRepository(deps.db);
      try {
        repository.createDownloadClient({
          name: name.trim(),
          type: "qbittorrent",
          baseUrl: baseUrl.trim(),
          username,
          password,
          categoryMap: [],
          pathMapping: [],
          enabled: true,
        });
      } catch (error) {
        return htmlResponse(
          shellPage(
            `Failed to add download client: ${error instanceof Error ? error.message : "unknown error"}.`,
            { title: "Settings", active: "/settings", settings: deps.settings },
          ),
          200,
        );
      }

      deps.logger.info("download client created", { name });
      const flash = { type: "success" as const, message: "Download client added." };
      return redirectWithFlash("/settings?section=download-clients", flash);
    })
    .post("/settings/download-clients/:id/delete", ({ params }): Response => {
      const id = Number(params.id);
      const repository = createDownloadRepository(deps.db);
      const removed = repository.deleteDownloadClient(id);
      if (!removed) {
        return htmlResponse(
          shellPage("Download client not found.", {
            title: "Settings",
            active: "/settings",
            settings: deps.settings,
          }),
          404,
        );
      }
      deps.logger.info("download client deleted", { id });
      const flash = { type: "success" as const, message: "Download client deleted." };
      return redirectWithFlash("/settings?section=download-clients", flash);
    })
    .post("/settings/quality-profiles", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const name = form.get("name");
      const mediaType = form.get("mediaType");

      if (typeof name !== "string" || typeof mediaType !== "string") {
        return htmlResponse(
          shellPage("Invalid request.", {
            title: "Settings",
            active: "/settings",
            settings: deps.settings,
          }),
          400,
        );
      }

      if (mediaType !== "movies" && mediaType !== "tv") {
        return htmlResponse(
          shellPage("Invalid media type.", {
            title: "Settings",
            active: "/settings",
            settings: deps.settings,
          }),
          400,
        );
      }

      const repository = createReleasesRepository(deps.db);
      const template = mediaType === "movies" ? defaultMovieProfile() : defaultTvProfile();
      repository.createQualityProfile({
        name: name.trim(),
        mediaType,
        qualities: template.qualities,
        codecPreference: template.codecPreference,
        hdrPreference: template.hdrPreference,
        languages: template.languages,
        cutoff: template.cutoff,
      });

      deps.logger.info("quality profile created", { name });
      const flash = { type: "success" as const, message: "Quality profile created." };
      return redirectWithFlash("/settings?section=quality-profiles", flash);
    })
    .get("/settings/quality-profiles/:id", ({ params }): Response => {
      const id = Number(params.id);
      const repository = createReleasesRepository(deps.db);
      const profile = repository.findQualityProfile(id);
      if (profile === null) {
        return htmlResponse(
          shellPage("Quality profile not found.", {
            title: "Settings",
            active: "/settings",
            settings: deps.settings,
          }),
          404,
        );
      }

      const qualityRows = profile.qualities
        .map(
          (quality) =>
            `<tr><td>${escapeHtml(quality.resolution)}</td><td>${escapeHtml(quality.source)}</td></tr>`,
        )
        .join("");
      const body = `
        <nav class="flex gap-2 mb-4" aria-label="Settings sections">${SECTIONS.map(
          (item) => `
            <a
              href="/settings?section=${escapeHtml(item.id)}"
              class="button${item.id === "quality-profiles" ? " button--primary" : ""}"
            >
              ${escapeHtml(item.label)}
            </a>
          `,
        ).join("")}
        <article class="card">
          <h2 class="card__title">Edit quality profile</h2>
          <form method="post" action="/settings/quality-profiles/${escapeHtml(String(profile.id))}" class="form">
            <div class="form__field">
              <label class="form__label" for="profile-name">Name</label>
              <input id="profile-name" name="name" class="form__control" required value="${escapeHtml(profile.name)}" />
            </div>
            <div class="form__field">
              <label class="form__label" for="profile-cutoff">Cutoff (quality rank)</label>
              <input id="profile-cutoff" name="cutoff" type="number" class="form__control" value="${escapeHtml(String(profile.cutoff))}" required />
              <p class="form__hint">Stops upgrading once a file reaches this quality.</p>
            </div>
            <h3 class="card__title mt-4">Qualities</h3>
            <table class="table">
              <thead><tr><th>Resolution</th><th>Source</th></tr></thead>
              <tbody>${qualityRows}</tbody>
            </table>
            <p class="text-muted mt-3">Codec, HDR, and language preferences are configured by editing the profile directly.</p>
            <a href="/settings?section=quality-profiles" class="button">Back to profiles</a>
          </form>
        </article>
      `;
      return htmlResponse(
        shellPage(body, {
          title: "Edit quality profile",
          active: "/settings",
          settings: deps.settings,
        }),
      );
    })
    .post("/settings/quality-profiles/:id/delete", ({ params }): Response => {
      const id = Number(params.id);
      const repository = createReleasesRepository(deps.db);
      const removed = repository.deleteQualityProfile(id);
      if (!removed) {
        return htmlResponse(
          shellPage("Quality profile not found.", {
            title: "Settings",
            active: "/settings",
            settings: deps.settings,
          }),
          404,
        );
      }
      deps.logger.info("quality profile deleted", { id });
      const flash = { type: "success" as const, message: "Quality profile deleted." };
      return redirectWithFlash("/settings?section=quality-profiles", flash);
    })
    .post("/settings/jobs/:name/run", async ({ params }): Promise<Response> => {
      const { name } = params;
      if (typeof name !== "string" || name.length === 0) {
        return htmlResponse(
          shellPage("Invalid job name.", {
            title: "Settings",
            active: "/settings",
            settings: deps.settings,
          }),
          400,
        );
      }
      if (deps.jobs === undefined) {
        return htmlResponse(
          shellPage("Jobs are not configured.", {
            title: "Settings",
            active: "/settings",
            settings: deps.settings,
          }),
          500,
        );
      }
      try {
        await deps.jobs.run(name);
      } catch (error) {
        deps.logger.error("manual job run failed", { job: name, error });
        const flash = {
          type: "error" as const,
          message: `Failed to run job "${escapeHtml(name)}": ${error instanceof Error ? error.message : "unknown error"}`,
        };
        return redirectWithFlash("/settings?section=jobs", flash);
      }
      deps.logger.info("manual job run triggered", { job: name });
      const flash = { type: "success" as const, message: `Job "${escapeHtml(name)}" started.` };
      return redirectWithFlash("/settings?section=jobs", flash);
    })
    .post("/settings/blocklist/:id/remove", ({ params }): Response => {
      const id = Number(params.id);
      const repository = createReleasesRepository(deps.db);
      const removed = repository.removeFromBlocklist(id);
      if (!removed) {
        return htmlResponse(
          shellPage("Blocklist entry not found.", {
            title: "Settings",
            active: "/settings",
            settings: deps.settings,
          }),
          404,
        );
      }
      deps.logger.info("blocklist entry removed", { id });
      const flash = { type: "success" as const, message: "Blocklist entry removed." };
      return redirectWithFlash("/settings?section=blocklist", flash);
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
    })
    .get("/scan", (): Response =>
      htmlResponse(
        shellPage(
          `
          <article class="card">
            <h2 class="card__title">Library Scan</h2>
            <p class="text-muted">Scan a root folder and match media against TMDB.</p>
            <form method="post" action="/scan/start" class="form mt-4">
              <div class="form__field">
                <label class="form__label" for="scan-module">Module</label>
                <select id="scan-module" name="module" class="form__control" required>
                  <option value="movies">Movies</option>
                  <option value="tv">TV</option>
                </select>
              </div>
              <div class="form__field">
                <label class="form__label" for="scan-root-folder">Root folder</label>
                <select id="scan-root-folder" name="rootFolderId" class="form__control" required>
                  <option value="">Select a root folder</option>
                </select>
              </div>
              <button type="submit" class="button button--primary">Start scan</button>
            </form>
          </article>
        `,
          {
            title: "Library Scan",
            active: "/scan",
            settings: deps.settings,
          },
        ),
      ),
    )
    .post("/scan/start", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const moduleRaw = form.get("module");
      const rootFolderIdRaw = form.get("rootFolderId");
      if (
        typeof moduleRaw !== "string" ||
        typeof rootFolderIdRaw !== "string" ||
        rootFolderIdRaw.length === 0
      ) {
        return htmlResponse(
          shellPage("Invalid request.", {
            title: "Library Scan",
            active: "/scan",
            settings: deps.settings,
          }),
          400,
        );
      }
      const module = moduleRaw === "movies" || moduleRaw === "tv" ? moduleRaw : null;
      if (module === null) {
        return htmlResponse(
          shellPage("Invalid module.", {
            title: "Library Scan",
            active: "/scan",
            settings: deps.settings,
          }),
          400,
        );
      }
      const rootFolderId = Number(rootFolderIdRaw);
      const scanService = createScanService({
        db: deps.db,
        library: createLibraryRepository(deps.db),
        metadata: deps.metadata,
        logger: deps.logger,
      });
      const sessionId = scanService.startScan({ rootFolderId, module });
      deps.logger.info("scan started", { sessionId, module });
      const flash = { type: "success" as const, message: "Scan started." };
      return redirectWithFlash(`/scan/${sessionId}`, flash);
    })
    .get("/scan/:sessionId", ({ params }): Response => {
      const sessionId = Number(params.sessionId);
      const scanService = createScanService({
        db: deps.db,
        library: createLibraryRepository(deps.db),
        metadata: deps.metadata,
        logger: deps.logger,
      });
      const session = scanService.getSession(sessionId);
      if (session === null) {
        return htmlResponse(
          shellPage("Scan session not found.", {
            title: "Library Scan",
            active: "/scan",
            settings: deps.settings,
          }),
          404,
        );
      }
      const results = scanService.listResults(sessionId);
      const pending = results.filter((r) => r.status === "pending");
      const confirmed = results.filter((r) => r.status === "confirmed");
      const skipped = results.filter((r) => r.status === "skipped");
      const rows = results
        .map(
          (result) => `
          <tr>
            <td>${escapeHtml(result.relativePath)}</td>
            <td>${escapeHtml(result.matchedTitle)}</td>
            <td>${result.matchedYear === null ? "—" : String(result.matchedYear)}</td>
            <td>${String(result.confidence)}</td>
            <td>${escapeHtml(result.status)}</td>
            <td>
              ${
                result.status === "pending"
                  ? `<form method="post" action="/scan/${sessionId}/results/${
                      result.id
                    }/confirm" style="display:inline"><button type="submit" class="button">Confirm</button></form>`
                  : ""
              }
              ${
                result.status === "pending"
                  ? `<form method="post" action="/scan/${sessionId}/results/${
                      result.id
                    }/skip" style="display:inline"><button type="submit" class="button">Skip</button></form>`
                  : ""
              }
            </td>
          </tr>
        `,
        )
        .join("");
      const body = `
        <article class="card">
          <h2 class="card__title">Scan Session ${sessionId}</h2>
          <p class="text-muted">
            Module: ${escapeHtml(session.module)} — Root: ${escapeHtml(session.rootFolder)} — Status: ${escapeHtml(session.status)}
          </p>
          <div class="flex gap-2 mb-4">
            <a href="/scan/${sessionId}/execute" class="button button--primary">Execute scan</a>
            ${session.status === "completed" ? "" : `<span class="text-muted">(scan once to see results)</span>`}
          </div>
          <h3>Results (${results.length})</h3>
          <table class="table">
            <thead><tr><th>File</th><th>Match</th><th>Year</th><th>Confidence</th><th>Status</th><th></th></tr></thead>
            <tbody>
              ${rows}
            </tbody>
          </table>
          <p class="text-muted mt-3">
            Pending: ${pending.length} · Confirmed: ${confirmed.length} · Skipped: ${skipped.length}
          </p>
        </article>
      `;
      return htmlResponse(
        shellPage(body, {
          title: "Scan Session",
          active: "/scan",
          settings: deps.settings,
        }),
      );
    })
    .post("/scan/:sessionId/execute", async ({ params }): Promise<Response> => {
      const sessionId = Number(params.sessionId);
      const scanService = createScanService({
        db: deps.db,
        library: createLibraryRepository(deps.db),
        metadata: deps.metadata,
        logger: deps.logger,
      });
      try {
        await scanService.executeScan(sessionId);
      } catch (error) {
        deps.logger.error("scan execution failed", { sessionId, error });
        return htmlResponse(
          shellPage(`Scan failed: ${error instanceof Error ? error.message : "unknown error"}`, {
            title: "Library Scan",
            active: "/scan",
            settings: deps.settings,
          }),
          500,
        );
      }
      deps.logger.info("scan completed", { sessionId });
      const flash = { type: "success" as const, message: "Scan completed." };
      return redirectWithFlash(`/scan/${sessionId}`, flash);
    })
    .post("/scan/:sessionId/results/:resultId/confirm", ({ params }): Response => {
      const resultId = Number(params.resultId);
      const scanService = createScanService({
        db: deps.db,
        library: createLibraryRepository(deps.db),
        metadata: deps.metadata,
        logger: deps.logger,
      });
      const results = scanService.listResults(Number(params.sessionId));
      const result = results.find((r) => r.id === resultId);
      if (result === undefined) {
        return htmlResponse(
          shellPage("Scan result not found.", {
            title: "Library Scan",
            active: "/scan",
            settings: deps.settings,
          }),
          404,
        );
      }
      scanService.confirmResult({
        resultId,
        matchedProviderId: result.matchedProviderId,
        matchedTitle: result.matchedTitle,
        matchedYear: result.matchedYear,
        matchedType: result.matchedType === "movie" ? "movie" : "series",
      });
      deps.logger.info("scan result confirmed", { resultId });
      const flash = { type: "success" as const, message: "Result confirmed." };
      return redirectWithFlash(`/scan/${params.sessionId}`, flash);
    })
    .post("/scan/:sessionId/results/:resultId/skip", ({ params }): Response => {
      const scanService = createScanService({
        db: deps.db,
        library: createLibraryRepository(deps.db),
        metadata: deps.metadata,
        logger: deps.logger,
      });
      scanService.skipResult(Number(params.resultId));
      deps.logger.info("scan result skipped", { resultId: Number(params.resultId) });
      const flash = { type: "success" as const, message: "Result skipped." };
      return redirectWithFlash(`/scan/${params.sessionId}`, flash);
    });
}
