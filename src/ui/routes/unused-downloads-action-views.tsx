import { encodeDeleteSnapshot } from "../../core/downloads/unused-actions";
import type { UnusedDownloadEntry, UnusedReason } from "../../core/downloads/unused-downloads";
import { itemPath, libraryFor } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import type { ItemRow } from "../../core/library/repository";
import { asString, badge, countOf, emptyState, escapeHtml, formatBytes } from "../html";

const REASON_META: Readonly<Record<UnusedReason, { readonly tone: string; readonly label: string }>> = {
  unused: { tone: "skipped", label: "Nothing in the library uses it" },
  library_copy: { tone: "wanted", label: "The library has its own copy" },
  partly_used: { tone: "paused", label: "Partly used" },
  leftover: { tone: "failed", label: "No longer in the client" },
};

function staysLine(entry: UnusedDownloadEntry): string {
  if (entry.usedTitles.length === 0) {
    return "";
  }
  const names = entry.usedTitles
    .map((title) => `${title.title} (${countOf(title.fileCount, "file", "files")})`)
    .join(", ");
  return asString(<span class="table__sub">Stays in library: {escapeHtml(names)}</span>);
}

function downloadSummary(entry: UnusedDownloadEntry): string {
  return asString(
    <div class="table__long">
      <strong>{escapeHtml(entry.name)}</strong>
      <span class="table__sub table__mono">{escapeHtml(entry.path)}</span>
    </div>,
  );
}

function confirmRow(entry: UnusedDownloadEntry): string {
  const meta = REASON_META[entry.reason];
  return asString(
    <tr>
      <td data-label="Download" class="table__title table__break">
        {downloadSummary(entry)}
      </td>
      <td data-label="Why">
        {badge(meta.tone, meta.label)}
        {staysLine(entry)}
      </td>
      <td data-label="Client">{escapeHtml(entry.clientName ?? "Leftover folder")}</td>
      <td data-label="Frees" class="table__num nowrap">
        <span>{escapeHtml(formatBytes(entry.reclaimableSize))}</span>
        {entry.reclaimableSize === entry.size ? undefined : (
          <span class="table__sub">of {escapeHtml(formatBytes(entry.size))}</span>
        )}
      </td>
    </tr>,
  );
}

export function confirmUnusedDeletePage(options: {
  readonly selected: readonly UnusedDownloadEntry[];
  readonly skippedCount: number;
  readonly backHref: string;
}): string {
  const { selected, skippedCount, backHref } = options;
  const hasTorrents = selected.some((entry) => entry.kind === "client");
  const totalReclaimable = selected.reduce((sum, entry) => sum + entry.reclaimableSize, 0);
  return asString(
    <>
      <article class="card card--quiet" role="alert">
        <div class="section-head">
          <h2 class="card__title">This deletion is final</h2>
        </div>
        <p class="text-muted">
          The recycle folder only takes library files, so deleted downloads cannot be put back.
          {hasTorrents
            ? " Every selected torrent is removed from its client with its data, and seeding stops."
            : ""}{" "}
          Everything is checked again when you confirm, and anything the library uses by then stays.
        </p>
        {skippedCount === 0 ? undefined : (
          <p class="text-muted mt-2">
            {countOf(skippedCount, "selected entry", "selected entries")} cannot be deleted now and{" "}
            {skippedCount === 1 ? "was" : "were"} left out.
          </p>
        )}
      </article>
      <article class="card">
        <div class="section-head">
          <h2 class="card__title">Delete {countOf(selected.length, "unused download", "unused downloads")}</h2>
          <span class="section-head__meta">Frees up to {escapeHtml(formatBytes(totalReclaimable))}</span>
        </div>
        <div class="table-wrap table-wrap--cards mt-4">
          <table class="table">
            <thead>
              <tr>
                <th>Download</th>
                <th>Why</th>
                <th>Client</th>
                <th class="table__num">Frees</th>
              </tr>
            </thead>
            <tbody>{selected.map((entry) => confirmRow(entry))}</tbody>
          </table>
        </div>
        <form method="post" action="/queue/unused/delete/confirm" class="form mt-4">
          <input type="hidden" name="back" value={escapeHtml(backHref)} />
          {selected.map((entry) =>
            asString(<input type="hidden" name="snapshots" value={escapeHtml(encodeDeleteSnapshot(entry))} />),
          )}
          <div class="form__actions">
            <button type="submit" class="button button--danger">
              Delete permanently
            </button>
            <a href={escapeHtml(backHref)} class="button button--ghost">
              Cancel
            </a>
          </div>
        </form>
      </article>
    </>,
  );
}

