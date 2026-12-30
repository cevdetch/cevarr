import type { Database } from "bun:sqlite";
import { libraryFor } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import type { OldRoot, PlannedAs } from "../../core/library/migrate/plan";
import type {
  ImportedTitle,
  ImportPreview,
  ImportReport,
  ImportState,
  UsedProfile,
} from "../../core/library/migrate/service";
import type { OldApp } from "../../core/library/migrate/types";
import { createLibraryRepository } from "../../core/library/repository";
import { MediaServerError } from "../../core/media-servers/types";
import { qualityName } from "../../core/releases/known-qualities";
import { createReleasesRepository } from "../../core/releases/repository";
import { NAME_LIMIT } from "../version-name";
import { asString, badge, countOf, escapeHtml, moduleHref } from "../html";

/** Titles shown at once, what needs a look before the rest. */
const ROWS = 200;

export interface ImportPageOptions {
  readonly db: Database;
  /** The apps the active modules stand in for. */
  readonly apps: readonly OldApp[];
  readonly state: ImportState;
  /** What was typed, when it did not work. */
  readonly tried?: { readonly app: string; readonly address: string; readonly error: string };
}

/** The apps in words, such as "Radarr or Sonarr". */
export function appNames(apps: readonly OldApp[]): string {
  return new Intl.ListFormat("en-GB", { type: "disjunction" }).format(apps.map(({ name }) => name));
}

/** Why an import did not work, as a sentence. */
export function importFailure(error: unknown, { name }: OldApp): string {
  return error instanceof MediaServerError ? error.message : `The library of ${name} could not be read.`;
}

function appChoice(apps: readonly OldApp[], chosen: string | undefined): string {
  const [only, ...more] = apps;
  return only !== undefined && more.length === 0
    ? asString(<input type="hidden" name="app" value={only.id} />)
    : asString(
        <div class="form__field">
          <label class="form__label" for="import-app">
            App
          </label>
          <select id="import-app" name="app" class="form__control" required>
            {apps.map(({ id, name }) =>
              asString(
                <option value={id} selected={id === chosen}>
                  {name}
                </option>,
              ),
            )}
          </select>
        </div>,
      );
}

function connectCard({ apps, tried }: ImportPageOptions): string {
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Connect to {appNames(apps)}</h2>
      </div>
      {tried === undefined ? undefined : (
        <p class="form__error" role="alert">
          {escapeHtml(tried.error)}
        </p>
      )}
      <form method="post" action="/import/connect" class="form mt-4">
        {appChoice(apps, tried?.app)}
        <div class="form__field">
          <label class="form__label" for="import-address">
            Address
          </label>
          <input
            id="import-address"
            name="address"
            class="form__control"
            type="url"
            required
            value={escapeHtml(tried?.address ?? "")}
            placeholder={apps.map(({ exampleAddress }) => exampleAddress).join(" or ")}
          />
          <p class="form__hint">As Cevarr can reach it. The app has to run while its library is read.</p>
        </div>
        <div class="form__field">
          <label class="form__label" for="import-key">
            API key
          </label>
          <input id="import-key" name="apiKey" class="form__control" type="password" autocomplete="off" required />
          <p class="form__hint">
            The app shows it under Settings → General. Cevarr uses it for this import and does not store it.
          </p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Read the library
          </button>
        </div>
      </form>
    </article>,
  );
}

function howCard(): string {
  return asString(
    <article class="card card--quiet">
      <h2 class="card__title">How importing works</h2>
      <ol class="list steps">
        {[
          "Read the titles, files and quality profiles of the old app.",
          "Show what comes in and what does not. Nothing is added yet.",
          "Choose which folder and profile stands for each old one.",
          "Add the titles, and show what came of each.",
        ].map((step, index) =>
          asString(
            <li class="list__item">
              <span class="list__meta">{String(index + 1).padStart(2, "0")}</span>
              <span>{step}</span>
            </li>,
          ),
        )}
      </ol>
      <p class="form__hint mt-4">
        The files stay where they are, and nothing changes in the old app. Turn it off before Cevarr takes over, or both
        look for the same titles. History, tags and custom formats do not come along.
      </p>
    </article>,
  );
}

