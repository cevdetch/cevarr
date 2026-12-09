/* eslint-disable import/max-dependencies -- shell routes compose the core services */
/* eslint-disable eslint/no-use-before-define -- settings forwarding functions reference each other */
import type { Elysia, AnyElysia } from "elysia";
import type { Database } from "bun:sqlite";
import type { Logger } from "../core/logging";
import type { ModuleManifest, NavEntry } from "../core/modules";
import type { SettingsService } from "../core/settings";
import {
  createLibraryRepository,
  type ItemSummary,
  type RootFolderRow,
  type UpcomingEpisode,
} from "../core/library/repository";
import { createScanService } from "../core/library/scan";
import { createDownloadRepository } from "../core/downloads/repository";
import { createReleasesRepository, defaultMovieProfile, defaultTvProfile } from "../core/releases";
import { createIndexerRegistry } from "../core/indexers/registry";
import {
  escapeHtml,
  badge,
  emptyState,
  formatDateTime,
  formatDay,
  frameCode,
  moduleHref,
  statusTone,
  cx,
} from "./html";
import { registerModuleNavigation, shellPage } from "./layout";
import { icon } from "./icons";
import { redirectWithFlash } from "./flash";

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

type SectionId = (typeof SECTIONS)[number]["id"];

const ACTIVE_QUEUE_STATUSES = new Set(["grabbed", "downloading", "paused", "failed", "completed"]);
const WANTED_STATUSES = ["wanted", "missing"] as const;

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

function formValue(form: { readonly get: (name: string) => unknown }, name: string): string | null {
  const value = form.get(name);
  return typeof value === "string" ? value : null;
}

function pageStartDate(date: Date): Date {
  const start = new Date(date);
  start.setUTCHours(0, 0, 0, 0);
  return start;
}

function formatDate(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function addDays(date: Date, days: number): Date {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

function addMonths(date: Date, months: number): Date {
  const result = new Date(date);
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  return result;
}

function weekRange(date: Date): { readonly from: string; readonly to: string } {
  const start = pageStartDate(date);
  const day = start.getUTCDay();
  const monday = addDays(start, -((day + 6) % 7));
  const sunday = addDays(monday, 6);
  return { from: formatDate(monday), to: formatDate(sunday) };
}

function formatWeekday(date: Date): string {
  return new Intl.DateTimeFormat("en-GB", { weekday: "short", timeZone: "UTC" }).format(date);
}

function dayLabel(date: Date): string {
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  }).format(date);
}

function sectionNav(active: SectionId): string {
  return `<nav class="settings__nav" aria-label="Settings sections">${SECTIONS.map(
    (item) => `<a
      class="settings__link"
      href="/settings?section=${escapeHtml(item.id)}"
      ${item.id === active ? 'aria-current="page"' : ""}
    >${escapeHtml(item.label)}</a>`,
  ).join("")}</nav>`;
}

function settingsPage(options: {
  readonly section: SectionId;
  readonly settings: SettingsService;
  readonly modules: readonly ModuleManifest[];
  readonly db: Database;
  readonly jobs?: ShellRoutesDeps["jobs"];
  readonly logger: Logger;
}): string {
  const { section, settings, modules, db, jobs, logger } = options;
  return `<div class="settings">
    ${sectionNav(section)}
    <div class="settings__panel">
      ${settingsSection({ section, settings, modules, db, jobs, logger })}
    </div>
  </div>`;
}

function settingsSection(options: {
  readonly section: SectionId;
  readonly settings: SettingsService;
  readonly modules: readonly ModuleManifest[];
  readonly db: Database;
  readonly jobs?: ShellRoutesDeps["jobs"];
  readonly logger: Logger;
}): string {
  switch (options.section) {
    case "general": {
      return generalSettings(options.settings);
    }
    case "metadata": {
      return metadataSettings(options.settings);
    }
    case "indexers": {
      return indexersSettings(options.db, options.logger, options.settings);
    }
    case "download-clients": {
      return downloadClientsSettings(options.db);
    }
    case "quality-profiles": {
      return qualityProfilesSettings(options.db);
    }
    case "root-folders": {
      return rootFoldersSettings(options.db);
    }
    case "jobs": {
      return jobsSettings(options.jobs);
    }
    case "blocklist": {
      return blocklistSettings(options.db);
    }
    case "modules": {
      return modulesSettings(options.modules);
    }
    case "about": {
      return aboutSettings(options.settings);
    }
    default: {
      throw new Error(`Unknown settings section "${options.section as string}"`);
    }
  }
}

function generalSettings(settings: SettingsService): string {
  return `<article class="card">
    <div class="section-head">
      <h2 class="card__title">General</h2>
      <span class="section-head__meta">01 / identity</span>
    </div>
    <form method="post" action="/settings" class="form">
      <div class="form__field">
        <label class="form__label" for="app-name">App name</label>
        <input
          id="app-name"
          name="app.name"
          class="form__control"
          value="${escapeHtml(settings.get("app.name") ?? "Cevarr")}"
          required
        />
        <p class="form__hint">Shown in the topbar, page titles and browser tab.</p>
      </div>
      <div class="form__field">
        <label class="form__label" for="general-timezone">Timezone</label>
        <input
          id="general-timezone"
          name="general.timezone"
          class="form__control"
          value="${escapeHtml(settings.get("general.timezone") ?? "UTC")}"
          required
        />
        <p class="form__hint">IANA name used for calendar boundaries and scheduled jobs, e.g. Europe/Berlin.</p>
      </div>
      <div class="form__actions">
        <button type="submit" class="button button--primary">Save changes</button>
      </div>
    </form>
  </article>`;
}

