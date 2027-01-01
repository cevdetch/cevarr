import type { Database } from "bun:sqlite";
import { isLibraryModule, libraryFor } from "../../core/libraries";
import { listRecycled, recycleDays } from "../../core/library/recycle";
import type { RecycledBatch, RecycleReason } from "../../core/library/recycle";
import type { SettingsService } from "../../core/settings";
import { asString, countOf, emptyState, escapeHtml, formatBytes, formatDateTime } from "../html";

const DAY_MS = 24 * 60 * 60 * 1000;
const NAMED_TITLES = 3;

type DisplayEntry =
  | { readonly kind: "single"; readonly batch: RecycledBatch }
  | { readonly kind: "group"; readonly group: string; readonly batches: readonly RecycledBatch[] };

function groupBatches(batches: readonly RecycledBatch[]): readonly DisplayEntry[] {
  const byGroup = new Map<string, RecycledBatch[]>();
  for (const batch of batches) {
    if (batch.batchGroup !== null) {
      const existing = byGroup.get(batch.batchGroup) ?? [];
      existing.push(batch);
      byGroup.set(batch.batchGroup, existing);
    }
  }
  const seen = new Set<string>();
  const entries: DisplayEntry[] = [];
  for (const batch of batches) {
    if (batch.batchGroup === null) {
      entries.push({ kind: "single", batch });
      continue;
    }
    if (seen.has(batch.batchGroup)) {
      continue;
    }
    seen.add(batch.batchGroup);
    const grouped = byGroup.get(batch.batchGroup) ?? [batch];
    entries.push(
      grouped.length >= 2 ? { kind: "group", group: batch.batchGroup, batches: grouped } : { kind: "single", batch },
    );
  }
  return entries;
}

function groupTitleSummary(batches: readonly RecycledBatch[]): string {
  const [first] = batches;
  const countLabel =
    first !== undefined && isLibraryModule(first.module)
      ? countOf(batches.length, libraryFor(first.module).noun, libraryFor(first.module).pluralNoun)
      : countOf(batches.length, "title");
  const named = batches.slice(0, NAMED_TITLES).map(({ title }) => title);
  const rest = batches.length - named.length;
  const list = rest > 0 ? `${named.join(", ")} and ${String(rest)} more` : named.join(", ");
  return `${countLabel}: ${list}`;
}

function groupRow(entry: Extract<DisplayEntry, { readonly kind: "group" }>, days: number, timezone: string): string {
  const { group, batches } = entry;
  const [first] = batches;
  if (first === undefined) {
    return "";
  }
  const kind = isLibraryModule(first.module) ? libraryFor(first.module).pluralNoun : "titles";
  const summary = groupTitleSummary(batches);
  const files = batches.reduce((sum, batch) => sum + batch.files, 0);
  const size = batches.reduce((sum, batch) => sum + batch.size, 0);
  const createdTimes = batches.map(({ createdAt }) => Date.parse(createdAt)).filter((ms) => Number.isFinite(ms));
  const newest = first.createdAt;
  const oldestMs = createdTimes.length === 0 ? Number.NaN : Math.min(...createdTimes);
  const until = Number.isFinite(oldestMs) ? new Date(oldestMs + days * DAY_MS).toISOString() : null;
  const action = `/recycled/group/${encodeURIComponent(group)}`;
  const countLabel = isLibraryModule(first.module)
    ? countOf(batches.length, libraryFor(first.module).noun, libraryFor(first.module).pluralNoun)
    : countOf(batches.length, "title");

  return asString(
    <tr>
      <td class="table__mono">{escapeHtml(kind)}</td>
      <td>
        <div class="table__long">
          {escapeHtml(summary)}
          <span class="table__subject text-muted">
            {countOf(files, "file")}, {formatBytes(size)}
          </span>
        </div>
      </td>
      <td class="table__mono">{escapeHtml(formatDateTime(newest, timezone))}</td>
      <td class="table__mono">{days === 0 ? "goes within the hour" : escapeHtml(formatDateTime(until, timezone))}</td>
      <td class="table__actions">
        <form method="post" action={`${action}/restore`}>
          <button type="submit" class="button button--small" aria-label={escapeHtml(`Put back all ${countLabel}`)}>
            Put back all
          </button>
        </form>
        <form
          method="post"
          action={`${action}/delete`}
          data-confirm={escapeHtml(`Delete the files of ${countLabel} for good?`)}
          data-confirm-detail="This cannot be undone."
        >
          <button
            type="submit"
            class="button button--small button--danger-ghost"
            aria-label={escapeHtml(`Delete now: ${countLabel}`)}
          >
            Delete now
          </button>
        </form>
      </td>
    </tr>,
  );
}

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

function batchTable(entries: readonly DisplayEntry[], days: number, timezone: string): string {
  let total = 0;
  for (const entry of entries) {
    if (entry.kind === "single") {
      total += entry.batch.size;
    } else {
      for (const { size } of entry.batches) {
        total += size;
      }
    }
  }
  const rows = entries
    .map((entry) => (entry.kind === "single" ? batchRow(entry.batch, days, timezone) : groupRow(entry, days, timezone)))
    .join("");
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
          <tbody>{rows}</tbody>
        </table>
      </div>
    </>,
  );
}

/** The files in the recycle folder, each batch with its way back. */
export function recycledCard(db: Database, settings: SettingsService, timezone: string): string {
  const batches = listRecycled(db);
  const entries = groupBatches(batches);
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
            data-confirm-detail={`The files of ${countOf(entries.length, "entry", "entries")} are deleted for good. This cannot be undone.`}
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
        : batchTable(entries, days, timezone)}
    </article>,
  );
}