function workWords(state: Extract<ImportState, { readonly phase: "reading" | "checking" | "adding" }>): string {
  if (state.phase === "adding") {
    return `Adding titles: ${String(state.done)} of ${String(state.total)}`;
  }
  return state.phase === "reading" ? `Reading the library of ${state.app.name}…` : "Looking for the files…";
}

function workCard(state: Extract<ImportState, { readonly phase: "reading" | "checking" | "adding" }>): string {
  const percent = state.phase === "adding" && state.total > 0 ? Math.round((state.done / state.total) * 100) : 0;
  return asString(
    <article class="card">
      <h2 class="card__title">Import from {state.app.name}</h2>
      <div class="mt-4" data-scan-running>
        <p>{workWords(state)}</p>
        <div class="downloads__progress">
          <div
            class="progress"
            role="progressbar"
            aria-valuemin="0"
            aria-valuemax="100"
            aria-valuenow={String(percent)}
            aria-label="Progress of the import"
          >
            <span class="progress__bar" style={`width:${String(percent)}%`}></span>
          </div>
          <span class="table__mono">{String(percent)}%</span>
        </div>
        <p class="form__hint">This goes on when you leave the page.</p>
      </div>
    </article>,
  );
}

/** A select of the preview: its place in the form, and what is chosen. */
interface Choice {
  readonly index: number;
  readonly chosen: number | null;
  /** Whether the old library goes to several of Cevarr, so each choice has to say for which it is. */
  readonly split: boolean;
}

function choiceLabel(name: string, library: LibraryModule, split: boolean): string {
  return escapeHtml(split ? `${name} (${libraryFor(library).longLabel})` : name);
}

function rootField(db: Database, root: OldRoot, { index, chosen, split }: Choice): string {
  const id = `import-root-${String(index)}`;
  const folders = createLibraryRepository(db).findRootFolders(root.library);
  return asString(
    <div class="form__field">
      <label class="form__label" for={id}>
        {choiceLabel(root.path, root.library, split)}
      </label>
      <select id={id} name={`root${String(index)}`} class="form__control">
        {folders.map((folder) =>
          asString(
            <option value={String(folder.id)} selected={folder.id === chosen}>
              {escapeHtml(folder.path)}
            </option>,
          ),
        )}
        <option value="" selected={chosen === null}>
          Leave out
        </option>
      </select>
      <p class="form__hint">
        {countOf(root.titles, "title")}
        {folders.length === 0
          ? `. ${libraryFor(root.library).longLabel} has no root folder yet: add one under Settings, then check again.`
          : undefined}
      </p>
    </div>,
  );
}

function profileField(db: Database, used: UsedProfile, { index, chosen, split }: Choice): string {
  const id = `import-profile-${String(index)}`;
  const profiles = createReleasesRepository(db).listQualityProfilesByMediaType(used.library);
  const qualities = used.old.qualities.map((quality) => qualityName(quality)).join(", ");
  return asString(
    <div class="form__field">
      <label class="form__label" for={id}>
        {choiceLabel(used.old.name, used.library, split)}
      </label>
      <select id={id} name={`profile${String(index)}`} class="form__control">
        {profiles.map((profile) =>
          asString(
            <option value={String(profile.id)} selected={profile.id === chosen}>
              {escapeHtml(profile.name)}
            </option>,
          ),
        )}
      </select>
      <p class="form__hint">
        {countOf(used.titles, "title")}
        {qualities === "" ? undefined : `. It takes ${escapeHtml(qualities)}.`}
      </p>
    </div>,
  );
}

const OUTCOMES: Readonly<Record<PlannedAs, { readonly status: string; readonly label: string }>> = {
  out: { status: "failed", label: "Left out" },
  add: { status: "available", label: "Add" },
  fill: { status: "available", label: "Add file" },
  version: { status: "available", label: "Add version" },
  "add-empty": { status: "pending", label: "Add, no file" },
  known: { status: "missing", label: "There already" },
};