function metadataSettings(settings: SettingsService): string {
  const masked = settings.mask("metadata.tmdbApiKey");
  return `<article class="card">
    <div class="section-head">
      <h2 class="card__title">Metadata</h2>
      <span class="section-head__meta">02 / provider</span>
    </div>
    <form method="post" action="/settings" class="form">
      <input type="hidden" name="key" value="metadata.tmdbApiKey" />
      <div class="form__field">
        <label class="form__label" for="tmdb-key">TMDB API key</label>
        <input
          id="tmdb-key"
          class="form__control"
          type="text"
          value="${escapeHtml(masked ?? "")}"
          placeholder="No key saved"
          readonly
        />
        <p class="form__hint">Stored value is masked. Enter a new key below to replace it.</p>
      </div>
      <div class="form__field">
        <label class="form__label" for="tmdb-key-new">New TMDB API key</label>
        <input
          id="tmdb-key-new"
          name="value"
          class="form__control"
          type="password"
          autocomplete="off"
          placeholder="Paste a v3 API key"
        />
        <p class="form__hint">Leave blank to keep the current key. Get a key from themoviedb.org.</p>
      </div>
      <div class="form__actions">
        <button type="submit" class="button button--primary">Save key</button>
        <a class="button button--ghost" href="https://www.themoviedb.org/settings/api" rel="noreferrer noopener">Get a key</a>
      </div>
    </form>
    <p class="form__hint mt-4">
      Metadata is provided by TMDB. This product uses the TMDB API but is not endorsed or
      certified by TMDB.
    </p>
  </article>`;
}

function indexersSettings(db: Database, logger: Logger, settings: SettingsService): string {
  const registry = createIndexerRegistry(db, logger, settings);
  const indexers = registry.list();
  const rows = indexers
    .map((indexer) => {
      let test: string;
      if (indexer.lastTestOk === null) {
        test = '<span class="text-muted">Never tested</span>';
      } else if (indexer.lastTestOk) {
        test = '<span class="text-success">Last test passed</span>';
      } else {
        test = '<span class="text-error">Last test failed</span>';
      }
      return `<tr>
        <td>
          <span class="table__mono">${frameCode(indexer.id)}</span>
          <strong>${escapeHtml(indexer.name)}</strong>
          <span class="table__sub table__mono">${escapeHtml(indexer.url)}</span>
        </td>
        <td>${badge(indexer.enabled ? "available" : "skipped", indexer.enabled ? "enabled" : "disabled")}</td>
        <td>${escapeHtml(indexer.mediaScope)}</td>
        <td>${String(indexer.priority)}</td>
        <td>${test}</td>
        <td>
          <div class="flex gap-2">
            <form method="post" action="/settings/indexers/${String(indexer.id)}/test">
              <button type="submit" class="button button--small">Test</button>
            </form>
            <form method="post" action="/settings/indexers/${String(indexer.id)}/delete" data-confirm="Remove indexer ${escapeHtml(indexer.name)}?">
              <button type="submit" class="button button--small button--danger">Remove</button>
            </form>
          </div>
        </td>
      </tr>`;
    })
    .join("");

  return `<article class="card">
    <div class="section-head">
      <h2 class="card__title">Indexers</h2>
      <span class="section-head__meta">03 / sources</span>
    </div>
    <p class="text-muted">
      Torznab indexers supply release candidates. Scope limits which library an indexer is
      searched for. Priority breaks ties when several indexers return the same release.
    </p>
    <form method="post" action="/settings/indexers" class="form form--wide mt-4">
      <div class="form__field">
        <label class="form__label" for="indexer-name">Name</label>
        <input id="indexer-name" name="name" class="form__control" required placeholder="e.g. My tracker" />
      </div>
      <div class="form__field">
        <label class="form__label" for="indexer-url">Torznab URL</label>
        <input id="indexer-url" name="url" class="form__control" type="url" required placeholder="https://tracker.example/api" />
      </div>
      <div class="form__field">
        <label class="form__label" for="indexer-api-key">API key</label>
        <input id="indexer-api-key" name="apiKey" class="form__control" type="password" autocomplete="off" />
      </div>
      <div class="form__field">
        <label class="form__label" for="indexer-scope">Scope</label>
        <select id="indexer-scope" name="mediaScope" class="form__control">
          <option value="both">Movies and TV</option>
          <option value="movies">Movies only</option>
          <option value="tv">TV only</option>
        </select>
      </div>
      <div class="form__field">
        <label class="form__label" for="indexer-priority">Priority</label>
        <input id="indexer-priority" name="priority" class="form__control" type="number" min="0" max="100" value="0" />
        <p class="form__hint">Higher numbers win ties. Leave at zero unless you run several indexers.</p>
      </div>
      <div class="form__actions">
        <button type="submit" class="button button--primary">Add indexer</button>
      </div>
    </form>
    <div class="table-wrap">
      <table class="table mt-4">
        <thead><tr><th>Indexer</th><th>State</th><th>Scope</th><th>Priority</th><th>Health</th><th></th></tr></thead>
        <tbody>${rows.length === 0 ? `<tr><td colspan="6" class="text-muted">No indexers configured yet.</td></tr>` : rows}</tbody>
      </table>
    </div>
  </article>`;
}

function downloadClientsSettings(db: Database): string {
  const repository = createDownloadRepository(db);
  const clients = repository.listDownloadClients();
  const rows = clients
    .map(
      (client) => `<tr>
        <td>
          <strong>${escapeHtml(client.name)}</strong>
          <span class="table__sub table__mono">${escapeHtml(client.type)}</span>
        </td>
        <td class="table__mono">${escapeHtml(client.baseUrl)}</td>
        <td>${String(client.categoryMap.length)}</td>
        <td>${badge(client.enabled ? "available" : "skipped", client.enabled ? "enabled" : "disabled")}</td>
        <td>
          <form method="post" action="/settings/download-clients/${String(client.id)}/delete" data-confirm="Remove download client ${escapeHtml(client.name)}?">
            <button type="submit" class="button button--small button--danger">Remove</button>
          </form>
        </td>
      </tr>`,
    )
    .join("");

  return `<article class="card">
    <div class="section-head">
      <h2 class="card__title">Download clients</h2>
      <span class="section-head__meta">04 / delivery</span>
    </div>
    <p class="text-muted">
      Cevarr sends accepted releases to qBittorrent. Path mapping rewrites the client's remote
      download path to a path this machine can read for import.
    </p>
    <form method="post" action="/settings/download-clients" class="form form--wide mt-4">
      <div class="form__field">
        <label class="form__label" for="download-client-name">Name</label>
        <input id="download-client-name" name="name" class="form__control" required placeholder="e.g. qBittorrent" />
      </div>
      <div class="form__field">
        <label class="form__label" for="download-client-base-url">Base URL</label>
        <input id="download-client-base-url" name="baseUrl" class="form__control" type="url" required placeholder="http://localhost:8080" />
      </div>
      <div class="form__field">
        <label class="form__label" for="download-client-username">Username</label>
        <input id="download-client-username" name="username" class="form__control" autocomplete="off" />
      </div>
      <div class="form__field">
        <label class="form__label" for="download-client-password">Password</label>
        <input id="download-client-password" name="password" class="form__control" type="password" autocomplete="new-password" />
      </div>
      <div class="form__actions">
        <button type="submit" class="button button--primary">Add client</button>
      </div>
    </form>
    <div class="table-wrap">
      <table class="table mt-4">
        <thead><tr><th>Client</th><th>Base URL</th><th>Categories</th><th>State</th><th></th></tr></thead>
        <tbody>${rows.length === 0 ? `<tr><td colspan="5" class="text-muted">No download clients configured.</td></tr>` : rows}</tbody>
      </table>
    </div>
  </article>`;
}