function importHref(module: string, itemId: number, entryKey: string): string {
  return `${itemPath(module, itemId)}/import?unused=${encodeURIComponent(entryKey)}`;
}

function libraryPickerField(activeModules: readonly LibraryModule[], selected: LibraryModule): string {
  if (activeModules.length <= 1) {
    return asString(<input type="hidden" name="library" value={selected} />);
  }
  return asString(
    <div class="form__field">
      <label class="form__label" for="unused-import-library">
        Library
      </label>
      <select id="unused-import-library" name="library" class="form__control">
        {activeModules.map((module) =>
          asString(
            <option value={module} selected={module === selected ? true : undefined}>
              {escapeHtml(libraryFor(module).longLabel)}
            </option>,
          ),
        )}
      </select>
    </div>,
  );
}

function usedTitlesCard(entry: UnusedDownloadEntry): string {
  if (entry.usedTitles.length === 0) {
    return "";
  }
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Titles already using files from this download</h2>
      </div>
      <div class="table-wrap mt-4">
        <table class="table">
          <thead>
            <tr>
              <th>Title</th>
              <th>Library</th>
              <th>
                <span class="visually-hidden">Action</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {entry.usedTitles.map((title) =>
              asString(
                <tr>
                  <td class="table__break">
                    <strong>{escapeHtml(title.title)}</strong>
                  </td>
                  <td>{escapeHtml(libraryFor(title.module).shortLabel)}</td>
                  <td class="table__actions">
                    <a
                      class="button button--small button--primary"
                      href={importHref(title.module, title.itemId, entry.key)}
                    >
                      Open import
                    </a>
                  </td>
                </tr>,
              ),
            )}
          </tbody>
        </table>
      </div>
    </article>,
  );
}

function importMatchesList(matches: readonly ItemRow[], entryKey: string): string {
  if (matches.length === 0) {
    return emptyState({
      title: "No matching title in this library",
      description: "Try a shorter search or switch the library above.",
    });
  }
  return asString(
    <div class="table-wrap mt-4">
      <table class="table">
        <thead>
          <tr>
            <th>Title</th>
            <th>Year</th>
            <th>
              <span class="visually-hidden">Action</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {matches.map((item) =>
            asString(
              <tr>
                <td class="table__break">
                  <strong>{escapeHtml(item.title)}</strong>
                </td>
                <td class="nowrap">{item.year === null ? "—" : String(item.year)}</td>
                <td class="table__actions">
                  <a class="button button--small button--primary" href={importHref(item.module, item.id, entryKey)}>
                    Open import
                  </a>
                </td>
              </tr>,
            ),
          )}
        </tbody>
      </table>
    </div>,
  );
}

export function unusedImportPickPage(options: {
  readonly entry: UnusedDownloadEntry;
  readonly activeModules: readonly LibraryModule[];
  readonly selectedModule: LibraryModule;
  readonly query: string;
  readonly matches: readonly ItemRow[];
}): string {
  const { entry, activeModules, selectedModule, query, matches } = options;
  return asString(
    <>
      <article class="card">
        <div class="section-head">
          <h2 class="card__title">Import unused download</h2>
          <a class="button button--small button--ghost" href="/queue/unused">
            Back to unused downloads
          </a>
        </div>
        <div class="mt-2">
          <strong>{escapeHtml(entry.name)}</strong>
          <span class="table__sub table__mono">{escapeHtml(entry.path)}</span>
        </div>
        <p class="text-muted mt-2">
          Pick the title in your library this download belongs to. You will review and confirm on the title's import
          page.
        </p>
      </article>
      {usedTitlesCard(entry)}
      <article class="card">
        <div class="section-head">
          <h2 class="card__title">Pick a title in {escapeHtml(libraryFor(selectedModule).longLabel)}</h2>
        </div>
        <form method="get" action="/queue/unused/import" class="form form--wide mt-4" role="search">
          <input type="hidden" name="key" value={escapeHtml(entry.key)} />
          {libraryPickerField(activeModules, selectedModule)}
          <div class="form__field">
            <label class="form__label" for="unused-import-query">
              Title
            </label>
            <input
              id="unused-import-query"
              name="q"
              type="search"
              class="form__control"
              autocomplete="off"
              value={escapeHtml(query)}
              placeholder="Filter by title"
            />
          </div>
          <div class="form__actions">
            <button type="submit" class="button">
              Find
            </button>
          </div>
        </form>
        <div class="mt-4">{importMatchesList(matches, entry.key)}</div>
      </article>
    </>,
  );
}