const RESULTS: typeof OUTCOMES = {
  ...OUTCOMES,
  add: { status: "available", label: "Added" },
  fill: { status: "available", label: "File added" },
  version: { status: "available", label: "Version added" },
  "add-empty": { status: "pending", label: "Added, no file" },
};

/** What needs a look first. */
const ORDER: readonly PlannedAs[] = ["out", "add-empty", "version", "fill", "add", "known"];

/** What a title is, in a few words. */
function aboutOf({ year, monitored, music }: ImportedTitle["old"]): string {
  if (music?.album === null) {
    return music.artist.follows ? "Artist · New albums are followed" : "Artist · Not followed";
  }
  return [
    ...(music === undefined ? [] : [music.artist.name]),
    year === null ? "Year unknown" : String(year),
    monitored ? "Monitored" : "Not monitored",
  ].join(" · ");
}

function row(title: ImportedTitle, outcomes: typeof OUTCOMES): string {
  const { old, itemId, failure, reason } = title;
  const href = moduleHref(old.library, itemId);
  const words = failure ?? reason;
  const { status, label } = outcomes[failure === null ? title.as : "out"];
  const [file, ...more] = title.files;
  return asString(
    <tr>
      <td>
        {href === null ? escapeHtml(old.title) : <a href={href}>{escapeHtml(old.title)}</a>}
        <span class="table__sub">{escapeHtml(aboutOf(old))}</span>
      </td>
      <td>
        {badge(status, label)}
        {words === null ? undefined : <span class="table__sub">{escapeHtml(words)}</span>}
      </td>
      <td class="table__mono">
        <div class="table__long">
          {more.length > 0 ? countOf(title.files.length, "file") : escapeHtml(file?.relativePath ?? "—")}
        </div>
      </td>
    </tr>,
  );
}

function rankOf({ as, failure }: ImportedTitle): number {
  return failure === null ? ORDER.indexOf(as) : 0;
}

function titleTable(titles: readonly ImportedTitle[], outcomes: typeof OUTCOMES): string {
  const shown = titles.toSorted((left, right) => rankOf(left) - rankOf(right)).slice(0, ROWS);
  return asString(
    <>
      <div class="table-wrap">
        <table class="table mt-4">
          <thead>
            <tr>
              <th>Title</th>
              <th>Import</th>
              <th>Files</th>
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 ? (
              <tr>
                <td colspan="3" class="text-muted">
                  The library is empty.
                </td>
              </tr>
            ) : (
              shown.map((title) => row(title, outcomes)).join("")
            )}
          </tbody>
        </table>
      </div>
      {titles.length > shown.length ? (
        <p class="form__hint mt-4">
          Showing {String(shown.length)} of {countOf(titles.length, "title")}, those to look at first.
        </p>
      ) : undefined}
    </>,
  );
}

function countsOf(titles: readonly ImportedTitle[]): Readonly<Record<PlannedAs, number>> {
  const counts: Record<PlannedAs, number> = { out: 0, add: 0, fill: 0, version: 0, "add-empty": 0, known: 0 };
  for (const { as, failure } of titles) {
    counts[failure === null ? as : "out"] += 1;
  }
  return counts;
}

function facts(titles: readonly ImportedTitle[], outcomes: typeof OUTCOMES): string {
  const counts = countsOf(titles);
  return asString(
    <div class="facts">
      {(["add", "add-empty", "fill", "version", "known", "out"] as const)
        .filter((as) => counts[as] > 0)
        .map((as) =>
          asString(
            <>
              <span class="facts__label">{outcomes[as].label}</span>
              <span class="facts__value">{countOf(counts[as], "title")}</span>
            </>,
          ),
        )}
    </div>,
  );
}

function startOver(label: string): string {
  return asString(
    <form method="post" action="/import/clear">
      <button type="submit" class="button">
        {label}
      </button>
    </form>,
  );
}

