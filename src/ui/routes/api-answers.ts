import type { Database } from "bun:sqlite";
import { readCoreSettings } from "../../core/core-settings";
import { todayIn } from "../../core/day";
import { QUEUE_STATUSES } from "../../core/downloads/queue-statuses";
import { createDownloadRepository } from "../../core/downloads/repository";
import type { DownloadService } from "../../core/downloads/service";
import type { DownloadRow } from "../../core/downloads/types";
import { createLibraryRepository } from "../../core/library/repository";
import { isLastKnown } from "../client-notice";
import { downloadSubjects } from "../download-subject";
import { calendarFile } from "../ical";
import { calendarEntries } from "./calendar";
import type { CalendarEntry, StateTone } from "./calendar";
import { healthFacts, usesOf } from "./health";
import type { HealthPageDeps } from "./health";

export interface ApiDeps extends HealthPageDeps {
  readonly downloadsService: HealthPageDeps["downloadsService"] & Pick<DownloadService, "secondsLeft">;
  readonly version?: string;
}

const DAY_MS = 86_400_000;

/** What the calendar gives without dates, and the most it gives at once. */
const USUAL_DAYS = 30;
const MOST_DAYS = 366;

/** What a calendar app gets: the last weeks and the year ahead. */
const FEED_DAYS_BACK = 30;
const FEED_DAYS_AHEAD = 365;

function shiftDay(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

function queued(db: Database): readonly DownloadRow[] {
  return createDownloadRepository(db)
    .listDownloads()
    .filter(({ status }) => QUEUE_STATUSES.has(status));
}

/** No detail goes along with a problem, since it can hold paths and addresses. */
export async function statusAnswer(deps: ApiDeps): Promise<object> {
  const { problems, disks } = await healthFacts(deps);
  const rows = queued(deps.db);
  const countOf = (...statuses: readonly string[]): number =>
    rows.filter(({ status }) => statuses.includes(status)).length;
  return {
    version: deps.version ?? "",
    problems: problems.map(({ area, name, label }) => ({ area, name, state: label })),
    disks: disks.map((disk) => ({
      usedFor: usesOf(disk),
      freeBytes: disk.free,
      totalBytes: disk.total,
      low: disk.low,
    })),
    queue: {
      total: rows.length,
      downloading: countOf("grabbed", "downloading"),
      paused: countOf("paused"),
      failed: countOf("failed"),
      waitingForImport: countOf("completed"),
    },
  };
}

export function queueAnswer({ db, downloadsService }: ApiDeps): object {
  const clients = createDownloadRepository(db).listDownloadClients();
  const rows = queued(db);
  const library = createLibraryRepository(db);
  const subjects = downloadSubjects(library, rows);
  const silent = downloadsService.silentClients();
  return {
    downloads: rows.map((row) => {
      const { id, itemId, releaseTitle, status, progress, grabbedAt } = row;
      const lastKnown = isLastKnown(row, { clients, silent });
      return {
        id,
        title: subjects.get(id)?.name ?? releaseTitle,
        release: releaseTitle,
        library: itemId === null ? null : (library.findItemById(itemId)?.module ?? null),
        status: status === "completed" ? "waitingForImport" : status,
        percent: Math.round(progress <= 1 ? progress * 100 : progress),
        secondsLeft: status === "downloading" && !lastKnown ? downloadsService.secondsLeft(row) : null,
        addedAt: grabbedAt,
        lastKnown,
      };
    }),
  };
}

function entriesBetween(
  { db, settings }: ApiDeps,
  range: { readonly from: string; readonly to: string; readonly monitored: boolean },
): readonly CalendarEntry[] {
  const { timezone } = readCoreSettings(settings);
  const entries = calendarEntries({ deps: { db, settings }, timezone, ...range });
  // An episode can be monitored in a series that is not.
  return range.monitored ? entries.filter(({ state }) => state?.tone !== "not-monitored") : entries;
}

const STATES: Readonly<Record<StateTone, string>> = {
  have: "onDisk",
  downloading: "downloading",
  missing: "missing",
  upcoming: "upcoming",
  "not-monitored": "notMonitored",
};

function isDay(value: string): boolean {
  const time = /^\d{4}-\d{2}-\d{2}$/u.test(value) ? Date.parse(`${value}T00:00:00Z`) : Number.NaN;
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
}

/** The releases between two days, or what is wrong with the days asked for. */
export function calendarAnswer(deps: ApiDeps, query: URLSearchParams): object | string {
  const from = query.get("from") ?? todayIn(readCoreSettings(deps.settings).timezone);
  if (!isDay(from)) {
    return "from must be a day such as 2027-01-31.";
  }
  const to = query.get("to") ?? shiftDay(from, USUAL_DAYS);
  if (!isDay(to)) {
    return "to must be a day such as 2027-01-31.";
  }
  if (to < from || to > shiftDay(from, MOST_DAYS)) {
    return `to must be from 0 to ${String(MOST_DAYS)} days after from.`;
  }
  const entries = entriesBetween(deps, { from, to, monitored: query.get("all") !== "true" });
  return {
    from,
    to,
    releases: entries.map(({ day, kind, title, detail, name, state, href }) => ({
      day,
      kind,
      title,
      detail,
      name,
      state: state === undefined ? null : STATES[state.tone],
      path: href,
    })),
  };
}

function summary({ title, detail, name }: CalendarEntry): string {
  return [[title, detail].filter((part) => part !== "").join(" "), name].filter((part) => part !== "").join(" – ");
}

/** The calendar as a file; the entries lead back to Cevarr at this address. */
export function calendarFeed(deps: ApiDeps, origin: string): string {
  const today = todayIn(readCoreSettings(deps.settings).timezone);
  const entries = entriesBetween(deps, {
    from: shiftDay(today, -FEED_DAYS_BACK),
    to: shiftDay(today, FEED_DAYS_AHEAD),
    monitored: true,
  });
  return calendarFile(
    "Cevarr",
    entries.map((entry) => ({
      uid: `${entry.kind}-${String(entry.episode?.id ?? entry.itemId)}@cevarr`,
      day: entry.day,
      summary: entry.kind === "album" ? `${entry.title} – ${entry.detail}` : summary(entry),
      url: `${origin}${entry.href}`,
    })),
  );
}
