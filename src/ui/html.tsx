import type { LibraryRepository } from "../core/library/repository";
import { isLibraryModule, libraryFor } from "../core/libraries";
import { UNDO_TTL_MINUTES } from "../core/undo";

export function escapeHtml(value: unknown): string {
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

export function escapeAttribute(value: unknown): string {
  return escapeHtml(value);
}

export function cx(...values: readonly (string | false | null | undefined)[]): string {
  return values
    .filter((value): value is string => typeof value === "string" && value !== "")
    .join(" ");
}

/**
 * Narrows a JSX element to a string. @kitajs/html elements are synchronous strings
 * unless they contain promises; Cevarr never renders async JSX, so this assert is safe
 * and keeps the return types of every JSX helper as `string`.
 */
export function asString(element: unknown): string {
  if (typeof element !== "string") {
    throw new TypeError("JSX element must be synchronous");
  }
  return element;
}

export type BadgeTone = "neutral" | "success" | "info" | "warning" | "danger";

const STATUS_TONES: Record<string, BadgeTone> = {
  available: "success",
  imported: "success",
  completed: "success",
  confirmed: "success",
  downloading: "info",
  grabbed: "info",
  running: "info",
  wanted: "warning",
  missing: "neutral",
  pending: "warning",
  paused: "warning",
  skipped: "neutral",
  blocked: "warning",
  failed: "danger",
  failure: "danger",
  error: "danger",
  deleted: "neutral",
};

/** Statuses a badge or a row words differently from their name. */
const STATUS_WORDS: Record<string, string> = {
  upcoming: "not yet released",
  missing: "No file",
};

export function statusWords(status: string): string {
  return STATUS_WORDS[status] ?? status;
}

export function statusTone(status: string): BadgeTone {
  return STATUS_TONES[status.toLowerCase()] ?? "neutral";
}

export function badge(status: string, label?: string): string {
  return asString(
    <span class={`badge badge--${statusTone(status)}`} data-badge-status={status.toLowerCase()}>
      {escapeHtml(label ?? statusWords(status))}
    </span>,
  );
}

/** How long a change can be taken back. */
export const STALE_SELECTION =
  "This list cannot be read back, so nothing was changed. Reload it and select again.";

export const UNDO_NOTE = `You can undo this for up to ${String(UNDO_TTL_MINUTES)} minutes, until Cevarr restarts.`;

export const FILE_NOT_LINKED = "File not linked";

/** The mark on a series that is not searched until a file is linked. */
export function stoppedBadge(): string {
  return badge("paused", FILE_NOT_LINKED);
}

export function moduleLabel(module: string | null): string {
  if (module === null) {
    return "—";
  }
  return isLibraryModule(module) ? libraryFor(module).longLabel : module.toUpperCase();
}

export function moduleHref(module: string | null, itemId: number | null): string | null {
  if (module === null || itemId === null) {
    return null;
  }
  const basePath = isLibraryModule(module) ? libraryFor(module).basePath : `/${module}`;
  return `${basePath}/${String(itemId)}`;
}

function two(value: number): string {
  return String(value).padStart(2, "0");
}

/** An episode's number as written everywhere: S02E04. */
export function episodeCode(seasonNumber: number, episodeNumber: number): string {
  return `S${two(seasonNumber)}E${two(episodeNumber)}`;
}

/** The series page with the season open, at the episode. */
/** The manual search page of an item, or of one season or episode, with its words. */
export function manualSearchHref(
  itemPath: string,
  query: string,
  part?: readonly ["episode" | "season", number],
): string {
  const params = new URLSearchParams(part === undefined ? [] : [[part[0], String(part[1])]]);
  params.append("query", query);
  return `${itemPath}/search?${params.toString()}`;
}

export function episodeHref(itemId: number, seasonId: number, episodeId: number): string {
  return `/tv/${String(itemId)}?season=${String(seasonId)}#episode-${String(episodeId)}`;
}

/** The page of an item; for one of its episodes, the series page at that row. */
export function itemOrEpisodeHref(
  library: Pick<LibraryRepository, "findSeasonOfEpisode">,
  item: { readonly module: string; readonly itemId: number },
  episodeId: number | null,
): string | null {
  const seasonId =
    episodeId === null || item.module !== "tv"
      ? null
      : library.findSeasonOfEpisode(item.itemId, episodeId);
  return episodeId === null || seasonId === null
    ? moduleHref(item.module, item.itemId)
    : episodeHref(item.itemId, seasonId, episodeId);
}

const DATE_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

function dateFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = DATE_FORMATTER_CACHE.get(timeZone);
  if (cached !== undefined) {
    return cached;
  }
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-GB", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone,
      hour12: false,
    });
  } catch {
    formatter = new Intl.DateTimeFormat("en-GB", {
      dateStyle: "medium",
      timeStyle: "short",
      timeZone: "UTC",
      hour12: false,
    });
  }
  DATE_FORMATTER_CACHE.set(timeZone, formatter);
  return formatter;
}

