import type { BlockedImport } from "../core/downloads/blocked-import";
import type { LastSearch } from "../core/search-outcomes";
import { queueErrorCategory } from "../modules/downloads/display";
import { asString, countOf, escapeHtml, formatDate, formatDateTime } from "./html";
import { librarySectionHead } from "./library-views";

function failure({ failed, failedIndexers }: LastSearch): string {
  if (failedIndexers.length > 0) {
    return ` Search failed on ${failedIndexers.join(", ")}.`;
  }
  return failed ? " The search failed." : "";
}

function notTakenText({ found, rejected }: LastSearch): string {
  return `${String(found - rejected)} accepted, but the grab failed`;
}

function outcome(search: LastSearch): string {
  const { found, rejected, grabbedTitle, delayMinutes } = search;
  if (found === 0) {
    return "no releases found.";
  }
  const counted = `${countOf(found, "release")} found`;
  if (grabbedTitle !== null) {
    return `${counted}. Grabbed ${grabbedTitle}.`;
  }
  if (search.notTaken) {
    return `${counted}, ${notTakenText(search)}.`;
  }
  if (delayMinutes !== null) {
    return `${counted}. A release below the cutoff is taken after ${String(delayMinutes)} min without a better one.`;
  }
  const reason =
    search.reason === null ? "" : ` Most common reason: ${search.reason.replace(/\.$/u, "")}.`;
  if (rejected === found) {
    return `${counted}, ${found === 1 ? "not" : "none"} accepted.${reason}`;
  }
  return rejected === 0
    ? `${counted}, none grabbed.`
    : `${counted}, ${String(rejected)} rejected, none grabbed.${reason}`;
}

/** The last search of an item, as a sentence. */
export function lastSearchText(search: LastSearch | null, timeZone: string): string {
  if (search === null) {
    return "No search recorded yet.";
  }
  const kind = search.source === "backlog" ? "Last scheduled search" : "Last search";
  return `${kind} ${formatDateTime(search.searchedAt, timeZone)}: ${outcome(search)}${failure(search)}`;
}

/** The last search of an item, as rows of its facts. */
export function lastSearchFact(
  search: LastSearch | null,
  timeZone: string,
  /** Downloads are shown, so a release was grabbed even when no search is recorded. */
  grabShown = false,
): string {
  if (search === null && grabShown) {
    return "";
  }
  return asString(
    <>
      <span class="facts__label">Search</span>
      <span class="facts__value">{escapeHtml(lastSearchText(search, timeZone))}</span>
    </>,
  );
}

function shortOutcome(search: LastSearch): string {
  const { found, rejected } = search;
  if (found === 0) {
    return search.failed || search.failedIndexers.length > 0 ? "search failed" : "no releases";
  }
  if (search.grabbedTitle !== null) {
    return "release grabbed";
  }
  if (search.notTaken) {
    return `${String(found)} found, ${notTakenText(search)}`;
  }
  if (search.delayMinutes !== null) {
    return `${String(found)} found, waiting for a better one`;
  }
  return `${String(found)} found, ${rejected === found ? "none accepted" : "none grabbed"}`;
}

/** The short form of the last search of an episode. */
export function episodeSearchText(search: LastSearch, timeZone: string): string {
  return `Searched ${formatDate(search.searchedAt, timeZone)}: ${shortOutcome(search)}`;
}

/** The short form, under the state of a missing episode. */
export function episodeSearchNote(search: LastSearch, timeZone: string): string {
  const text = episodeSearchText(search, timeZone);
  return asString(<span class="table__sub">{escapeHtml(text)}</span>);
}

/** Why an import was refused, as a sentence. */
export function blockedReason(reason: string): string {
  const text = queueErrorCategory(reason).replace(/\.$/u, "");
  return text.endsWith("…") ? `Blocked: ${text}` : `Blocked: ${text}.`;
}

/** Finished downloads that could not be imported, as rows of an item's facts. */
export function blockedImportFacts(
  blocked: readonly BlockedImport[],
  /** Where to import by hand, without the download. */
  importPath: string,
): string {
  return blocked
    .map(({ downloadId, reason }) =>
      asString(
        <>
          <span class="facts__label">Import</span>
          <span class="facts__value">
            {escapeHtml(blockedReason(reason))}{" "}
            <a href={`${importPath}?download=${String(downloadId)}`}>Import by hand</a>
          </span>
        </>,
      ),
    )
    .join("");
}

/** A finished download that is not imported, with the reason when one is known. */
export interface WaitingImport {
  readonly id: number;
  readonly error: string;
}

/** What a finished download waits for. */
function waitingNote(download: WaitingImport, blocked: readonly BlockedImport[]): string {
  if (download.error !== "") {
    return download.error;
  }
  const refused = blocked.find((entry) => entry.downloadId === download.id);
  return refused === undefined ? "Cevarr imports it in a moment." : blockedReason(refused.reason);
}

/** The finished downloads of an item that are not imported; nothing when there are none. */
export function waitingImports(
  waiting: readonly WaitingImport[],
  blocked: readonly BlockedImport[],
  /** Where to import by hand, without the download. */
  importPath: string,
): string {
  if (waiting.length === 0) {
    return "";
  }
  return asString(
    <article class="card">
      {librarySectionHead("Finished download", "Not imported yet")}
      {waiting.map((download) =>
        asString(
          <p class="toolbar">
            <span>{escapeHtml(waitingNote(download, blocked))}</span>
            <a class="button" href={`${importPath}?download=${String(download.id)}`}>
              Import by hand
            </a>
          </p>,
        ),
      )}
    </article>,
  );
}
