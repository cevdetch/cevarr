import type { Database } from "bun:sqlite";
import type { Logger } from "../../core/logging";
import type { MetadataProvider } from "../../core/metadata/types";
import { createLibraryRepository } from "../../core/library/repository";
import { createScanService } from "../../core/library/scan";
import { asString, badge, emptyState, escapeHtml, formatDateTime } from "../html";
import { activeLibraries, isLibraryModule, libraryFor, VIDEO_MODULES } from "../../core/libraries";
import type { ModuleManifest } from "../../core/modules";

export interface ScanPageOptions {
  readonly db: Database;
  readonly logger: Logger;
  readonly metadata: MetadataProvider;
  /** The active modules; every video library is offered when they are not known. */
  readonly modules?: readonly ModuleManifest[];
}

export function scanService(deps: ScanPageOptions): ReturnType<typeof createScanService> {
  return createScanService({
    db: deps.db,
    library: createLibraryRepository(deps.db),
    metadata: deps.metadata,
    logger: deps.logger,
  });
}

export function scanPage(deps: ScanPageOptions): string {
  const library = createLibraryRepository(deps.db);
  const active = activeLibraries(deps.modules);
  const modules = VIDEO_MODULES.filter((module) => active.includes(module));
  const folders = modules.flatMap((module) =>
    // eslint-disable-next-line eslint/prefer-object-spread -- Object.assign needed to satisfy oxc/no-map-spread
    library.findRootFolders(module).map((folder) => Object.assign({}, folder, { module })),
  );

  const form =
    folders.length === 0
      ? emptyState({
          title: "No root folders to scan",
          description: "Add a root folder in settings before scanning the library.",
          action: { href: "/settings?section=root-folders", label: "Add a root folder" },
        })
      : asString(
          <form method="post" action="/scan/start" class="form">
            <div class="form__field">
              <label class="form__label" for="scan-module">
                Module
              </label>
              <select id="scan-module" name="module" class="form__control" required>
                {modules.map((module) => asString(<option value={module}>{libraryFor(module).longLabel}</option>))}
              </select>
              <p class="form__hint">The chosen root folder must belong to this module.</p>
            </div>
            <div class="form__field">
              <label class="form__label" for="scan-root-folder">
                Root folder
              </label>
              <select id="scan-root-folder" name="rootFolderId" class="form__control" required>
                <option value="">Select a root folder</option>
                {folders.map((folder) =>
                  asString(
                    <option value={String(folder.id)} data-module={folder.module}>
                      {escapeHtml(libraryFor(folder.module).longLabel)} — {escapeHtml(folder.path)}
                    </option>,
                  ),
                )}
              </select>
            </div>
            <div class="form__actions">
              <button type="submit" class="button button--primary">
                Scan folder
              </button>
            </div>
          </form>,
        );

  return asString(
    <div class="ops-grid">
      <article class="card">
        <div class="section-head">
          <h2 class="card__title">New scan</h2>
        </div>
        <p class="text-muted">
          A scan lists video files under the chosen root folder, asks TMDB for a match, and stages every candidate for
          review before anything is imported.
        </p>
        <div class="mt-4">{form}</div>
      </article>
      <article class="card card--quiet">
        <h2 class="card__title">How scanning works</h2>
        <ol class="list">
          <li class="list__item">
            <span class="list__meta">01</span>
            <span>List video files recursively.</span>
          </li>
          <li class="list__item">
            <span class="list__meta">02</span>
            <span>Match each file against TMDB.</span>
          </li>
          <li class="list__item">
            <span class="list__meta">03</span>
            <span>Review pending matches.</span>
          </li>
          <li class="list__item">
            <span class="list__meta">04</span>
            <span>Confirm or skip, then execute.</span>
          </li>
        </ol>
        <p class="form__hint mt-4">Imported files keep their names on disk. Cevarr records the path and quality.</p>
      </article>
    </div>,
  );
}

export function scanSessionPage(
  session: NonNullable<ReturnType<ReturnType<typeof createScanService>["getSession"]>>,
  results: ReturnType<ReturnType<typeof createScanService>["listResults"]>,
  timezone: string,
): string {
  const pending = results.filter((result) => result.status === "pending");
  const confirmed = results.filter((result) => result.status === "confirmed");
  const skipped = results.filter((result) => result.status === "skipped");
  const rows = results
    .map((result) =>
      asString(
        <tr>
          <td class="table__mono">
            <div class="table__long">{escapeHtml(result.relativePath)}</div>
          </td>
          <td>
            {escapeHtml(result.matchedTitle)}
            <span class="table__sub">
              {result.matchedYear === null ? "—" : String(result.matchedYear)} · confidence {String(result.confidence)}
            </span>
          </td>
          <td>{badge(result.status)}</td>
          <td class="table__actions">
            {result.status === "pending" ? (
              <div class="flex gap-2">
                <form method="post" action={`/scan/${String(session.id)}/results/${String(result.id)}/confirm`}>
                  <button type="submit" class="button button--small button--primary">
                    Confirm
                  </button>
                </form>
                <form method="post" action={`/scan/${String(session.id)}/results/${String(result.id)}/skip`}>
                  <button type="submit" class="button button--small">
                    Skip
                  </button>
                </form>
              </div>
            ) : (
              <span class="text-muted">—</span>
            )}
          </td>
        </tr>,
      ),
    )
    .join("");

  const canExecute = session.status === "in_progress";
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Scan session</h2>
        <span class="section-head__meta">{escapeHtml(session.status)}</span>
      </div>
      <div class="facts">
        <span class="facts__label">Module</span>
        <span class="facts__value">
          {escapeHtml(isLibraryModule(session.module) ? libraryFor(session.module).longLabel : "Movies")}
        </span>
        <span class="facts__label">Root</span>
        <span class="facts__value mono">{escapeHtml(session.rootFolder)}</span>
        <span class="facts__label">Started</span>
        <span class="facts__value">{escapeHtml(formatDateTime(session.createdAt, timezone))}</span>
      </div>
      <div class="toolbar mt-4">
        <div class="toolbar__actions">
          {canExecute ? (
            <form method="post" action={`/scan/${String(session.id)}/execute`}>
              <button type="submit" class="button button--primary">
                Execute scan
              </button>
            </form>
          ) : (
            <a class="button" href="/scan">
              New scan
            </a>
          )}
        </div>
        <p class="section-head__meta">
          {String(pending.length)} pending · {String(confirmed.length)} confirmed · {String(skipped.length)} skipped
        </p>
      </div>
      <div class="table-wrap">
        <table class="table mt-4">
          <thead>
            <tr>
              <th>File</th>
              <th>Match</th>
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colspan="4" class="text-muted">
                  Run the scan to list candidates.
                </td>
              </tr>
            ) : (
              rows
            )}
          </tbody>
        </table>
      </div>
    </article>,
  );
}
