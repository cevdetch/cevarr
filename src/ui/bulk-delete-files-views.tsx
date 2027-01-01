import { BACKLOG_GRAB_LIMIT, BACKLOG_ITEM_LIMIT } from "../core/job-handlers";
import type { LibraryModule } from "../core/libraries";
import type {
  BulkDeleteFilesOutcome,
  BulkDeleteFilesPlan,
  BulkDeleteFilesSearchSummary,
  BulkPlannedItem,
} from "../core/library/bulk-delete-files";
import type { SettingsService } from "../core/settings";
import { itemCount } from "./bulk-views";
import { putBackAction, putBackGroupAction } from "./flash";
import type { Flash } from "./flash";
import { asString, countOf, escapeHtml, formatBytes, summarizeNames } from "./html";
import { librarySectionHead } from "./library-views";
import { recycleLine, torrentsCard } from "./part-removal-views";
import { waitingDays } from "./recycle-words";

/** Titles shown directly before the rest fold into a disclosure. */
const SHOWN = 25;

const FILES_CHANGED_NOTICE =
  "What would be deleted changed since this page was loaded. Check the list below and confirm again.";
const BULK_BUSY_NOTICE = "Another bulk file deletion is already running. Wait for it to finish and try again.";

/** Returns the retry notice (HTTP 409) when a bulk delete run cannot proceed, or null otherwise. */
export function bulkDeleteRetryNotice(outcome: BulkDeleteFilesOutcome): string | null {
  if (outcome.busy) {
    return BULK_BUSY_NOTICE;
  }
  const allChanged =
    outcome.deleted.length === 0 &&
    outcome.replaced.length === 0 &&
    outcome.failed.length > 0 &&
    outcome.failed.every(({ kind }) => kind === "changed");
  return outcome.modeConflict || allChanged ? FILES_CHANGED_NOTICE : null;
}

export interface BulkDeleteFilesPageOptions {
  readonly plan: BulkDeleteFilesPlan;
  readonly backHref: string;
  readonly listFields: readonly (readonly [string, string])[];
  readonly notice: string | null;
  /** Form confirm action path. */
  readonly actionPath: string;
  /** Hidden target fields replacing the default single-library `items` CSV field. */
  readonly targetFields?: readonly (readonly [string, string])[];
}

export function selectionCountLabel(module: LibraryModule | null, count: number): string {
  return module === null ? countOf(count, "selection", "selections") : itemCount(module, count);
}

function searchSummaryParts(search: BulkDeleteFilesSearchSummary): string[] {
  const parts: string[] = [];
  const { grabbedTitles, searched, waitingForRegular, problemMessage } = search;
  if (grabbedTitles.length === 1 && grabbedTitles[0] !== undefined) {
    parts.push(`Grabbed ${grabbedTitles[0]}.`);
  } else if (grabbedTitles.length > 1) {
    parts.push(`Grabbed ${countOf(grabbedTitles.length, "release")}: ${summarizeNames(grabbedTitles)}.`);
  } else if (searched > 0 && problemMessage === null) {
    parts.push("Nothing was grabbed yet.");
  }
  if (waitingForRegular > 0) {
    parts.push(
      waitingForRegular === 1
        ? "1 waits for the regular searches."
        : `${String(waitingForRegular)} wait for the regular searches.`,
    );
  }
  if (problemMessage !== null) {
    parts.push(problemMessage);
  }
  return parts;
}

function deletedFlashParts(
  settings: SettingsService,
  module: LibraryModule | null,
  outcome: BulkDeleteFilesOutcome,
): string[] {
  const { deleted, replaced, leftoverTorrents, recycledGroup, singleRecycledId } = outcome;
  const parts: string[] = [];
  const [firstDeleted] = deleted;
  if (firstDeleted !== undefined) {
    const totalFiles = deleted.reduce((sum, entry) => sum + entry.files, 0);
    const subject = deleted.length === 1 ? `"${firstDeleted.title}"` : selectionCountLabel(module, deleted.length);
    parts.push(`Deleted ${countOf(totalFiles, "file")} of ${subject}.`);
    if (recycledGroup !== null || singleRecycledId !== null) {
      parts.push(`Deleted files wait in the recycle folder for ${waitingDays(settings)}.`);
    }
  }
  const [firstReplaced] = replaced;
  if (firstReplaced !== undefined) {
    const subject = replaced.length === 1 ? `"${firstReplaced.title}"` : selectionCountLabel(module, replaced.length);
    const opening =
      replaced.length === 1
        ? `Blocked the current release and started looking for another release for ${subject}.`
        : `Blocked the current releases and started looking for other releases for ${subject}.`;
    parts.push(`${opening} Current files stay until replacements are imported.`);
  }
  if (leftoverTorrents.length > 0) {
    parts.push(`Left in client: ${summarizeNames(leftoverTorrents)}.`);
  }
  return parts;
}

