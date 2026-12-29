import { IMPORT_WAITS, RETRY_REFUSED_REASON } from "../../core/downloads/types";
import type { DownloadClientRow } from "../../core/downloads/types";

const GENERIC_ERROR = "Download error. Check it in your download client.";

// Every pattern starts at a fixed word or at the edge of a run of characters, so
// that long input stays fast.
const NAME_END = String.raw`(?<separator>(?:\\*["'])?\s*(?:[=:]|%(?:25){0,3}3[ad])\s*)`;
const PASSWORD = String.raw`(?<name>[\w-]*(?:password|passwd|passphrase)|(?:[\w-]*-)?pwd)`;
const SECRET_NAME = String.raw`(?<name>[\w-]*(?:api[_-]?key|passkey|authkey|rss[_-]?key|torrent_pass|token|password|passwd|passphrase|secret|cookie|authorization|sessid|session(?:[_-]?(?:id|key|token))?)|(?:[\w-]*-)?(?:sid|pwd|auth))`;
// An escaped quote, a quoted value, a quote left open, or a bare value.
const VALUE = String.raw`(?:\\+["'][^\r\n]*|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|["'][^\r\n]*|[^\s&;,"'}]+)`;

function named(name: string, value: string): RegExp {
  return new RegExp(String.raw`(?<![\w-])${name}${NAME_END}${value}`, "giu");
}

const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [/magnet:\?[^\s"'<>]*/giu, "[magnet link removed]"],
  [/(?<![a-z0-9+.-])[a-z0-9+.-]+:\/\/[^\s"'<>]+/giu, "[address removed]"],
  [/\b(?<scheme>Bearer|Basic)\s+[\w.~+/=-]+/giu, "$<scheme> [removed]"],
  // Headers and unquoted passwords can hold spaces, so the whole line goes.
  [named(String.raw`(?<name>[\w-]*(?:authorization|cookies?))`, String.raw`[^\r\n]+`), "$<name>$<separator>[removed]"],
  [named(PASSWORD, String.raw`(?![\s"'\\])[^\r\n]+`), "$<name>$<separator>[removed]"],
  [named(SECRET_NAME, VALUE), "$<name>$<separator>[removed]"],
  // Keys and passkeys carried without a name, such as in a path.
  [/[a-z0-9]{32,}/giu, "[removed]"],
];

/** A user name and password in front of a host, written without a scheme. */
function redactUserInfo(word: string): string {
  const colon = word.indexOf(":");
  return colon !== -1 && word.lastIndexOf("@") > colon ? "[address removed]" : word;
}

/** Text that is safe to show: addresses, keys and passwords are taken out. */
export function redactSecrets(text: string): string {
  let safe = text;
  for (const [pattern, mark] of SECRET_PATTERNS) {
    safe = safe.replace(pattern, mark);
  }
  return safe.replaceAll(/[^\s"'<>]+/gu, redactUserInfo);
}

/** The stored error as it is, apart from secrets. */
export function errorDetail(error: string | null): string | null {
  return error === null || error === "" ? null : redactSecrets(error);
}

function stalledText(minutes: number, removed: boolean): string {
  const span = minutes % 60 === 0 ? [minutes / 60, "hour"] : [minutes, "minute"];
  return `Stalled: no progress for ${String(span[0])} ${String(span[1])}${span[0] === 1 ? "" : "s"}${removed ? ". Removed from the download client" : ""}`;
}

/** Network failures, which arrive as codes rather than sentences. */
const CONNECTION_ERRORS: readonly (readonly [RegExp, string])[] = [
  [/\bECONNREFUSED\b/u, "Connection refused. Check that the service is running"],
  [/\bETIMEDOUT\b/u, "The connection timed out"],
  [/\b(?:ENOTFOUND|EAI_AGAIN)\b/u, "The address was not found"],
  [/\bECONNRESET\b/u, "The connection was lost"],
  [/^Unable to connect\b/u, "Could not connect"],
];

function connectionText(error: string): string | undefined {
  return CONNECTION_ERRORS.find(([pattern]) => pattern.test(error))?.[1];
}

/** Whether the plain words leave out something the stored error says. */
export function isConnectionError(error: string | null): boolean {
  return error !== null && connectionText(error) !== undefined;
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
  const stalled = /^Stalled download timeout \((?<minutes>\d+)min\)(?<removed>, removed)?/u.exec(error);
  if (stalled !== null) {
    return stalledText(Number(stalled.groups?.minutes), stalled.groups?.removed !== undefined);
  }
  if (error === RETRY_REFUSED_REASON) {
    return "Left as it is; another download for it is in progress";
  }
  if (error.startsWith("SABnzbd:") && error.endsWith(", removed")) {
    return `${readableError(error.slice(0, -", removed".length))}. Removed from the download client`;
  }
  return connectionText(error) ?? readableError(error);
}

/** Why a download failed, in words. */
export function failureWords(error: string | null): string {
  return error === null || error === "" ? "No reason recorded" : queueErrorCategory(error);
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
