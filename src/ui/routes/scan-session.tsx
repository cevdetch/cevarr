import { isLibraryModule, libraryFor } from "../../core/libraries";
import type { ScanRun, ScanTrouble } from "../../core/library/scan/runs";
import type { ScanSource } from "../../core/library/scan/scanner";
import type { ScanCounts, ScanResult, ScanSession } from "../../core/library/scan/store";
import { asString, badge, countOf, escapeHtml, formatBytes, formatDateTime } from "../html";

/** Results shown at once; confirming or skipping these brings the next ones. */
export const SCAN_ROWS = 200;
/** Reasons shown for titles that were not added. */
const REASONS = 10;

export interface ScanSessionPageOptions {
  readonly session: ScanSession;
  readonly run: ScanRun | null;
  readonly trouble: ScanTrouble;
  readonly counts: ScanCounts;
  /** The first ones, what waits for a decision before the rest. */
  readonly results: readonly ScanResult[];
  readonly timezone: string;
  /** Null when the module of the library is off. */
  readonly source: ScanSource | null;
}

function runWords({ phase, done, total }: ScanRun): string {
  if (total === null) {
    return "Reading the folder…";
  }
  const words = phase === "matching" ? "Looking up titles" : "Adding titles";
  return `${words}: ${String(done)} of ${String(total)}`;
}

function progress(run: ScanRun): string {
  const percent = run.total === null || run.total === 0 ? 0 : Math.round((run.done / run.total) * 100);
  return asString(
    <div class="mt-4" data-scan-running>
      <p>{runWords(run)}</p>
      <div class="downloads__progress">
        <div
          class="progress"
          role="progressbar"
          aria-valuemin="0"
          aria-valuemax="100"
          aria-valuenow={String(percent)}
          aria-label="Progress of the scan"
        >
          <span class="progress__bar" style={`width:${String(percent)}%`}></span>
        </div>
        <span class="table__mono">{String(percent)}%</span>
      </div>
      <p class="form__hint">This goes on when you leave the page.</p>
    </div>,
  );
}

function stoppedWords({ folder, lookup }: ScanTrouble, source: ScanSource | null): string {
  if (folder === true) {
    return "The folder could not be read. Check that it is there and that Cevarr may read it.";
  }
  return lookup === undefined
    ? "This scan stopped before every title was looked up."
    : `Some titles were not looked up. ${source?.failure(lookup.error) ?? ""}`;
}

function stopped({ session, trouble, source }: ScanSessionPageOptions): string {
  return asString(
    <div class="mt-4">
      <p>{escapeHtml(stoppedWords(trouble, source))}</p>
      <form method="post" action={`/scan/${String(session.id)}/execute`} class="mt-4">
        <button type="submit" class="button button--primary">
          Continue the scan
        </button>
      </form>
    </div>,
  );
}

function refusals(reasons: readonly string[]): string {
  return asString(
    <div class="mt-4">
      <p>{countOf(reasons.length, "title was", "titles were")} not added:</p>
      <ul>{reasons.slice(0, REASONS).map((reason) => asString(<li>{escapeHtml(reason)}</li>))}</ul>
    </div>,
  );
}

function confidence({ matchedProviderId, sure }: ScanResult): string {
  if (matchedProviderId === "") {
    return badge("missing", "No match");
  }
  return sure ? badge("available", "Sure") : badge("pending", "Check");
}

function actions(result: ScanResult): string {
  const path = `/scan/${String(result.sessionId)}/results/${String(result.id)}`;
  const name = escapeHtml(result.matchedTitle === "" ? result.relativePath : result.matchedTitle);
  return asString(
    <div class="flex gap-2">
      {result.matchedProviderId === "" ? undefined : (
        <form method="post" action={`${path}/confirm`}>
          <button type="submit" class="button button--small button--primary" aria-label={`Confirm ${name}`}>
            Confirm
          </button>
        </form>
      )}
      <form method="post" action={`${path}/skip`}>
        <button type="submit" class="button button--small" aria-label={`Skip ${name}`}>
          Skip
        </button>
      </form>
    </div>,
  );
}