function qualityProfilesSettings(db: Database): string {
  const repository = createReleasesRepository(db);
  const profiles = repository.listQualityProfiles();
  const rows = profiles
    .map(
      (profile) => `<tr>
        <td><span class="table__mono">${frameCode(profile.id)}</span> <strong>${escapeHtml(profile.name)}</strong></td>
        <td>${escapeHtml(profile.mediaType)}</td>
        <td class="table__num">${String(profile.qualities.length)}</td>
        <td class="table__num">${String(profile.cutoff + 1)}</td>
        <td>
          <div class="flex gap-2">
            <a class="button button--small" href="/settings/quality-profiles/${String(profile.id)}">Edit</a>
            <form method="post" action="/settings/quality-profiles/${String(profile.id)}/delete" data-confirm="Delete quality profile ${escapeHtml(profile.name)}?">
              <button type="submit" class="button button--small button--danger">Delete</button>
            </form>
          </div>
        </td>
      </tr>`,
    )
    .join("");

  return `<article class="card">
    <div class="section-head">
      <h2 class="card__title">Quality profiles</h2>
      <span class="section-head__meta">05 / standards</span>
    </div>
    <p class="text-muted">
      A profile is an ordered ladder of qualities plus codec, HDR and language preferences.
      The cutoff stops upgrades once a file reaches that rank.
    </p>
    <form method="post" action="/settings/quality-profiles" class="form form--wide mt-4">
      <div class="form__field">
        <label class="form__label" for="quality-profile-name">Name</label>
        <input id="quality-profile-name" name="name" class="form__control" required placeholder="e.g. TV Standard" />
      </div>
      <div class="form__field">
        <label class="form__label" for="quality-profile-media-type">Media type</label>
        <select id="quality-profile-media-type" name="mediaType" class="form__control" required>
          <option value="movies">Movies</option>
          <option value="tv">TV</option>
        </select>
      </div>
      <div class="form__actions">
        <button type="submit" class="button button--primary">Create profile</button>
      </div>
    </form>
    <div class="table-wrap">
      <table class="table mt-4">
        <thead><tr><th>Profile</th><th>Media type</th><th class="table__num">Qualities</th><th class="table__num">Cutoff</th><th></th></tr></thead>
        <tbody>${rows.length === 0 ? `<tr><td colspan="5" class="text-muted">No quality profiles yet.</td></tr>` : rows}</tbody>
      </table>
    </div>
  </article>`;
}

function rootFoldersSettings(db: Database): string {
  const repository = createLibraryRepository(db);
  const folders: readonly RootFolderRow[] = [
    ...repository.findRootFolders("movies"),
    ...repository.findRootFolders("tv"),
  ];
  const rows = folders
    .map(
      (folder) => `<tr>
        <td><span class="table__mono">${frameCode(folder.id)}</span></td>
        <td>${escapeHtml(folder.module === "movies" ? "Movies" : "TV")}</td>
        <td class="table__mono">${escapeHtml(folder.path)}</td>
        <td>
          <form method="post" action="/settings/root-folders/${String(folder.id)}/delete" data-confirm="Remove root folder ${escapeHtml(folder.path)}?">
            <button type="submit" class="button button--small button--danger">Remove</button>
          </form>
        </td>
      </tr>`,
    )
    .join("");

  return `<article class="card">
    <div class="section-head">
      <h2 class="card__title">Root folders</h2>
      <span class="section-head__meta">06 / storage</span>
    </div>
    <p class="text-muted">
      Root folders are the top-level directories Cevarr scans and imports into. Add one per
      module, or several when your library spans disks.
    </p>
    <form method="post" action="/settings/root-folders" class="form form--wide mt-4">
      <div class="form__field">
        <label class="form__label" for="root-folder-module">Module</label>
        <select id="root-folder-module" name="module" class="form__control" required>
          <option value="tv">TV</option>
          <option value="movies">Movies</option>
        </select>
      </div>
      <div class="form__field">
        <label class="form__label" for="root-folder-path">Absolute path</label>
        <input id="root-folder-path" name="path" class="form__control" required placeholder="/data/media/tv" />
        <p class="form__hint">Must be a directory this container can read and write.</p>
      </div>
      <div class="form__actions">
        <button type="submit" class="button button--primary">Add folder</button>
      </div>
    </form>
    <div class="table-wrap">
      <table class="table mt-4">
        <thead><tr><th>#</th><th>Module</th><th>Path</th><th></th></tr></thead>
        <tbody>${rows.length === 0 ? `<tr><td colspan="4" class="text-muted">No root folders yet. Add one before scanning.</td></tr>` : rows}</tbody>
      </table>
    </div>
  </article>`;
}

