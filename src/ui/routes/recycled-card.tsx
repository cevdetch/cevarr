import type { Database } from "bun:sqlite";
import { isLibraryModule, libraryFor } from "../../core/libraries";
import { listRecycled, recycleDays } from "../../core/library/recycle";
import type { RecycledBatch, RecycleReason } from "../../core/library/recycle";
import type { SettingsService } from "../../core/settings";
import { asString, countOf, emptyState, escapeHtml, formatBytes, formatDateTime } from "../html";

const DAY_MS = 24 * 60 * 60 * 1000;

function kindOf({ module, reason }: RecycledBatch): string {
  const kinds: Readonly<Record<RecycleReason, string>> = {
    deleted: isLibraryModule(module) ? libraryFor(module).noun : "title",
    version: "version",
    replaced: "replaced by an import",
  };
  return kinds[reason];
}

function batchRow(batch: RecycledBatch, days: number, timezone: string): string {
  const { id, title, files, size, example, createdAt } = batch;
  const until = new Date(Date.parse(createdAt) + days * DAY_MS).toISOString();
  const action = `/recycled/${String(id)}`;
  return asString(
    <tr>
      <td class="table__mono">{escapeHtml(kindOf(batch))}</td>
      <td>
        <div class="table__long">
          {escapeHtml(title)}
          <span class="table__subject text-muted">
            {countOf(files, "file")}, {formatBytes(size)}
          </span>
          <span class="table__subject mono text-muted">
            {escapeHtml(example)}
            {files === 1 ? "" : ` and ${String(files - 1)} more`}
          </span>
        </div>
      </td>
      <td class="table__mono">{escapeHtml(formatDateTime(createdAt, timezone))}</td>
      <td class="table__mono">{days === 0 ? "goes within the hour" : escapeHtml(formatDateTime(until, timezone))}</td>
      <td class="table__actions">
        <form method="post" action={`${action}/restore`}>
          <button type="submit" class="button button--small" aria-label={`Put back ${escapeHtml(title)}`}>
            Put back
          </button>
        </form>
        <form
          method="post"
          action={`${action}/delete`}
          data-confirm={`Delete the files of ${escapeHtml(title)} for good?`}
          data-confirm-detail="This cannot be undone."
        >
          <button
            type="submit"
            class="button button--small button--danger-ghost"
            aria-label={`Delete now: ${escapeHtml(title)}`}
          >
            Delete now
          </button>
        </form>
      </td>
    </tr>,
  );
}

function batchTable(batches: readonly RecycledBatch[], days: number, timezone: string): string {
  let total = 0;
  for (const { size } of batches) {
    total += size;
  }
  return asString(
    <>
      <p class="text-muted">
        Deleted and replaced files wait here until the time shown; {formatBytes(total)} in all. How long is set under{" "}
        <a href="/settings?section=root-folders">Root folders</a>.
      </p>
      <div class="table-wrap table-wrap--undo">
        <table class="table mt-4">
          <thead>
            <tr>
              <th>Kind</th>
              <th>Files</th>
              <th>Since</th>
              <th>Kept until</th>
              <th>
                <span class="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>{batches.map((batch) => batchRow(batch, days, timezone)).join("")}</tbody>
        </table>
      </div>
    </>,
  );
}

/** The files in the recycle folder, each batch with its way back. */
export function recycledCard(db: Database, settings: SettingsService, timezone: string): string {
  const batches = listRecycled(db);
  const days = recycleDays(settings);
  return asString(
    <article class="card" id="recycle-folder">
      <div class="section-head">
        <h2 class="card__title">Recycle folder</h2>
        {batches.length === 0 ? undefined : (
          <form
            method="post"
            action="/recycled/empty"
            data-confirm="Empty the recycle folder?"
            data-confirm-detail={`The files of ${countOf(batches.length, "entry", "entries")} are deleted for good. This cannot be undone.`}
          >
            <button type="submit" class="button button--small button--danger-ghost">
              Empty
            </button>
          </form>
        )}
      </div>
      {batches.length === 0
        ? emptyState({
            title: days === 0 ? "The recycle folder is off" : "The recycle folder is empty",
            description:
              days === 0
                ? "Deleted and replaced files are gone at once. Settings, Root folders turns it on."
                : `Deleted and replaced files wait here for ${countOf(days, "day")} and can be put back.`,
          })
        : batchTable(batches, days, timezone)}
    </article>,
  );
}
