import type { Database } from "bun:sqlite";
import type { Logger } from "../../core/logging";
import type { SettingsService } from "../../core/settings";
import type { ModuleManifest } from "../../core/modules";
import { createLibraryRepository } from "../../core/library/repository";
import { createDownloadRepository } from "../../core/downloads/repository";
import { createIndexerRegistry } from "../../core/indexers/registry";
import { escapeHtml, badge, frameCode, moduleHref, statusTone } from "../html";

export interface DashboardDeps {
  readonly db: Database;
  readonly logger: Logger;
  readonly settings: SettingsService;
  readonly modules?: readonly ModuleManifest[];
}

export interface DashboardPageOptions {
  readonly deps: DashboardDeps;
  readonly formatDate: (date: Date) => string;
  readonly formatDay: (date: string | null, timezone: string) => string;
  readonly formatDateTime: (createdAt: string, timezone: string) => string;
}

const ACTIVE_QUEUE_STATUSES = new Set(["grabbed", "downloading", "paused", "failed", "completed"]);
const WANTED_STATUSES = ["wanted", "missing"] as const;

export function dashboardPage(options: DashboardPageOptions): string {
  const { deps, formatDate, formatDay, formatDateTime } = options;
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
  const nextWeek = new Date(today);
  nextWeek.setUTCDate(nextWeek.getUTCDate() + 7);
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