function jobsSettings(jobs: ShellRoutesDeps["jobs"]): string {
  const jobDefinitions = jobs?.list() ?? [];
  const rows = jobDefinitions
    .map((job) => {
      const running = jobs?.isRunning(job.name) === true;
      return `<tr>
        <td class="table__mono">${escapeHtml(job.name)}</td>
        <td>${job.intervalMs === undefined ? "Manual only" : `${String(Math.trunc(job.intervalMs / 1000 / 60))} min`}</td>
        <td>${running ? badge("running") : badge("pending", "idle")}</td>
        <td>
          <form method="post" action="/settings/jobs/${escapeHtml(job.name)}/run">
            <button type="submit" class="button button--small button--primary" ${running ? "disabled" : ""}>Run now</button>
          </form>
        </td>
      </tr>`;
    })
    .join("");

  const runs = jobs?.listRuns({ limit: 20 }) ?? [];
  const runRows = runs
    .map(
      (run) => `<tr>
        <td class="table__mono">${escapeHtml(run.jobName)}</td>
        <td>${escapeHtml(formatDateTime(run.startedAt))}</td>
        <td>${run.finishedAt === null ? "—" : escapeHtml(formatDateTime(run.finishedAt))}</td>
        <td>${badge(run.status, run.status)}</td>
        <td class="table__mono">${run.error === null ? "—" : escapeHtml(run.error)}</td>
      </tr>`,
    )
    .join("");

  return `<article class="card">
    <div class="section-head">
      <h2 class="card__title">Jobs</h2>
      <span class="section-head__meta">07 / schedule</span>
    </div>
    <p class="text-muted">Scheduled and manual jobs. Trigger one now or inspect recent runs below.</p>
    <div class="table-wrap">
      <table class="table mt-4">
        <thead><tr><th>Job</th><th>Schedule</th><th>Status</th><th></th></tr></thead>
        <tbody>${rows.length === 0 ? `<tr><td colspan="4" class="text-muted">No jobs registered.</td></tr>` : rows}</tbody>
      </table>
    </div>
    <h3 class="card__title mt-4">Recent runs</h3>
    <div class="table-wrap">
      <table class="table">
        <thead><tr><th>Job</th><th>Started</th><th>Finished</th><th>Status</th><th>Error</th></tr></thead>
        <tbody>${runRows.length === 0 ? `<tr><td colspan="5" class="text-muted">No runs yet.</td></tr>` : runRows}</tbody>
      </table>
    </div>
  </article>`;
}

function blocklistSettings(db: Database): string {
  const repository = createReleasesRepository(db);
  const entries = repository.listBlocklist();
  const rows = entries
    .map(
      (entry) => `<tr>
        <td>${escapeHtml(entry.release_title)}</td>
        <td class="table__mono">${entry.item_id === null ? "—" : String(entry.item_id)}</td>
        <td class="table__mono">${entry.indexer_id === null ? "—" : String(entry.indexer_id)}</td>
        <td>${escapeHtml(entry.reason)}</td>
        <td>
          <form method="post" action="/settings/blocklist/${String(entry.id)}/remove">
            <button type="submit" class="button button--small">Allow again</button>
          </form>
        </td>
      </tr>`,
    )
    .join("");

  return `<article class="card">
    <div class="section-head">
      <h2 class="card__title">Blocklist</h2>
      <span class="section-head__meta">08 / rejects</span>
    </div>
    <p class="text-muted">
      Failed releases are blocklisted automatically. Remove an entry to let Cevarr try that
      release again.
    </p>
    <div class="table-wrap">
      <table class="table mt-4">
        <thead><tr><th>Release</th><th>Item</th><th>Indexer</th><th>Reason</th><th></th></tr></thead>
        <tbody>${rows.length === 0 ? `<tr><td colspan="5" class="text-muted">No blocklisted releases.</td></tr>` : rows}</tbody>
      </table>
    </div>
  </article>`;
}

function modulesSettings(modules: readonly ModuleManifest[]): string {
  const items =
    modules.length === 0
      ? emptyState({
          title: "No modules active",
          description: "Add modules to cevarr.config.json and restart Cevarr.",
        })
      : `<ul class="list">${modules
          .map((manifest) => {
            const requires =
              manifest.requires === undefined || manifest.requires.length === 0
                ? ""
                : `<span class="table__sub">Requires: ${manifest.requires.map((id) => escapeHtml(id)).join(", ")}</span>`;
            return `<li class="list__item" data-module-id="${escapeHtml(manifest.id)}">
              <div>
                <p class="list__title">${escapeHtml(manifest.name)}</p>
                <span class="list__meta">${escapeHtml(manifest.id)}</span>
                ${requires}
              </div>
              ${badge("available", "active")}
            </li>`;
          })
          .join("")}</ul>`;

  return `<article class="card">
    <div class="section-head">
      <h2 class="card__title">Modules</h2>
      <span class="section-head__meta">09 / extensions</span>
    </div>
    <p class="text-muted">
      Modules are chosen when Cevarr is installed. Activation is applied at boot, so
      changing it requires editing <code>cevarr.config.json</code> and restarting Cevarr.
    </p>
    <h3 class="card__title mt-4">Active modules</h3>
    ${items}
  </article>`;
}

function aboutSettings(settings: SettingsService): string {
  return `<article class="card">
    <div class="section-head">
      <h2 class="card__title">About / credits</h2>
      <span class="section-head__meta">10 / colophon</span>
    </div>
    <p>
      Cevarr is a self-hosted media library. It watches your shows and films, searches
      indexers, sends releases to a download client, and files the results into your library.
    </p>
    <h3 class="card__title mt-4">Metadata</h3>
    <p class="text-muted">
      Metadata and artwork come from TMDB. This product uses the TMDB API but is not endorsed
      or certified by TMDB.
    </p>
    <p><a href="https://www.themoviedb.org/" rel="noreferrer noopener">themoviedb.org</a></p>
    <p><a href="https://developer.themoviedb.org/docs/terms-of-use" rel="noreferrer noopener">TMDB terms of use</a></p>
    <div class="facts mt-4">
      <span class="facts__label">TMDB key</span>
      <span class="facts__value mono">${escapeHtml(settings.mask("metadata.tmdbApiKey") ?? "Not configured")}</span>
      <span class="facts__label">Interface</span>
      <span class="facts__value">Server-rendered HTML, vanilla CSS and JavaScript</span>
      <span class="facts__label">Storage</span>
      <span class="facts__value">SQLite, local to this machine</span>
    </div>
  </article>`;
}