function bulkDeleteFilesAction(outcome: BulkDeleteFilesOutcome): Pick<Flash, "action"> {
  if (outcome.recycledGroup !== null) {
    return putBackGroupAction(outcome.recycledGroup);
  }
  if (outcome.singleRecycledId !== null) {
    return putBackAction(outcome.singleRecycledId);
  }
  return outcome.search?.action === undefined ? {} : { action: outcome.search.action };
}

/** Shared flash summary for bulk file deletion outcomes (single library or mixed `/watched` selections). */
export function bulkDeleteFilesFlash(
  settings: SettingsService,
  module: LibraryModule | null,
  outcome: BulkDeleteFilesOutcome,
): Flash {
  const { deleted, replaced, failed, leftoverTorrents, search } = outcome;
  const parts = [
    ...deletedFlashParts(settings, module, outcome),
    ...(search === null ? [] : searchSummaryParts(search)),
  ];
  const [firstFailed] = failed;
  if (firstFailed !== undefined) {
    parts.push(
      failed.length === 1
        ? `"${firstFailed.title}" was left as it was: ${firstFailed.reason}`
        : `${selectionCountLabel(module, failed.length)} were left as they were, the first being "${firstFailed.title}": ${firstFailed.reason}`,
    );
  }
  const hasError = failed.length > 0 || (search?.problemMessage ?? null) !== null;
  let type: Flash["type"] = "info";
  if (hasError) {
    type = "error";
  } else if (leftoverTorrents.length === 0 && (deleted.length > 0 || replaced.length > 0)) {
    type = "success";
  }
  return {
    type,
    message: parts.length === 0 ? "Nothing was changed." : parts.join(" "),
    ...bulkDeleteFilesAction(outcome),
  };
}

function titleRow(entry: BulkPlannedItem): string {
  const year = entry.year === null ? "" : ` (${String(entry.year)})`;
  const heading =
    entry.seasonLabel === undefined ? `${entry.itemTitle}${year}` : `${entry.itemTitle}${year} — ${entry.seasonLabel}`;
  const missingNote = entry.missingCount === 0 ? "" : ` (${String(entry.missingCount)} not on disk)`;
  let filesText = "No files";
  if (entry.unreadable) {
    filesText = "Could not read files";
  } else if (entry.fileCount > 0) {
    filesText = `${countOf(entry.fileCount, "file")}${missingNote}`;
  }
  return asString(
    <tr>
      <td class="table__primary">{escapeHtml(heading)}</td>
      <td class="table__mono">{escapeHtml(filesText)}</td>
      <td class="table__mono">{entry.fileCount === 0 ? "—" : formatBytes(entry.totalBytes)}</td>
    </tr>,
  );
}

function titlesTable(items: readonly BulkPlannedItem[]): string {
  return asString(
    <div class="table-wrap mt-4">
      <table class="table">
        <thead>
          <tr>
            <th class="table__primary">Title</th>
            <th>Files</th>
            <th>Size</th>
          </tr>
        </thead>
        <tbody>{items.map((entry) => titleRow(entry)).join("")}</tbody>
      </table>
    </div>,
  );
}

function titlesSection(items: readonly BulkPlannedItem[]): string {
  const rest = items.slice(SHOWN);
  return asString(
    <>
      {titlesTable(items.slice(0, SHOWN))}
      {rest.length === 0 ? undefined : (
        <details class="more mt-3">
          <summary class="button button--small button--ghost">{countOf(rest.length, "more title")}</summary>
          {titlesTable(rest)}
        </details>
      )}
    </>,
  );
}

