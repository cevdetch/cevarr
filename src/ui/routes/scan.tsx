import type { Database } from "bun:sqlite";
import { createLibraryRepository } from "../../core/library/repository";
import { asString, emptyState, escapeHtml } from "../html";
import { activeLibraries, libraryFor, VIDEO_MODULES } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import type { ModuleManifest } from "../../core/modules";

export interface ScanPageOptions {
  readonly db: Database;
  /** The active modules; every video library is offered when they are not known. */
  readonly modules?: readonly ModuleManifest[];
}

/** The libraries a scan can take files in for. */
export function scanLibraries(manifests?: readonly ModuleManifest[]): readonly LibraryModule[] {
  const videos: ReadonlySet<LibraryModule> = new Set(VIDEO_MODULES);
  const scanned = new Set(
    (manifests ?? [])
      .filter(({ scanner }) => scanner !== undefined)
      .flatMap(({ libraries = [] }) => libraries.map(({ id }) => id)),
  );
  return activeLibraries(manifests).filter((module) => videos.has(module) || scanned.has(module));
}

/** The page to start a scan from; the sources are where titles are looked up. */
export function scanPage(deps: ScanPageOptions, sources: readonly string[], importsFrom = ""): string {
  const places = new Intl.ListFormat("en-GB", { type: "disjunction" }).format(sources);
  const library = createLibraryRepository(deps.db);
  const modules = scanLibraries(deps.modules);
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
            <div class="form__field">
              <label class="checkbox" for="scan-monitor">
                <input id="scan-monitor" name="monitor" type="checkbox" checked aria-describedby="scan-monitor-hint" />
                <span>Monitor what is added</span>
              </label>
              <p id="scan-monitor-hint" class="form__hint">
                Cevarr then looks for what is missing and for better versions. Titles it has already keep their setting.
              </p>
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
          A scan finds the files in a root folder and looks their titles up on {places}. Nothing is added before you
          confirm it.
        </p>
        <div class="mt-4">{form}</div>
      </article>
      <article class="card card--quiet">
        <h2 class="card__title">How scanning works</h2>
        <ol class="list steps">
          <li class="list__item">
            <span class="list__meta">01</span>
            <span>List the files in the folder, without samples and other extras.</span>
          </li>
          <li class="list__item">
            <span class="list__meta">02</span>
            <span>Look each title up, in the background.</span>
          </li>
          <li class="list__item">
            <span class="list__meta">03</span>
            <span>Confirm all sure matches at once.</span>
          </li>
          <li class="list__item">
            <span class="list__meta">04</span>
            <span>Go through the rest: confirm or skip.</span>
          </li>
        </ol>
        <p class="form__hint mt-4">
          The files stay where they are and keep their names. Cevarr notes their quality and what else they tell. A
          later scan of the folder shows only what is new.
        </p>
        {importsFrom === "" ? undefined : (
          <p class="form__hint mt-4">
            Coming from {importsFrom}? <a href="/import">Import its library</a>, with its quality profiles and what it
            monitors.
          </p>
        )}
      </article>
    </div>,
  );
}
