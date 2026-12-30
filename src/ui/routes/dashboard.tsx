/* eslint-disable import/max-dependencies -- the dashboard draws on every core repository */
import { stoppedProblem } from "../stopped-series";
import type { DownloadService } from "../../core/downloads/service";
import { clientCountWords, isLastKnown, LAST_KNOWN, silentClientLabel, silentClientWords } from "../client-notice";
import { todayIn } from "../../core/day";
import type { Database } from "bun:sqlite";
import { dailyBackupError } from "../../core/backups";
import { readCoreSettings } from "../../core/core-settings";
import type { Logger } from "../../core/logging";
import type { SettingsService } from "../../core/settings";
import type { ModuleManifest } from "../../core/modules";
import { absentFolders } from "../../core/library/gone-files";
import type { AbsentFolder } from "../../core/library/gone-files";
import { withStatus } from "../../core/library/listing";
import { createLibraryRepository } from "../../core/library/repository";
import type { LibraryRepository } from "../../core/library/repository";
import { createWanted } from "../../core/releases/wanted";
import { createDownloadRepository } from "../../core/downloads/repository";
import type { DownloadRow } from "../../core/downloads/types";
import { createIndexerRegistry } from "../../core/indexers/registry";
import type { IndexerRow } from "../../core/indexers/types";
import { absentFolderWords } from "../absent-folder";
import { TMDB_REFUSED, tmdbKeyState } from "../tmdb-key";
import type { TmdbKeyState } from "../tmdb-key";
import type { MetadataProvider } from "../../core/metadata/types";
import { asString, badge, escapeHtml, moduleHref, statusTone, statusWords } from "../html";
import { downloadSubjects } from "../download-subject";
import { RELEASE_KINDS, releasesBetween } from "./calendar";
import { eventLabel, eventRelease, historyDetails } from "../history-details";
import { historySubject } from "../history-subject";
import { failureWords, noClientEnabled } from "../../modules/downloads/display";
import { activeLibraries, isLibraryModule, LIBRARY_MODULES, libraryFor } from "../../core/libraries";

export interface DashboardDeps {
  readonly downloadsService: Pick<DownloadService, "silentClients">;
  readonly db: Database;
  readonly logger: Logger;
  readonly settings: SettingsService;
  readonly metadata: MetadataProvider;
  readonly modules?: readonly ModuleManifest[];
}

export interface DashboardPageOptions {
  readonly deps: DashboardDeps;
  readonly formatDay: (date: string | null) => string;
  readonly formatDateTime: (createdAt: string, timezone: string) => string;
}

const ACTIVE_QUEUE_STATUSES = new Set(["grabbed", "downloading", "paused", "failed", "completed"]);

interface Problem {
  readonly status: string;
  readonly label: string;
  readonly message: string;
  readonly href: string;
  readonly action: string;
}

function indexerMessage(indexer: IndexerRow): string {
  return indexer.consecutiveFailures > 1
    ? `Indexer ${indexer.name} has failed ${String(indexer.consecutiveFailures)} times in a row.`
    : `Indexer ${indexer.name} failed its last test.`;
}

function absentProblem(folder: AbsentFolder): Problem {
  return {
    status: "failed",
    label: "Not found",
    message: absentFolderWords(folder),
    href: "/settings?section=root-folders",
    action: "Open root folders",
  };
}

/** One failed download is named with its reason; several are counted. */
function failedProblem(failed: readonly DownloadRow[], library: LibraryRepository): Problem | null {
  const [first] = failed;
  if (first === undefined) {
    return null;
  }
  const alone = failed.length === 1;
  const name = downloadSubjects(library, [first]).get(first.id)?.name ?? first.releaseTitle;
  return {
    status: "failed",
    label: "Failed",
    message: alone ? `${name}: ${failureWords(first.error)}` : `${String(failed.length)} downloads failed.`,
    href: alone ? `/queue?status=failed#download-${String(first.id)}` : "/queue?status=failed",
    action: alone ? "Show in queue" : "Show failed downloads",
  };
}