function matchCell(
  { matchedProviderId, matchedTitle, matchedYear, matchedBy }: ScanResult,
  source: ScanSource | null,
): string {
  if (matchedProviderId === "") {
    return asString(<span class="text-muted">—</span>);
  }
  const href = source?.link(matchedProviderId);
  const year = matchedYear === null ? "Year unknown" : String(matchedYear);
  return asString(
    <>
      {href === undefined ? (
        escapeHtml(matchedTitle)
      ) : (
        <a href={href} target="_blank" rel="noreferrer noopener">
          {escapeHtml(matchedTitle)}
        </a>
      )}
      <span class="table__sub">{matchedBy === "" ? year : `${escapeHtml(matchedBy)} · ${year}`}</span>
    </>,
  );
}

function row(result: ScanResult, source: ScanSource | null): string {
  return asString(
    <tr>
      <td class="table__mono">
        <div class="table__long">{escapeHtml(result.relativePath)}</div>
        <span class="table__sub">
          {countOf(result.fileCount, "file")} · {formatBytes(result.size)}
        </span>
      </td>
      <td>{matchCell(result, source)}</td>
      <td>{result.status === "pending" ? confidence(result) : badge(result.status)}</td>
      <td class="table__actions">{result.status === "pending" ? actions(result) : undefined}</td>
    </tr>,
  );
}

function emptyWords({ status, knownTitles }: ScanSession, files: string): string {
  if (status === "in_progress") {
    return "Nothing was looked up yet.";
  }
  return knownTitles > 0 ? "There is nothing new in this folder." : `There are no ${files} in this folder.`;
}

function table({ session, counts, results, source }: ScanSessionPageOptions): string {
  const total = counts.pending + counts.confirmed + counts.skipped;
  return asString(
    <>
      <div class="table-wrap">
        <table class="table mt-4">
          <thead>
            <tr>
              <th>File</th>
              <th>Match</th>
              <th>Status</th>
              <th>
                <span class="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {results.length === 0 ? (
              <tr>
                <td colspan="4" class="text-muted">
                  {emptyWords(session, source?.files ?? "files")}
                </td>
              </tr>
            ) : (
              results.map((result) => row(result, source)).join("")
            )}
          </tbody>
        </table>
      </div>
      {total > results.length ? (
        <p class="form__hint mt-4">
          Showing {String(results.length)} of {countOf(total, "title")}. Confirm or skip these to see the next.
        </p>
      ) : undefined}
    </>,
  );
}

function toolbar({ id, status }: ScanSession, { pending, sure, confirmed, skipped }: ScanCounts): string {
  return asString(
    <div class="toolbar mt-4">
      <div class="toolbar__actions">
        {sure > 0 ? (
          <form method="post" action={`/scan/${String(id)}/confirm-sure`}>
            <button type="submit" class="button button--primary">
              Confirm {countOf(sure, "sure match", "sure matches")}
            </button>
          </form>
        ) : undefined}
        {status === "in_progress" ? undefined : (
          <a class="button" href="/scan">
            New scan
          </a>
        )}
      </div>
      <p class="section-head__meta">
        {String(pending)} pending · {String(confirmed)} confirmed · {String(skipped)} skipped
      </p>
    </div>,
  );
}

/** Where a scan stands: at work, cut off, or done and waiting for decisions. */
export function scanSessionPage(options: ScanSessionPageOptions): string {
  const { session, run, trouble, counts, timezone } = options;
  const library = isLibraryModule(session.module) ? libraryFor(session.module).longLabel : session.module;
  const { refused = [] } = trouble;
  return asString(
    <article class="card" data-scan>
      <div class="section-head">
        <h2 class="card__title">Scan session</h2>
      </div>
      <div class="facts">
        <span class="facts__label">Module</span>
        <span class="facts__value">{escapeHtml(library)}</span>
        <span class="facts__label">Root</span>
        <span class="facts__value mono">{escapeHtml(session.rootFolder)}</span>
        <span class="facts__label">Started</span>
        <span class="facts__value">{escapeHtml(formatDateTime(session.createdAt, timezone))}</span>
        <span class="facts__label">Already in Cevarr</span>
        <span class="facts__value">{countOf(session.knownTitles, "title")}</span>
      </div>
      {run === null ? (
        <>
          {session.status === "in_progress" ? stopped(options) : undefined}
          {refused.length > 0 ? refusals(refused) : undefined}
          {toolbar(session, counts)}
          {table(options)}
        </>
      ) : (
        progress(run)
      )}
    </article>,
  );
}