function replaceSummary(plan: BulkDeleteFilesPlan): string {
  const limit = `up to ${String(BACKLOG_ITEM_LIMIT)} titles and ${String(BACKLOG_GRAB_LIMIT)} grabs a day; the rest wait for the regular searches`;
  if (plan.after === "replace" && plan.deleteNow) {
    return `Get another release: blocks the current releases, deletes the files now, and looks for different ones (${limit}).`;
  }
  return `Get another release: blocks the current releases and looks for different ones (${limit}). Current files stay until replacements are imported.`;
}

function thenFieldset(plan: BulkDeleteFilesPlan): string {
  const stopText =
    "Do not get them again: switches off monitoring for the deleted titles and files, and cancels any running download that only covers them.";
  return asString(
    <fieldset class="form__field mt-4">
      <legend class="form__label">Then</legend>
      <label class="checkbox" for="bulk-remove-after-stop">
        <input
          id="bulk-remove-after-stop"
          type="radio"
          name="after"
          value="stop"
          checked={plan.after === "stop" ? true : undefined}
        />
        <span>{escapeHtml(stopText)}</span>
      </label>
      <label class="checkbox mt-3" for="bulk-remove-after-replace">
        <input
          id="bulk-remove-after-replace"
          type="radio"
          name="after"
          value="replace"
          checked={plan.after === "replace" ? true : undefined}
        />
        <span>{escapeHtml(replaceSummary(plan))}</span>
      </label>
      <label class="checkbox mt-2" for="bulk-remove-delete-now">
        <input
          id="bulk-remove-delete-now"
          type="checkbox"
          name="deleteNow"
          value="true"
          checked={plan.after === "replace" && plan.deleteNow ? true : undefined}
        />
        <span>
          Delete the current files now (when getting another release, otherwise they stay until replacements are
          imported).
        </span>
      </label>
    </fieldset>,
  );
}

/** Confirmation page for deleting files of selected titles or seasons while keeping the titles in the library. */
export function bulkDeleteFilesPage(options: BulkDeleteFilesPageOptions): string {
  const { plan, backHref, listFields, notice, actionPath } = options;
  const targets: readonly (readonly [string, string])[] = options.targetFields ?? [
    ["items", plan.items.map(({ itemId }) => String(itemId)).join(",")],
  ];
  const fileCount = countOf(plan.totalFiles, "file");
  const metaParts = [
    selectionCountLabel(plan.module, plan.items.length),
    fileCount,
    ...(plan.totalFiles > 0 ? [formatBytes(plan.totalBytes)] : []),
  ];
  const submitLabel = plan.after === "replace" ? "Get another release" : `Delete ${fileCount}`;

  return asString(
    <form method="post" action={escapeHtml(actionPath)} class="form form--wide">
      <article class="card">
        {librarySectionHead("Delete files", metaParts.join(" · "), { repeatsPageTitle: true })}
        {notice === null ? undefined : (
          <p class="form__error" role="alert">
            {escapeHtml(notice)}
          </p>
        )}
        <p class="form__hint">
          {escapeHtml(
            `Keeps these titles in the library and removes only their files. ${recycleLine(plan.recycleDays)}`,
          )}
        </p>
        {targets.map(([name, value]) => asString(<input type="hidden" name={name} value={escapeHtml(value)} />))}
        <input type="hidden" name="snapshot" value={plan.snapshot} />
        {listFields.map(([name, value]) => asString(<input type="hidden" name={name} value={escapeHtml(value)} />))}
        {titlesSection(plan.items)}
        {plan.totalFiles === 0 ? (
          <p class="mt-4">There are no files to delete for the selected titles.</p>
        ) : (
          thenFieldset(plan)
        )}
        <div class="form__actions mt-4">
          {plan.totalFiles === 0 ? undefined : (
            <>
              <button type="submit" name="intent" value="confirm" class="button button--danger">
                {submitLabel}
              </button>
              <button type="submit" name="intent" value="preview" class="button button--ghost">
                Update preview
              </button>
            </>
          )}
          <a class="button" href={escapeHtml(backHref)}>
            Cancel
          </a>
        </div>
      </article>
      {plan.totalFiles > 0 ? torrentsCard(plan) : undefined}
    </form>,
  );
}