function dashboardPage(deps: ShellRoutesDeps): string {
  const library = createLibraryRepository(deps.db);
  const downloadRepository = createDownloadRepository(deps.db);
  const timezone = deps.settings.get("general.timezone") ?? "UTC";
  const enabledModules = new Set((deps.modules ?? []).map((manifest) => manifest.id));
  const hasTv = enabledModules.has("tv");
  const hasMovies = enabledModules.has("movies");
  const activeModules = [hasTv ? "tv" : null, hasMovies ? "movies" : null].filter(
    (module): module is "tv" | "movies" => module !== null,
  );

  const tvTotal = hasTv ? library.findItems({ module: "tv", limit: 1, offset: 0 }).total : 0;
  const moviesTotal = hasMovies
    ? library.findItems({ module: "movies", limit: 1, offset: 0 }).total
    : 0;
  const wanted = activeModules.reduce(
    (sum, module) =>
      sum +
      WANTED_STATUSES.reduce(
        (statusSum, status) =>
          statusSum + library.findItems({ module, status, limit: 1, offset: 0 }).total,
        0,
      ),
    0,
  );

  const downloads = downloadRepository.listDownloads();
  const queue = downloads.filter((row) => ACTIVE_QUEUE_STATUSES.has(row.status));
  const downloading = queue.filter(
    (row) => row.status === "grabbed" || row.status === "downloading",
  ).length;
  const queueCounts = {
    active: queue.length,
    downloading,
    paused: queue.filter((row) => row.status === "paused").length,
    failed: queue.filter((row) => row.status === "failed").length,
    completed: queue.filter((row) => row.status === "completed").length,
  };

  const today = formatDate(new Date());
  const nextWeek = addDays(new Date(), 7);
  const upcoming = library.findUpcomingEpisodes({
    from: today,
    to: formatDate(nextWeek),
  });
  const history = downloadRepository.listHistory({ limit: 6 });

  const recentItems = activeModules
    .flatMap((module) => library.findItems({ module, limit: 8, offset: 0 }).items)
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 8);

  const frames =
    recentItems.length === 0
      ? ""
      : `<section class="roll" aria-labelledby="contact-roll-title">
          <div class="section-head">
            <h2 class="card__title" id="contact-roll-title">Recent frames</h2>
            <span class="section-head__meta">${String(recentItems.length)} of ${escapeHtml(String(tvTotal + moviesTotal))}</span>
          </div>
          <div class="roll__strip">
            ${recentItems
              .map((item) => {
                const href = moduleHref(item.module, item.id) ?? "/";
                return `<a class="roll__frame" href="${escapeHtml(href)}">
                  <span class="roll__top">
                    <span>${escapeHtml(item.module === "tv" ? "TV" : "FILM")} / ${frameCode(item.id)}</span>
                    <span class="roll__mark roll__mark--${statusTone(item.status)}" aria-hidden="true"></span>
                  </span>
                  <span class="roll__title">${escapeHtml(item.title)}</span>
                  <span class="roll__meta">${item.year === null ? "—" : String(item.year)} · ${escapeHtml(item.status)}</span>
                </a>`;
              })
              .join("")}
          </div>
        </section>`;

  const onboarding =
    tvTotal + moviesTotal === 0
      ? `<article class="card">
          <p class="page-head__code">FIRST FRAME</p>
          <h2 class="roll__title">Welcome to Cevarr</h2>
          <p class="text-muted">
            Point Cevarr at a root folder, add an indexer and a download client, then add
            your first series or film. The contact sheet fills up from there.
          </p>
          <div class="form__actions mt-4">
            <a class="button button--primary" href="/settings?section=root-folders">Add a root folder</a>
            ${hasTv ? '<a class="button" href="/tv/add">Add TV</a>' : ""}
            ${hasMovies ? '<a class="button" href="/movies/add">Add a film</a>' : ""}
          </div>
        </article>`
      : "";

  const stats = `<div class="stat-grid">
    ${
      hasTv
        ? `<div class="stat">
      <span class="stat__label">Series</span>
      <span class="stat__value">${String(tvTotal)}</span>
      <a class="stat__link" href="/tv">Open library</a>
    </div>`
        : ""
    }
    ${
      hasMovies
        ? `<div class="stat">
      <span class="stat__label">Films</span>
      <span class="stat__value">${String(moviesTotal)}</span>
      <a class="stat__link" href="/movies">Open library</a>
    </div>`
        : ""
    }
    <div class="stat">
      <span class="stat__label">Wanted</span>
      <span class="stat__value">${String(wanted)}</span>
      <a class="stat__link" href="/calendar">On the calendar</a>
    </div>
    <div class="stat">
      <span class="stat__label">Downloading</span>
      <span class="stat__value" data-queue-count="downloading">${String(queueCounts.downloading)}</span>
      <a class="stat__link" href="/queue">Open queue</a>
    </div>
  </div>`;

  const queueItems =
    queue.length === 0
      ? `<p class="text-muted">Nothing is downloading.</p>`
      : `<ul class="list">${queue
          .slice(0, 5)
          .map((row) => {
            const percent = Math.max(0, Math.min(100, Math.round(row.progress)));
            return `<li class="list__item">
              <div style="min-width:0;flex:1 1 220px">
                <p class="list__title">${escapeHtml(row.releaseTitle)}</p>
                <div class="progress mt-2" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${String(percent)}" aria-label="Progress for ${escapeHtml(row.releaseTitle)}">
                  <span class="progress__bar" style="width:${String(percent)}%"></span>
                </div>
              </div>
              <span>${badge(row.status)}</span>
            </li>`;
          })
          .join("")}</ul>`;

  const upcomingItems =
    upcoming.length === 0
      ? `<p class="text-muted">No episodes air in the next week.</p>`
      : `<ul class="list">${upcoming
          .slice(0, 5)
          .map(
            (episode) => `<li class="list__item">
              <div>
                <a class="list__title" href="/tv/${String(episode.itemId)}">${escapeHtml(episode.seriesTitle)}</a>
                <span class="table__sub">S${String(episode.seasonNumber)}E${String(episode.episodeNumber)} · ${escapeHtml(episode.title)}</span>
              </div>
              <span class="list__meta">${escapeHtml(formatDay(episode.airDate, timezone))}</span>
            </li>`,
          )
          .join("")}</ul>`;

  const historyItems =
    history.length === 0
      ? `<p class="text-muted">No activity recorded yet.</p>`
      : `<ul class="list">${history
          .map((event) => {
            const item = event.itemId === null ? null : library.findItemById(event.itemId);
            const href = item === null ? null : moduleHref(item.module, item.id);
            const label = item === null ? event.eventType : item.title;
            return `<li class="list__item">
              <div>
                ${
                  href === null
                    ? `<span class="list__title">${escapeHtml(label)}</span>`
                    : `<a class="list__title" href="${escapeHtml(href)}">${escapeHtml(label)}</a>`
                }
                <span class="table__sub">${escapeHtml(event.eventType)}</span>
              </div>
              <span class="list__meta">${escapeHtml(formatDateTime(event.createdAt, timezone))}</span>
            </li>`;
          })
          .join("")}</ul>`;

  const rootFolderCount =
    library.findRootFolders("tv").length + library.findRootFolders("movies").length;
  const clientCount = downloadRepository.listDownloadClients().length;
  const indexerRegistry = createIndexerRegistry(deps.db, deps.logger, deps.settings);
  const indexerCount = indexerRegistry.enabled().length;
  const tmdbConfigured = (deps.settings.get("metadata.tmdbApiKey") ?? "") !== "";

  const health = `<div class="health">
    <div class="health__item">
      <span class="health__dot health__dot--ok" aria-hidden="true"></span>
      <span class="health__label">Database</span>
      <span class="health__value">ok</span>
    </div>
    <div class="health__item">
      <span class="health__dot health__dot--${tmdbConfigured ? "ok" : "warn"}" aria-hidden="true"></span>
      <span class="health__label">TMDB metadata</span>
      <span class="health__value">${tmdbConfigured ? "configured" : "key missing"}</span>
    </div>
    <div class="health__item">
      <span class="health__dot health__dot--${rootFolderCount > 0 ? "ok" : "warn"}" aria-hidden="true"></span>
      <span class="health__label">Root folders</span>
      <span class="health__value">${String(rootFolderCount)}</span>
    </div>
    <div class="health__item">
      <span class="health__dot health__dot--${clientCount > 0 ? "ok" : "warn"}" aria-hidden="true"></span>
      <span class="health__label">Download clients</span>
      <span class="health__value">${String(clientCount)}</span>
    </div>
    <div class="health__item">
      <span class="health__dot health__dot--${indexerCount > 0 ? "ok" : "warn"}" aria-hidden="true"></span>
      <span class="health__label">Indexers</span>
      <span class="health__value">${String(indexerCount)}</span>
    </div>
  </div>`;

  return `
    ${onboarding}
    ${stats}
    ${frames}
    <div class="ops-grid">
      <section class="card" aria-labelledby="queue-title">
        <div class="section-head">
          <h2 class="card__title" id="queue-title">Queue</h2>
          <a class="section-head__meta" href="/queue">View all</a>
        </div>
        ${queueItems}
      </section>
      <section class="card" aria-labelledby="upcoming-title">
        <div class="section-head">
          <h2 class="card__title" id="upcoming-title">Next seven days</h2>
          <a class="section-head__meta" href="/calendar">Calendar</a>
        </div>
        ${upcomingItems}
      </section>
      <section class="card" aria-labelledby="history-title">
        <div class="section-head">
          <h2 class="card__title" id="history-title">Recent activity</h2>
          <a class="section-head__meta" href="/history">History</a>
        </div>
        ${historyItems}
      </section>
      <section class="card" aria-labelledby="health-title">
        <div class="section-head">
          <h2 class="card__title" id="health-title">System</h2>
          <a class="section-head__meta" href="/settings">Settings</a>
        </div>
        ${health}
      </section>
    </div>
  `;
}