/** Asks for a version for titles that are there already, when there are any. */
function versionField({ name }: OldApp, titles: readonly ImportedTitle[], chosen: string | null): string {
  const isThere = titles.some(({ old, itemId }) => itemId !== null && libraryFor(old.library).keepsVersions);
  if (!isThere && chosen === null) {
    return "";
  }
  return asString(
    <div class="form__field">
      <label class="form__label" for="import-version">
        Version for titles that are in Cevarr already
      </label>
      <input
        id="import-version"
        name="version"
        class="form__control"
        type="text"
        maxlength={String(NAME_LIMIT)}
        autocomplete="off"
        value={escapeHtml(chosen ?? "")}
        aria-describedby="import-version-hint"
      />
      <p class="form__hint" id="import-version-hint">
        For a second {name}, such as one for 4K: enter a name, and its titles become a version of that name beside the
        one you have. Leave it empty to keep those titles as they are. Jellyfin shows both as one title only when the
        files are in the same folder.
      </p>
    </div>,
  );
}

function previewCards(db: Database, { app, roots, profiles, choices, titles }: ImportPreview): string {
  const planned = titles.map((title) => ({ ...title, failure: null }));
  const { add, fill, version, "add-empty": empty } = countsOf(planned);
  const total = add + fill + version + empty;
  const split = new Set(profiles.map(({ library }) => library)).size > 1;
  return asString(
    <>
      <article class="card">
        <h2 class="card__title">What stands for what</h2>
        <form method="post" action="/import/run" class="form form--wide mt-4">
          <h3 class="form__label">Root folders</h3>
          {roots
            .map((root, index) => rootField(db, root, { index, chosen: choices.roots[index] ?? null, split }))
            .join("")}
          <h3 class="form__label">Quality profiles</h3>
          {profiles
            .map((used, index) => profileField(db, used, { index, chosen: choices.profiles[index] ?? null, split }))
            .join("")}
          {versionField(app, planned, choices.version)}
          <p class="form__hint">
            After a change, check again to see what it does. Titles that are in Cevarr already keep their settings.
          </p>
          <div class="form__actions">
            {total === 0 ? undefined : (
              <button type="submit" class="button button--primary">
                Import {countOf(total, "title")}
              </button>
            )}
            <button type="submit" class="button" formaction="/import/check">
              Check again
            </button>
          </div>
        </form>
      </article>
      <article class="card mt-4">
        <div class="section-head">
          <h2 class="card__title">What {app.name} has</h2>
          {startOver("Cancel")}
        </div>
        {facts(planned, OUTCOMES)}
        {empty > 0 ? (
          <p class="form__hint mt-4">Cevarr looks for monitored titles without a file once they are added.</p>
        ) : undefined}
        {titleTable(planned, OUTCOMES)}
      </article>
    </>,
  );
}

function reportCard({ app, titles }: ImportReport): string {
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Imported from {app.name}</h2>
        {startOver("Close the report")}
      </div>
      {facts(titles, RESULTS)}
      <p class="form__hint mt-4">
        This report goes when you close it or Cevarr restarts. For what was left out, solve the reason and import again:
        what is in Cevarr already stays as it is.
      </p>
      {titleTable(titles, RESULTS)}
    </article>,
  );
}

/** Where an import stands: to connect, at work, to decide, or done. */
export function importPage(options: ImportPageOptions): string {
  const { db, state } = options;
  if (state.phase === "reading" || state.phase === "checking" || state.phase === "adding") {
    return workCard(state);
  }
  if (state.phase === "preview") {
    return previewCards(db, state.preview);
  }
  if (state.phase === "done") {
    return reportCard(state.report);
  }
  const failed =
    state.phase === "failed"
      ? { app: state.app.id, address: "", error: importFailure(state.error, state.app) }
      : undefined;
  return asString(
    <div class="ops-grid">
      {connectCard({ ...options, tried: options.tried ?? failed })}
      {howCard()}
    </div>,
  );
}