export function formatDateTime(value: string | null | undefined, timeZone = "UTC"): string {
  if (value === null || value === undefined || value === "") {
    return "—";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  return dateFormatter(timeZone).format(date);
}

/** The time of day alone, as in "11:26". */
export function formatTime(value: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone,
  }).format(value);
}

export function formatDay(value: string | null | undefined, timeZone = "UTC"): string {
  if (value === null || value === undefined || value === "") {
    return "—";
  }
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  try {
    return new Intl.DateTimeFormat("en-GB", {
      day: "numeric",
      month: "short",
      weekday: "short",
      timeZone,
    }).format(date);
  } catch {
    return value;
  }
}

const CALENDAR_DATE = /^\d{4}(?:-\d{2}(?:-\d{2})?)?$/u;

function dayFormatter(timeZone: string, day: "numeric" | undefined): Intl.DateTimeFormat {
  const options: Intl.DateTimeFormatOptions = { day, month: "short", year: "numeric" };
  try {
    return new Intl.DateTimeFormat("en-GB", { ...options, timeZone });
  } catch {
    return new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "UTC" });
  }
}

/**
 * A day, as "17 May 1964". A date without a time is a calendar day and is not moved by the
 * time zone; a year or a month on its own stays as short as it is.
 */
export function formatDate(value: string | null | undefined, timeZone = "UTC"): string {
  if (value === null || value === undefined || value === "") {
    return "—";
  }
  const calendar = CALENDAR_DATE.test(value);
  const date = new Date(value);
  if ((calendar && value.length === 4) || Number.isNaN(date.getTime())) {
    return value;
  }
  const day = calendar && value.length === 7 ? undefined : "numeric";
  return dayFormatter(calendar ? "UTC" : timeZone, day).format(date);
}

/** The day in a `<time>` element that keeps the exact value, and the time of day if it has one. */
export function timeElement(value: string | null | undefined, timeZone = "UTC"): string {
  if (value === null || value === undefined || value === "") {
    return "—";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return escapeHtml(value);
  }
  const calendar = CALENDAR_DATE.test(value);
  return asString(
    <time
      datetime={calendar ? value : date.toISOString()}
      title={calendar ? undefined : escapeHtml(formatDateTime(value, timeZone))}
    >
      {escapeHtml(formatDate(value, timeZone))}
    </time>,
  );
}

/** A number with its noun, as "1 match" or "2 matches". */
export function countOf(count: number, one: string, many = `${one}s`): string {
  return `${String(count)} ${count === 1 ? one : many}`;
}

export function formatBytes(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value) || value <= 0) {
    return "—";
  }
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : 1;
  return `${size.toFixed(digits)} ${units[unit]}`;
}

export function emptyState(options: {
  readonly title: string;
  readonly description: string;
  readonly action?: { readonly href: string; readonly label: string };
}): string {
  return asString(
    <div class="empty">
      <h3 class="empty__title">{escapeHtml(options.title)}</h3>
      <p class="empty__text">{escapeHtml(options.description)}</p>
      {options.action === undefined ? undefined : (
        <a class="button button--primary" href={escapeAttribute(options.action.href)}>
          {escapeHtml(options.action.label)}
        </a>
      )}
    </div>,
  );
}