interface CalendarContext {
  readonly deps: ShellRoutesDeps;
  readonly from: string;
  readonly to: string;
  readonly monitored: boolean;
  readonly timezone: string;
}

function episodeLine(episode: UpcomingEpisode): string {
  return `<li class="calendar__episode">
    <a href="/tv/${String(episode.itemId)}">${escapeHtml(episode.seriesTitle)}</a>
    <span class="calendar__episode-code">S${String(episode.seasonNumber)}E${String(episode.episodeNumber)}</span>
  </li>`;
}

function episodesByDay(episodes: readonly UpcomingEpisode[]): Map<string, UpcomingEpisode[]> {
  const byDay = new Map<string, UpcomingEpisode[]>();
  for (const episode of episodes) {
    const day = episode.airDate ?? "";
    if (day === "") {
      continue;
    }
    const existing = byDay.get(day);
    if (existing === undefined) {
      byDay.set(day, [episode]);
    } else {
      existing.push(episode);
    }
  }
  return byDay;
}

function weekView(context: CalendarContext): string {
  const start = pageStartDate(new Date(`${context.from}T00:00:00Z`));
  const library = createLibraryRepository(context.deps.db);
  const episodes = library.findUpcomingEpisodes({
    from: context.from,
    to: context.to,
    monitored: context.monitored,
  });
  const byDay = episodesByDay(episodes);
  const today = formatDate(new Date());

  const days = Array.from({ length: 7 }, (_, index) => {
    const date = addDays(start, index);
    const dateString = formatDate(date);
    const items = byDay.get(dateString) ?? [];
    return `<article class="calendar__day${dateString === today ? " calendar__day--today" : ""}" aria-label="${escapeHtml(formatWeekday(date))} ${escapeHtml(dayLabel(date))}">
      <div class="calendar__day-head">
        <span class="calendar__day-name">${escapeHtml(formatWeekday(date))}</span>
        <span>${escapeHtml(dayLabel(date))}</span>
      </div>
      ${
        items.length === 0
          ? `<p class="calendar__empty">Nothing scheduled</p>`
          : `<ul class="calendar__episodes">${items.map((episode) => episodeLine(episode)).join("")}</ul>`
      }
    </article>`;
  }).join("");

  return `<div class="calendar__week">${days}</div>`;
}

