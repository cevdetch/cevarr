import {
  type DownloadClientRow,
  IMPORT_WAITS,
  RETRY_REFUSED_REASON,
} from "../../core/downloads/types";

const GENERIC_ERROR = "Download error. Check the torrent in your download client.";

const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/magnet:\?[^\s"'<>]*/giu, "[magnet link removed]"],
  [/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/giu, "[address removed]"],
  [/\b(?<scheme>Bearer|Basic)\s+[\w.~+/=-]+/giu, "$<scheme> [removed]"],
  [
    /(?<name>[\w-]*(?:api[_-]?key|passkey|rsskey|torrent_pass|token|password|passwd|secret|cookie|authorization)|\b(?:sid|pwd|auth))(?<separator>["']?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s&;,"'}]+)/giu,
    "$<name>$<separator>[removed]",
  ],
  // Keys and passkeys carried without a name, such as in a path.
  [/[a-z0-9]{32,}/giu, "[removed]"],
];

/** Text that is safe to show: addresses, keys and passwords are taken out. */
export function redactSecrets(text: string): string {
  let safe = text;
  for (const [pattern, mark] of SECRET_PATTERNS) {
    safe = safe.replace(pattern, mark);
  }
  return safe;
}

/** The stored error as it is, apart from secrets. */
export function errorDetail(error: string | null): string | null {
  return error === null || error === "" ? null : redactSecrets(error);
}

function stalledText(minutes: number): string {
  const span = minutes % 60 === 0 ? [minutes / 60, "hour"] : [minutes, "minute"];
  return `Stalled: no progress for ${String(span[0])} ${String(span[1])}${span[0] === 1 ? "" : "s"}`;
}

function readableError(error: string): string {
  const safe = redactSecrets(error).trim();
  if (!/[a-z]{3}/iu.test(safe.replaceAll(/\[[^\]]*removed\]/gu, ""))) {
    return GENERIC_ERROR;
  }
  const sentence = safe.charAt(0).toUpperCase() + safe.slice(1);
  return sentence.length > 200 ? `${sentence.slice(0, 200)}…` : sentence;
}

/**
 * Put a stored download error or reason into plain language. The stored value is
 * left untouched: logs and history keep the full text. Unknown errors are shown
 * with secrets removed, so call sites still apply escapeHtml.
 */
export function queueErrorCategory(error: string | null): string {
  if (error === null || error === "") {
    return "—";
  }
  if (error === "Torrent no longer present in download client") {
    return "Removed in your download client";
  }
  if (error.startsWith(IMPORT_WAITS)) {
    return "Import waits for you. Open the album to finish it";
  }
  if (error === "qBittorrent state: missingFiles") {
    return "The download client cannot find the files on disk";
  }
  if (error.startsWith("qBittorrent state:")) {
    return "Download client reports an error";
  }
  const stalled = /^Stalled download timeout \((?<minutes>\d+)min\)/u.exec(error);
  if (stalled !== null) {
    return stalledText(Number(stalled.groups?.["minutes"]));
  }
  if (error === "The replacement release could not be grabbed; retrying the same release.") {
    return "Could not grab the replacement release";
  }
  if (error === "Search failed; retrying the same release.") {
    return "Search failed; retrying later";
  }
  if (error === "No better release found; retrying the same release.") {
    return "No better release; retrying the same release";
  }
  if (error === RETRY_REFUSED_REASON) {
    return "Not retried; another download for it is in progress";
  }
  return readableError(error);
}

/** How long ago a moment was, in the largest whole unit. */
export function sinceLabel(value: string, now: number = Date.now()): string {
  const time = Date.parse(value);
  if (Number.isNaN(time)) {
    return value;
  }
  const minutes = Math.floor((now - time) / 60_000);
  if (minutes < 1) {
    return "just now";
  }
  let count = minutes;
  let unit = "minute";
  if (minutes >= 1440) {
    count = Math.floor(minutes / 1440);
    unit = "day";
  } else if (minutes >= 60) {
    count = Math.floor(minutes / 60);
    unit = "hour";
  }
  return `${String(count)} ${unit}${count === 1 ? "" : "s"} ago`;
}

/** Download clients exist but none is enabled, so nothing new can be grabbed. */
export function noClientEnabled(clients: readonly Pick<DownloadClientRow, "enabled">[]): boolean {
  return clients.length > 0 && clients.every((client) => !client.enabled);
}
