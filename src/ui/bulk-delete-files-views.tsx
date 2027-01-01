import { BACKLOG_GRAB_LIMIT, BACKLOG_ITEM_LIMIT } from "../core/job-handlers";
import { libraryFor } from "../core/libraries";
import type { BulkDeleteFilesPlan, BulkPlannedItem } from "../core/library/bulk-delete-files";
import { itemCount } from "./bulk-views";
import { asString, countOf, escapeHtml, formatBytes } from "./html";
import { librarySectionHead } from "./library-views";
import { recycleLine, torrentsCard } from "./part-removal-views";

/** Titles shown directly before the rest fold into a disclosure. */
const SHOWN = 25;

export interface BulkDeleteFilesPageOptions {
  readonly plan: BulkDeleteFilesPlan;
  readonly backHref: string;
  readonly listFields: readonly (readonly [string, string])[];
  readonly notice: string | null;
}

function titleRow(entry: BulkPlannedItem): string {
  const heading = entry.year === null ? entry.itemTitle : `${entry.itemTitle} (${String(entry.year)})`;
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

/** Confirmation page for deleting files of several selected titles while keeping the titles in the library. */
export function bulkDeleteFilesPage(options: BulkDeleteFilesPageOptions): string {
  const { plan, backHref, listFields, notice } = options;
  const { basePath } = libraryFor(plan.module);
  const fileCount = countOf(plan.totalFiles, "file");
  const metaParts = [
    itemCount(plan.module, plan.items.length),
    fileCount,
    ...(plan.totalFiles > 0 ? [formatBytes(plan.totalBytes)] : []),
  ];
  const submitLabel = plan.after === "replace" ? "Get another release" : `Delete ${fileCount}`;

  return asString(
    <form method="post" action={`${basePath}/delete-files-selected/confirm`} class="form form--wide">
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
        <input type="hidden" name="items" value={plan.items.map(({ itemId }) => String(itemId)).join(",")} />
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
              <button type="submit" name="intent" value="preview" class="button">
                Update plan
              </button>
            </>
          )}
          <a href={escapeHtml(backHref)} class="button button--ghost">
            Cancel
          </a>
        </div>
      </article>
      {plan.totalFiles === 0 ? undefined : torrentsCard(plan)}
    </form>,
  );
}