/** What the last checks of the enabled indexers came to; unknown until one has run. */
function indexerCheck(
  indexers: readonly IndexerRow[],
  failing: number,
): { readonly dot: "ok" | "warn" | "unknown"; readonly words: string } {
  const count = String(indexers.length);
  if (indexers.length === 0) {
    return { dot: "warn", words: count };
  }
  if (failing > 0) {
    return { dot: "warn", words: `${count}, last check failed` };
  }
  return indexers.every((indexer) => indexer.lastTestOk === true)
    ? { dot: "ok", words: `${count}, last check worked` }
    : { dot: "unknown", words: `${count}, not checked yet` };
}

const TMDB_CHECK: Readonly<Record<TmdbKeyState, { readonly dot: string; readonly words: string }>> = {
  missing: { dot: "warn", words: "key missing" },
  refused: { dot: "danger", words: "key refused" },
  accepted: { dot: "ok", words: "key works" },
  unused: { dot: "unknown", words: "key saved" },
};

function attentionBand(problems: readonly Problem[]): string {
  if (problems.length === 0) {
    return "";
  }
  return asString(
    <section class="card attention" aria-labelledby="attention-title">
      <h2 class="card__title" id="attention-title">
        Needs attention
      </h2>
      <ul class="attention__list">
        {problems.map((problem) =>
          asString(
            <li class="attention__item">
              <span>{badge(problem.status, problem.label)}</span>
              <span class="attention__message">{escapeHtml(problem.message)}</span>
              <a href={problem.href}>{problem.action}</a>
            </li>,
          ),
        )}
      </ul>
    </section>,
  );
}