function monthView(context: CalendarContext): string {
  const reference = pageStartDate(new Date(`${context.from}T00:00:00Z`));
  const monthStart = new Date(Date.UTC(reference.getUTCFullYear(), reference.getUTCMonth(), 1));
  const monthEnd = new Date(Date.UTC(reference.getUTCFullYear(), reference.getUTCMonth() + 1, 0));
  const gridStart = addDays(monthStart, -((monthStart.getUTCDay() + 6) % 7));
  const gridEnd = addDays(monthEnd, (7 - monthEnd.getUTCDay()) % 7);
  const from = formatDate(addDays(gridStart, 0));
  const to = formatDate(addDays(gridEnd, 0));

  const library = createLibraryRepository(context.deps.db);
  const episodes = library.findUpcomingEpisodes({ from, to, monitored: context.monitored });
  const byDay = episodesByDay(episodes);
  const today = formatDate(new Date());

  const heads = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]
    .map((day) => `<div class="calendar__month-head">${day}</div>`)
    .join("");

  const cells: string[] = [];
  const totalDays = Math.round((gridEnd.getTime() - gridStart.getTime()) / 86_400_000) + 1;
  for (let index = 0; index < totalDays; index++) {
    const date = addDays(gridStart, index);
    const dateString = formatDate(date);
    const items = byDay.get(dateString) ?? [];
    const outside = date.getUTCMonth() !== monthStart.getUTCMonth();
    const classes = cx(
      "calendar__month-day",
      outside && "calendar__month-day--outside",
      dateString === today && "calendar__month-day--today",
      items.length > 0 && "calendar__month-day--has-episodes",
    );
    cells.push(`<div class="${classes}">
      <span class="calendar__month-number">${String(date.getUTCDate())}</span>
      ${
        items.length === 0
          ? ""
          : `<ul class="calendar__month-list">${items
              .slice(0, 3)
              .map(
                (episode) =>
                  `<li><a href="/tv/${String(episode.itemId)}" title="${escapeHtml(episode.seriesTitle)} S${String(episode.seasonNumber)}E${String(episode.episodeNumber)}">${escapeHtml(episode.seriesTitle)}</a></li>`,
              )
              .join("")}</ul>`
      }
    </div>`);
  }

  return `<div class="calendar__month">
    ${heads}
    ${cells.join("")}
  </div>`;
}

function calendarControls(options: {
  readonly view: "week" | "month";
  readonly referenceDate: Date;
  readonly monitored: boolean;
  readonly from: string;
  readonly to: string;
}): string {
  const step = options.view === "week" ? 7 : 0;
  const base = pageStartDate(options.referenceDate);
  const previous =
    options.view === "week" ? addDays(base, -step) : addMonths(addMonths(base, -1), 0);
  const next = options.view === "week" ? addDays(base, step) : addMonths(base, 1);
  const today = new Date();
  const params = (date: Date): string =>
    `?view=${options.view}&date=${formatDate(date)}${options.monitored ? "&monitored=true" : ""}`;
  const range =
    options.view === "week"
      ? `${escapeHtml(dayLabel(base))} – ${escapeHtml(dayLabel(addDays(base, 6)))}`
      : new Intl.DateTimeFormat("en-GB", {
          month: "long",
          year: "numeric",
          timeZone: "UTC",
        }).format(base);

  return `<div class="toolbar">
    <div class="chips" aria-label="Calendar view">
      <a class="chip${options.view === "week" ? " chip--current" : ""}" href="?view=week&date=${formatDate(base)}${options.monitored ? "&monitored=true" : ""}">Week</a>
      <a class="chip${options.view === "month" ? " chip--current" : ""}" href="?view=month&date=${formatDate(base)}${options.monitored ? "&monitored=true" : ""}">Month</a>
    </div>
    <form method="get" action="/calendar" class="form">
      <input type="hidden" name="view" value="${options.view}" />
      <input type="hidden" name="date" value="${formatDate(base)}" />
      <label class="checkbox">
        <input type="checkbox" name="monitored" value="true" ${options.monitored ? "checked" : ""} />
        Monitored only
      </label>
      <button type="submit" class="button button--small">Apply</button>
    </form>
    <div class="toolbar__actions">
      <span class="section-head__meta">${range}</span>
      <a class="icon-button" href="${params(previous)}" aria-label="Previous ${options.view}" title="Previous">${icon("left")}</a>
      <a class="button button--small" href="${params(today)}">Today</a>
      <a class="icon-button" href="${params(next)}" aria-label="Next ${options.view}" title="Next">${icon("right")}</a>
    </div>
  </div>`;
}

function calendarMessage(deps: ShellRoutesDeps, message: string): Response {
  return errorPage(deps, "Calendar", message, 400);
}

function searchPage(options: {
  readonly query: string;
  readonly results: readonly ItemSummary[];
}): string {
  const { query, results } = options;
  const form = `<form class="form form--wide" method="get" action="/search" role="search">
    <div class="form__field">
      <label class="form__label" for="search-query">Search the library</label>
      <input
        id="search-query"
        name="q"
        type="search"
        class="form__control"
        value="${escapeHtml(query)}"
        placeholder="Title, e.g. The Bear"
        autofocus
        autocomplete="off"
      />
      <p class="form__hint">Enter at least two characters. Search matches titles in both modules.</p>
    </div>
    <div class="form__actions">
      <button class="button button--primary" type="submit">Search</button>
    </div>
  </form>`;

  if (query.trim().length < 2) {
    return `${form}${emptyState({
      title: "Start with a title",
      description: "Type a show or film name above to search the whole library.",
    })}`;
  }

  if (results.length === 0) {
    return `${form}${emptyState({
      title: "No matches",
      description: `Nothing in the library matches "${query.trim()}".`,
      action: { href: "/tv/add", label: "Add a series" },
    })}`;
  }

  const groups = ["tv", "movies"]
    .map((module) => {
      const items = results.filter((item) => item.module === module);
      if (items.length === 0) {
        return "";
      }
      return `<section class="card" aria-labelledby="search-${module}">
        <div class="section-head">
          <h2 class="card__title" id="search-${module}">${module === "tv" ? "TV" : "Films"}</h2>
          <span class="section-head__meta">${String(items.length)} matches</span>
        </div>
        <div class="table-wrap">
          <table class="table">
            <thead><tr><th>Frame</th><th>Title</th><th>Year</th><th>Status</th></tr></thead>
            <tbody>${items
              .map(
                (item) => `<tr>
                  <td class="table__mono">${frameCode(item.id)}</td>
                  <td><a href="${escapeHtml(moduleHref(item.module, item.id) ?? "/")}">${escapeHtml(item.title)}</a></td>
                  <td>${item.year === null ? "—" : String(item.year)}</td>
                  <td>${badge(item.status)}</td>
                </tr>`,
              )
              .join("")}</tbody>
          </table>
        </div>
      </section>`;
    })
    .join("");

  return `${form}<p class="section-head__meta">${String(results.length)} matches for "${escapeHtml(query.trim())}"</p>${groups}`;
}

function scanService(deps: ShellRoutesDeps): ReturnType<typeof createScanService> {
  return createScanService({
    db: deps.db,
    library: createLibraryRepository(deps.db),
    metadata: deps.metadata,
    logger: deps.logger,
  });
}