export function dashboardPage(options: DashboardPageOptions): string {
  const { deps, formatDay, formatDateTime } = options;
  const library = createLibraryRepository(deps.db);
  const downloadRepository = createDownloadRepository(deps.db);
  const { timezone } = readCoreSettings(deps.settings);
  const activeModules = activeLibraries(deps.modules ?? []);

  const wanted = createWanted({ db: deps.db, settings: deps.settings }).overview(activeModules);
  const libraries = activeModules.map((module) => {
    const { basePath, addLabel, countLabel, wantedNoun } = libraryFor(module);
    return {
      module,
      href: basePath,
      addText: addLabel,
      countLabel,
      wantedText: `Wanted ${wantedNoun}`,
      total: library.findItems({ module, limit: 1, offset: 0 }).total,
      wanted: wanted.missing.filter((target) => target.module === module).length,
    };
  });
  const libraryTotal = libraries.reduce((sum, entry) => sum + entry.total, 0);

  const downloads = downloadRepository.listDownloads();
  const queue = downloadRepository.withRecordedReasons(
    downloads.filter((row) => ACTIVE_QUEUE_STATUSES.has(row.status)),
  );
  const downloading = queue.filter((row) => row.status === "grabbed" || row.status === "downloading").length;

  // Air dates are calendar dates, so the days are counted in UTC from today.
  const today = todayIn(timezone);
  const nextWeek = new Date(today);
  nextWeek.setUTCDate(nextWeek.getUTCDate() + 7);
  const upcoming = releasesBetween(deps.db, {
    from: today,
    to: nextWeek.toISOString().slice(0, 10),
    monitored: false,
  });
  const history = downloadRepository.listHistory({ limit: 6 });

  const recentItems = withStatus(
    deps.db,
    deps.settings,
    activeModules
      .flatMap((module) => library.findItems({ module, limit: 8, offset: 0 }).items)
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 8),
  );

  const frames =
    recentItems.length === 0
      ? ""
      : asString(
          <section class="roll" aria-labelledby="contact-roll-title">
            <div class="section-head">
              <h2 class="card__title" id="contact-roll-title">
                Recently updated
              </h2>
            </div>
            <div class="roll__strip">
              {recentItems.map((item) => {
                const href = moduleHref(item.module, item.id) ?? "/";
                return asString(
                  <a class="roll__frame" href={escapeHtml(href)}>
                    <span class="roll__top">
                      <span>
                        {escapeHtml(
                          isLibraryModule(item.module) ? libraryFor(item.module).shortLabel.toUpperCase() : "MOVIE",
                        )}
                      </span>
                      <span class={`roll__mark roll__mark--${statusTone(item.status)}`} aria-hidden="true"></span>
                    </span>
                    <span class="roll__title">{escapeHtml(item.title)}</span>
                    <span class="roll__meta">
                      {item.year === null ? "—" : String(item.year)} · {escapeHtml(statusWords(item.status))}
                    </span>
                  </a>,
                );
              })}
            </div>
          </section>,
        );

  const rootFolderCount = LIBRARY_MODULES.flatMap((module) => library.findRootFolders(module)).length;
  const clients = downloadRepository.listDownloadClients();
  const enabledClientCount = clients.filter((client) => client.enabled).length;
  const indexerRegistry = createIndexerRegistry(deps.db, deps.logger, deps.settings);
  const indexers = indexerRegistry.enabled();
  const indexerCount = indexers.length;
  const failingIndexers = indexers.filter((indexer) => indexer.lastTestOk === false || indexer.consecutiveFailures > 0);
  const tmdbKey = tmdbKeyState(deps, activeModules);
  const indexerHealth = indexerCheck(indexers, failingIndexers.length);

  const needsRootFolder = rootFolderCount === 0;
  const needsIndexer = indexerCount === 0;
  const needsClient = clients.length === 0;
  const anyPrerequisiteMissing = needsRootFolder || needsIndexer || needsClient;

  const onboarding =
    libraryTotal === 0
      ? asString(
          <article class="card">
            <h2 class="roll__title">Welcome to Cevarr</h2>
            <p class="text-muted">
              Point Cevarr at a root folder, add an indexer and a download client, then add your first title. What you
              add shows up here.
            </p>
            <div class="form__actions mt-4">
              {needsRootFolder ? (
                <a class="button button--primary" href="/settings?section=root-folders">
                  Add a root folder
                </a>
              ) : undefined}
              {needsIndexer ? (
                <a class={needsRootFolder ? "button" : "button button--primary"} href="/settings?section=indexers">
                  Add an indexer
                </a>
              ) : undefined}
              {needsClient ? (
                <a
                  class={needsRootFolder || needsIndexer ? "button" : "button button--primary"}
                  href="/settings?section=download-clients"
                >
                  Add a download client
                </a>
              ) : undefined}
              {libraries.map((entry, index) =>
                asString(
                  <a
                    class={anyPrerequisiteMissing || index > 0 ? "button" : "button button--primary"}
                    href={`${entry.href}/add`}
                  >
                    {entry.addText}
                  </a>,
                ),
              )}
            </div>
          </article>,
        )
      : "";

  const stats = asString(
    <div class="stat-grid">
      {libraries.map((entry) =>
        asString(
          <div class="stat-group">
            <a class="stat" href={entry.href}>
              <span class="stat__label">{entry.countLabel}</span>
              <span class="stat__value">{String(entry.total)}</span>
            </a>
            <a class="stat" href={`/wanted?kind=${entry.module}`}>
              <span class="stat__label">{entry.wantedText}</span>
              <span class="stat__value">{String(entry.wanted)}</span>
            </a>
          </div>,
        ),
      )}
      <a class="stat" href="/queue">
        <span class="stat__label">Downloading</span>
        <span class="stat__value" data-queue-count="downloading">
          {String(downloading)}
        </span>
      </a>
    </div>,
  );

  const silent = deps.downloadsService.silentClients();
  // The failed ones are named above, where something can be done about them.
  const running = queue.filter(({ status }) => status !== "failed");

  const problems: Problem[] = [];
  const failed = failedProblem(
    queue.filter(({ status }) => status === "failed"),
    library,
  );
  if (failed !== null) {
    problems.push(failed);
  }
  const stopped = stoppedProblem(wanted.stopped);
  if (stopped !== null) {
    problems.push(stopped);
  }
  if (noClientEnabled(clients)) {
    problems.push({
      status: "paused",
      label: "Disabled",
      message: "No download client is enabled, so nothing new can be downloaded.",
      href: "/settings?section=download-clients",
      action: "Open download clients",
    });
  }
  for (const client of silent) {
    problems.push({
      status: "paused",
      label: silentClientLabel(client),
      message: silentClientWords(client, timezone),
      href: "/settings?section=download-clients",
      action: "Open download clients",
    });
  }
  for (const indexer of failingIndexers) {
    problems.push({
      status: "failed",
      label: "Failing",
      message: indexerMessage(indexer),
      href: "/settings?section=indexers",
      action: "Open indexers",
    });
  }
  if (tmdbKey === "refused") {
    problems.push({
      status: "failed",
      label: "Key refused",
      message: TMDB_REFUSED,
      href: "/settings?section=metadata",
      action: "Open metadata",
    });
  }
  const absent = absentFolders(deps.db).filter(({ module }) => activeModules.includes(module));
  problems.push(...absent.map((folder) => absentProblem(folder)));
  const backupError = dailyBackupError(deps.db);
  if (backupError !== null) {
    problems.push({
      status: "failed",
      label: "Failed",
      message: `The daily backup failed: ${backupError}`,
      href: "/settings?section=backups",
      action: "Open backups",
    });
  }

  const shownQueue = running.slice(0, 5);
  const subjects = downloadSubjects(library, shownQueue);
  const queueItems =
    running.length === 0
      ? asString(
          <p class="text-muted">{queue.length === 0 ? "Nothing is in the queue." : "Nothing else is in the queue."}</p>,
        )
      : asString(
          <ul class="list">
            {shownQueue.map((row) => {
              const subject = subjects.get(row.id);
              const lastKnown = isLastKnown(row, { clients, silent });
              const percent = Math.max(0, Math.min(100, Math.round(row.progress)));
              return asString(
                <li class="list__item">
                  <div style="min-width:0;flex:1 1 220px">
                    {subject === undefined ? undefined : (
                      <p class="list__title">
                        <a href={subject.href}>{escapeHtml(subject.name)}</a>
                      </p>
                    )}
                    <p class="release-name release-name--line" title={escapeHtml(row.releaseTitle)}>
                      {escapeHtml(row.releaseTitle)}
                    </p>
                    {subject === undefined ? <p class="list__reason">Not linked to a library item</p> : undefined}
                    <div
                      class={lastKnown ? "progress progress--stale mt-2" : "progress mt-2"}
                      role="progressbar"
                      aria-valuemin="0"
                      aria-valuemax="100"
                      aria-valuenow={String(percent)}
                      aria-label={`Progress for ${escapeHtml(row.releaseTitle)}`}
                    >
                      <span class="progress__bar" style={`width:${String(percent)}%`}></span>
                    </div>
                    {lastKnown ? <p class="table__sub">{LAST_KNOWN}</p> : undefined}
                  </div>
                  <span>{badge(row.status)}</span>
                </li>,
              );
            })}
          </ul>,
        );

  const upcomingItems =
    upcoming.length === 0
      ? asString(<p class="text-muted">Nothing is due in the next week.</p>)
      : asString(
          <ul class="list">
            {upcoming.slice(0, 5).map((release) =>
              asString(
                <li class="list__item">
                  <div>
                    <a class="list__title" href={release.href}>
                      {escapeHtml(release.title)}
                    </a>
                    <span class="table__sub">
                      {escapeHtml(
                        [RELEASE_KINDS[release.kind], release.detail, release.name]
                          .filter((part) => part !== "")
                          .join(" · "),
                      )}
                    </span>
                  </div>
                  <span class="list__meta">{escapeHtml(formatDay(release.day))}</span>
                </li>,
              ),
            )}
          </ul>,
        );

  const places = library.findEpisodePlaces(
    history.flatMap((event) => (event.episodeId === null ? [] : [event.episodeId])),
  );
  const historyItems =
    history.length === 0
      ? asString(<p class="text-muted">No activity recorded yet.</p>)
      : asString(
          <ul class="list">
            {history.map((event) => {
              const item = event.itemId === null ? null : library.findItemById(event.itemId);
              const { href, name } = historySubject(item, event.episodeId, places);
              // Without an item the entry is a sentence, as on the History page.
              const label = name ?? historyDetails(event, "");
              const release = eventRelease(event);
              const kind = eventLabel(event.eventType);
              const sub = release === undefined ? kind : `${kind} · ${release}`;
              return asString(
                <li class="list__item">
                  <div>
                    {href === null ? (
                      <span class="list__title">{escapeHtml(label)}</span>
                    ) : (
                      <a class="list__title" href={escapeHtml(href)}>
                        {escapeHtml(label)}
                      </a>
                    )}
                    {name === null ? undefined : (
                      <span
                        class={release === undefined ? "table__sub" : "table__sub release-name--line"}
                        title={release === undefined ? undefined : escapeHtml(release)}
                      >
                        {escapeHtml(sub)}
                      </span>
                    )}
                  </div>
                  <span class="list__meta">{escapeHtml(formatDateTime(event.createdAt, timezone))}</span>
                </li>,
              );
            })}
          </ul>,
        );

  const health = asString(
    <div class="health">
      {tmdbKey === null ? undefined : (
        <div class="health__item">
          <span class={`health__dot health__dot--${TMDB_CHECK[tmdbKey].dot}`} aria-hidden="true"></span>
          <span class="health__label">TMDB metadata</span>
          <span class="health__value">
            <a class="health__value--link" href="/settings?section=metadata">
              {TMDB_CHECK[tmdbKey].words}
            </a>
          </span>
        </div>
      )}
      <div class="health__item">
        <span
          class={`health__dot health__dot--${rootFolderCount > 0 && absent.length === 0 ? "ok" : "warn"}`}
          aria-hidden="true"
        ></span>
        <span class="health__label">Root folders</span>
        <span class="health__value">
          <a class="health__value--link" href="/settings?section=root-folders">
            {rootFolderCount > 0 ? String(rootFolderCount) : "none set"}
          </a>
        </span>
      </div>
      <div class="health__item">
        <span
          class={`health__dot health__dot--${enabledClientCount > 0 && silent.length === 0 ? "unknown" : "warn"}`}
          aria-hidden="true"
        ></span>
        <span class="health__label">Download clients</span>
        <span class="health__value">
          <a class="health__value--link" href="/settings?section=download-clients">
            {escapeHtml(clientCountWords(enabledClientCount, silent))}
          </a>
        </span>
      </div>
      <div class="health__item">
        <span class={`health__dot health__dot--${indexerHealth.dot}`} aria-hidden="true"></span>
        <span class="health__label">Indexers</span>
        <span class="health__value">
          <a class="health__value--link" href="/settings?section=indexers">
            {indexerHealth.words}
          </a>
        </span>
      </div>
    </div>,
  );

  return asString(
    <>
      {attentionBand(problems)}
      {onboarding}
      <div class="ops-grid ops-grid--four">
        <section class="card" aria-labelledby="queue-title">
          <div class="section-head">
            <h2 class="card__title" id="queue-title">
              Queue
            </h2>
            <a class="section-head__meta" href="/queue">
              View all
            </a>
          </div>
          {queueItems}
        </section>
        <section class="card" aria-labelledby="history-title">
          <div class="section-head">
            <h2 class="card__title" id="history-title">
              Recent activity
            </h2>
            <a class="section-head__meta" href="/history">
              History
            </a>
          </div>
          {historyItems}
        </section>
        <section class="card" aria-labelledby="upcoming-title">
          <div class="section-head">
            <h2 class="card__title" id="upcoming-title">
              Next seven days
            </h2>
            <a class="section-head__meta" href="/calendar">
              Calendar
            </a>
          </div>
          {upcomingItems}
        </section>
        <section class="card" aria-labelledby="health-title">
          <div class="section-head">
            <h2 class="card__title" id="health-title">
              System
            </h2>
            <a class="section-head__meta" href="/system">
              Health
            </a>
          </div>
          {health}
        </section>
      </div>
      {stats}
      {frames}
    </>,
  );
}