function scanPage(deps: ShellRoutesDeps): string {
  const library = createLibraryRepository(deps.db);
  const folders = [
    // eslint-disable-next-line eslint/prefer-object-spread -- Object.assign needed to satisfy oxc/no-map-spread
    ...library.findRootFolders("tv").map((folder) => Object.assign({}, folder, { module: "tv" })),
    ...library
      .findRootFolders("movies")
      // eslint-disable-next-line eslint/prefer-object-spread -- same reason
      .map((folder) => Object.assign({}, folder, { module: "movies" })),
  ];
  const options = folders
    .map(
      (folder) =>
        `<option value="${String(folder.id)}" data-module="${folder.module}">${escapeHtml(folder.module === "tv" ? "TV" : "Movies")} — ${escapeHtml(folder.path)}</option>`,
    )
    .join("");

  const form =
    folders.length === 0
      ? emptyState({
          title: "No root folders to scan",
          description: "Add a root folder in settings before scanning the library.",
          action: { href: "/settings?section=root-folders", label: "Add a root folder" },
        })
      : `<form method="post" action="/scan/start" class="form">
          <div class="form__field">
            <label class="form__label" for="scan-module">Module</label>
            <select id="scan-module" name="module" class="form__control" required>
              <option value="tv">TV</option>
              <option value="movies">Movies</option>
            </select>
            <p class="form__hint">The chosen root folder must belong to this module.</p>
          </div>
          <div class="form__field">
            <label class="form__label" for="scan-root-folder">Root folder</label>
            <select id="scan-root-folder" name="rootFolderId" class="form__control" required>
              <option value="">Select a root folder</option>
              ${options}
            </select>
          </div>
          <div class="form__actions">
            <button type="submit" class="button button--primary">Scan folder</button>
          </div>
        </form>`;

  return `<div class="ops-grid">
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Library scan</h2>
        <span class="section-head__meta">New session</span>
      </div>
      <p class="text-muted">
        A scan lists video files under the chosen root folder, asks TMDB for a match, and
        stages every candidate for review before anything is imported.
      </p>
      <div class="mt-4">${form}</div>
    </article>
    <article class="card card--quiet">
      <h2 class="card__title">How scanning works</h2>
      <ol class="list">
        <li class="list__item"><span class="list__meta">01</span><span>List video files recursively.</span></li>
        <li class="list__item"><span class="list__meta">02</span><span>Match each file against TMDB.</span></li>
        <li class="list__item"><span class="list__meta">03</span><span>Review pending matches.</span></li>
        <li class="list__item"><span class="list__meta">04</span><span>Confirm or skip, then execute.</span></li>
      </ol>
      <p class="form__hint mt-4">
        Imported files keep their names on disk. Cevarr records the path and quality.
      </p>
    </article>
  </div>`;
}

function scanSessionPage(
  session: NonNullable<ReturnType<ReturnType<typeof createScanService>["getSession"]>>,
  results: ReturnType<ReturnType<typeof createScanService>["listResults"]>,
): string {
  const pending = results.filter((result) => result.status === "pending");
  const confirmed = results.filter((result) => result.status === "confirmed");
  const skipped = results.filter((result) => result.status === "skipped");
  const rows = results
    .map(
      (result) => `<tr>
        <td class="table__mono">${escapeHtml(result.relativePath)}</td>
        <td>${escapeHtml(result.matchedTitle)}
          <span class="table__sub">${result.matchedYear === null ? "—" : String(result.matchedYear)} · confidence ${String(result.confidence)}</span>
        </td>
        <td>${badge(result.status)}</td>
        <td>
          ${
            result.status === "pending"
              ? `<div class="flex gap-2">
                  <form method="post" action="/scan/${String(session.id)}/results/${String(result.id)}/confirm">
                    <button type="submit" class="button button--small button--primary">Confirm</button>
                  </form>
                  <form method="post" action="/scan/${String(session.id)}/results/${String(result.id)}/skip">
                    <button type="submit" class="button button--small">Skip</button>
                  </form>
                </div>`
              : `<span class="text-muted">—</span>`
          }
        </td>
      </tr>`,
    )
    .join("");

  const canExecute = session.status === "in_progress";
  return `<article class="card">
    <div class="section-head">
      <h2 class="card__title">Scan session ${String(session.id)}</h2>
      <span class="section-head__meta">${escapeHtml(session.status)}</span>
    </div>
    <div class="facts">
      <span class="facts__label">Module</span><span class="facts__value">${escapeHtml(session.module === "tv" ? "TV" : "Movies")}</span>
      <span class="facts__label">Root</span><span class="facts__value mono">${escapeHtml(session.rootFolder)}</span>
      <span class="facts__label">Started</span><span class="facts__value">${escapeHtml(formatDateTime(session.createdAt))}</span>
    </div>
    <div class="toolbar mt-4">
      <div class="toolbar__actions">
        ${
          canExecute
            ? `<form method="post" action="/scan/${String(session.id)}/execute">
                <button type="submit" class="button button--primary">Execute scan</button>
              </form>`
            : `<a class="button" href="/scan">New scan</a>`
        }
      </div>
      <p class="section-head__meta">${String(pending.length)} pending · ${String(confirmed.length)} confirmed · ${String(skipped.length)} skipped</p>
    </div>
    <div class="table-wrap">
      <table class="table mt-4">
        <thead><tr><th>File</th><th>Match</th><th>Status</th><th></th></tr></thead>
        <tbody>${rows.length === 0 ? `<tr><td colspan="4" class="text-muted">Run the scan to list candidates.</td></tr>` : rows}</tbody>
      </table>
    </div>
  </article>`;
}

export function withShellRoutes(app: Elysia, deps: ShellRoutesDeps): AnyElysia {
  registerModuleNavigation(deps.settings, deps.nav ?? []);
  const timezone = (): string => deps.settings.get("general.timezone") ?? "UTC";

  return app
    .get("/", (): Response =>
      page(deps, dashboardPage(deps), "Dashboard", "/", 200, "Contact sheet of the library"),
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
      const section =
        SECTIONS.find((item) => item.id === url.searchParams.get("section")) ?? SECTIONS[0];
      const body = settingsPage({
        section: section.id,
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
