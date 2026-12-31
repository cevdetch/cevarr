import type { Database } from "bun:sqlite";
import { activeLibraries, libraryFor } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import { createLibraryRepository } from "../../core/library/repository";
import { supportsTmdbLists } from "../../core/lists/preview";
import { createImportListRepository } from "../../core/lists/repository";
import { hasTraktClientId } from "../../core/lists/trakt";
import { isTraktSource, LIST_SOURCE_LABELS } from "../../core/lists/types";
import type {
  ImportListRow,
  ListPreview,
  ListPreviewEntry,
  ListPreviewState,
  ListSource,
} from "../../core/lists/types";
import type { ModuleManifest } from "../../core/modules";
import { createReleasesRepository } from "../../core/releases/repository";
import type { SettingsService } from "../../core/settings";
import { asString, badge, emptyState, escapeHtml, formatDateTime } from "../html";
import { pictured, pictureShape } from "../poster";
import { traktSettingsCard } from "./trakt-settings";

const PREVIEW_BADGES: Readonly<Record<ListPreviewState, readonly [status: string, words: string]>> = {
  add: ["wanted", "Would add"],
  in_library: ["available", "In library"],
  elsewhere: ["pending", "Another library"],
  wrong_type: ["skipped", "Wrong kind"],
  excluded: ["skipped", "Deleted earlier"],
};

export interface ListFormChoices {
  readonly modules: readonly LibraryModule[];
  readonly folders: readonly { readonly id: number; readonly module: LibraryModule; readonly path: string }[];
  readonly profiles: readonly { readonly id: number; readonly module: LibraryModule; readonly name: string }[];
}

export function listFormChoices(
  db: Database,
  manifests?: readonly ModuleManifest[],
  keepModule?: LibraryModule,
): ListFormChoices {
  const active = activeLibraries(manifests).filter((id) => supportsTmdbLists(id));
  const modules =
    keepModule !== undefined && supportsTmdbLists(keepModule) && !active.includes(keepModule)
      ? [...active, keepModule]
      : active;
  const library = createLibraryRepository(db);
  const releases = createReleasesRepository(db);
  return {
    modules,
    folders: modules.flatMap((module) =>
      library.findRootFolders(module).map((folder) => ({ id: folder.id, module, path: folder.path })),
    ),
    profiles: modules.flatMap((module) =>
      releases
        .listQualityProfilesByMediaType(module)
        .map((profile) => ({ id: profile.id, module, name: profile.name })),
    ),
  };
}

function listSelectFields(options: {
  readonly choices: ListFormChoices;
  readonly existing?: ImportListRow;
  readonly prefix: string;
}): string {
  const { choices, existing, prefix } = options;
  const module = existing?.module ?? choices.modules[0];
  return asString(
    <>
      <div class="form__field">
        <label class="form__label" for={`${prefix}-module`}>
          Library
        </label>
        <select id={`${prefix}-module`} name="module" class="form__control">
          {choices.modules.map((id) =>
            asString(
              <option value={id} selected={module === id ? true : undefined}>
                {libraryFor(id).longLabel}
              </option>,
            ),
          )}
        </select>
      </div>
      <div class="form__field">
        <label class="form__label" for={`${prefix}-folder`}>
          Root folder
        </label>
        <select id={`${prefix}-folder`} name="rootFolderId" class="form__control">
          <option value="">Library default</option>
          {choices.folders.map((folder) =>
            asString(
              <option value={String(folder.id)} selected={existing?.rootFolderId === folder.id ? true : undefined}>
                {escapeHtml(`${libraryFor(folder.module).longLabel}: ${folder.path}`)}
              </option>,
            ),
          )}
        </select>
      </div>
      <div class="form__field">
        <label class="form__label" for={`${prefix}-profile`}>
          Quality profile
        </label>
        <select id={`${prefix}-profile`} name="qualityProfileId" class="form__control">
          <option value="">Library default</option>
          {choices.profiles.map((profile) =>
            asString(
              <option
                value={String(profile.id)}
                selected={existing?.qualityProfileId === profile.id ? true : undefined}
              >
                {escapeHtml(`${libraryFor(profile.module).longLabel}: ${profile.name}`)}
              </option>,
            ),
          )}
        </select>
      </div>
    </>,
  );
}

function listCheckboxes(options: { readonly existing?: ImportListRow; readonly prefix: string }): string {
  const { existing, prefix } = options;
  const monitored = existing?.monitored ?? true;
  const enabled = existing?.enabled ?? false;
  return asString(
    <>
      <label class="checkbox mt-4" for={`${prefix}-monitored`}>
        <input id={`${prefix}-monitored`} name="monitored" type="checkbox" checked={monitored ? true : undefined} />
        <span>Monitor added titles</span>
      </label>
      {existing === undefined ? undefined : (
        <label class="checkbox" for={`${prefix}-enabled`}>
          <input id={`${prefix}-enabled`} name="enabled" type="checkbox" checked={enabled ? true : undefined} />
          <span>Enabled (preview first; syncs once a day, max 20 new titles per day after the first run)</span>
        </label>
      )}
    </>,
  );
}

function availableSources(settings: SettingsService, existing?: ImportListRow): readonly ListSource[] {
  const sources: ListSource[] = ["tmdb_list", "tmdb_collection"];
  if (hasTraktClientId(settings)) {
    sources.push("trakt_list", "trakt_watchlist");
  } else if (existing !== undefined && isTraktSource(existing.source)) {
    sources.push(existing.source);
  }
  return sources;
}

function sourceSubtitle(list: ImportListRow): string {
  const label = LIST_SOURCE_LABELS[list.source];
  return isTraktSource(list.source) ? `${label} · ${list.externalId}` : `${label} #${list.externalId}`;
}

function listSourceFields(options: {
  readonly sources: readonly ListSource[];
  readonly source: ListSource;
  readonly existing?: ImportListRow;
  readonly prefix: string;
}): string {
  const { sources, source, existing, prefix } = options;
  const offersTrakt = sources.some((value) => isTraktSource(value));
  return asString(
    <>
      <div class="form__field">
        <label class="form__label" for={`${prefix}-source`}>
          Source
        </label>
        <select id={`${prefix}-source`} name="source" class="form__control">
          {sources.map((value) =>
            asString(
              <option value={value} selected={source === value ? true : undefined}>
                {LIST_SOURCE_LABELS[value]}
              </option>,
            ),
          )}
        </select>
      </div>
      <div class="form__field">
        <label class="form__label" for={`${prefix}-external-id`}>
          {offersTrakt ? "List, collection, or watchlist ID or URL" : "List or collection ID or URL"}
        </label>
        <input
          id={`${prefix}-external-id`}
          name="externalId"
          type="text"
          class="form__control"
          value={escapeHtml(existing?.externalId ?? "")}
          placeholder={
            offersTrakt
              ? "12345, username, or https://trakt.tv/users/alice/lists/sci-fi"
              : "12345 or https://www.themoviedb.org/list/12345"
          }
          autocomplete="off"
          aria-describedby={`${prefix}-external-id-hint`}
          required
        />
        <p class="form__hint" id={`${prefix}-external-id-hint`}>
          {offersTrakt
            ? "Public TMDB list/collection ID or URL, or public Trakt list URL/ID/username. Collections hold movies only."
            : "Public TMDB list or collection number, or its themoviedb.org URL. Collections hold movies only."}
        </p>
      </div>
    </>,
  );
}

function listForm(options: {
  readonly action: string;
  readonly submitLabel: string;
  readonly choices: ListFormChoices;
  readonly settings: SettingsService;
  readonly existing?: ImportListRow;
  readonly prefix: string;
}): string {
  const { action, submitLabel, choices, settings, existing, prefix } = options;
  const source = existing?.source ?? "tmdb_list";
  const sources = availableSources(settings, existing);
  return asString(
    <form method="post" action={action} class="form mt-4">
      <div class="form__field">
        <label class="form__label" for={`${prefix}-name`}>
          Name
        </label>
        <input
          id={`${prefix}-name`}
          name="name"
          type="text"
          class="form__control"
          maxlength={100}
          value={escapeHtml(existing?.name ?? "")}
          placeholder="Friday movie night"
          required
        />
      </div>
      {listSourceFields({ sources, source, existing, prefix })}
      {listSelectFields({ choices, existing, prefix })}
      {listCheckboxes({ existing, prefix })}
      <div class="form__actions mt-4">
        <button type="submit" class="button button--primary">
          {submitLabel}
        </button>
        {existing === undefined ? undefined : (
          <a href="/settings?section=lists" class="button">
            Cancel
          </a>
        )}
      </div>
    </form>,
  );
}

function listRow(list: ImportListRow, choices: ListFormChoices, timezone: string): string {
  const folderPath = choices.folders.find((folder) => folder.id === list.rootFolderId)?.path ?? "Library default";
  const profileName =
    choices.profiles.find((profile) => profile.id === list.qualityProfileId)?.name ?? "Library default";
  const previewText =
    list.previewedAt === null || list.previewedIds === null
      ? "Not previewed yet"
      : `${String(list.previewedIds.length)} to add · previewed ${formatDateTime(list.previewedAt, timezone)}`;
  const syncedText = list.lastSyncedAt === null ? "" : `Last synced ${formatDateTime(list.lastSyncedAt, timezone)}`;
  const canSync = list.enabled && list.previewedAt !== null && choices.modules.includes(list.module);
  return asString(
    <tr>
      <td data-label="List" class="table__break">
        <strong>{escapeHtml(list.name)}</strong>
        <span class="table__sub">{escapeHtml(sourceSubtitle(list))}</span>
      </td>
      <td data-label="Library" class="table__break">
        {libraryFor(list.module).longLabel}
        <span class="table__sub">{escapeHtml(`${folderPath} · ${profileName}`)}</span>
      </td>
      <td data-label="State" class="table__break">
        <div class="flex gap-2 flex-wrap">
          {list.enabled ? badge("available", "on") : badge("skipped", "off")}
          {list.monitored ? badge("pending", "monitored") : badge("skipped", "unmonitored")}
        </div>
        <span class="table__sub">{escapeHtml(previewText)}</span>
        {syncedText === "" ? undefined : <span class="table__sub">{escapeHtml(syncedText)}</span>}
      </td>
      <td data-label="">
        <div class="flex gap-2 flex-wrap">
          {canSync ? (
            <form method="post" action={`/settings/lists/${String(list.id)}/sync`}>
              <button type="submit" class="button button--primary" aria-label={`Sync ${escapeHtml(list.name)} now`}>
                Sync now
              </button>
            </form>
          ) : undefined}
          <form method="post" action={`/settings/lists/${String(list.id)}/preview`}>
            <button
              type="submit"
              class={canSync ? "button" : "button button--primary"}
              aria-label={`Preview ${escapeHtml(list.name)}`}
            >
              Preview
            </button>
          </form>
          <a
            href={`/settings/lists/${String(list.id)}/edit`}
            class="button"
            aria-label={`Edit ${escapeHtml(list.name)}`}
          >
            Edit
          </a>
          <form
            method="post"
            action={`/settings/lists/${String(list.id)}/delete`}
            data-confirm={`Remove the list ${escapeHtml(list.name)}?`}
          >
            <button type="submit" class="button button--danger-ghost" aria-label={`Delete ${escapeHtml(list.name)}`}>
              Delete
            </button>
          </form>
        </div>
      </td>
    </tr>,
  );
}

/** Settings -> Lists section: TMDB lists/collections and optional public Trakt lists/watchlists. */
export function listSettings(options: {
  readonly db: Database;
  readonly settings: SettingsService;
  readonly modules?: readonly ModuleManifest[];
  readonly timezone: string;
}): string {
  const { db, settings, modules, timezone } = options;
  const choices = listFormChoices(db, modules);
  const lists = createImportListRepository(db).listAll();
  const hasTmdbKey = (settings.getSecret("metadata.tmdbApiKey") ?? "") !== "";
  const missingTraktForSaved = !hasTraktClientId(settings) && lists.some((list) => isTraktSource(list.source));
  const listsCard = asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Lists</h2>
      </div>
      <p>
        Follow public TMDB lists or collections (and public Trakt lists or watchlists when a Client ID is set below) for
        movie and series libraries. Preview what a list would add before switching it on. Enabled lists sync once a day
        (first run adds only previewed titles; later runs add at most 20 new titles per day).
      </p>
      {hasTmdbKey ? undefined : (
        <p class="form__error mt-4" role="alert">
          Add a TMDB API key in <a href="/settings?section=metadata">Settings → Metadata</a> before previewing a TMDB
          list.
        </p>
      )}
      {missingTraktForSaved ? (
        <p class="form__error mt-4" role="alert">
          Add a Trakt Client ID below before previewing or syncing saved Trakt lists.
        </p>
      ) : undefined}
      {lists.length === 0 ? (
        <div class="mt-4">
          {emptyState({
            title: "No lists yet",
            description: "Add a public list or collection below to preview its titles.",
          })}
        </div>
      ) : (
        <div class="table-wrap table-wrap--cards mt-4">
          <table class="table">
            <thead>
              <tr>
                <th>List</th>
                <th>Library</th>
                <th>State</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>{lists.map((list) => listRow(list, choices, timezone)).join("")}</tbody>
          </table>
        </div>
      )}
      {choices.modules.length === 0 ? (
        <p class="text-muted mt-4">Enable a movie or series module to add lists.</p>
      ) : (
        <details class="settings-add mt-4" open={lists.length === 0 ? true : undefined}>
          <summary class="button settings-add__toggle">Add a list</summary>
          {listForm({ action: "/settings/lists", submitLabel: "Save list", choices, settings, prefix: "list-new" })}
        </details>
      )}
    </article>,
  );
  return `${listsCard}${traktSettingsCard(settings)}`;
}

export function listEditPage(options: {
  readonly list: ImportListRow;
  readonly choices: ListFormChoices;
  readonly settings: SettingsService;
}): string {
  const { list, choices, settings } = options;
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Edit {escapeHtml(list.name)}</h2>
      </div>
      <p class="text-muted">
        Changing the source, list ID, or library clears the saved preview so you can review the new titles first.
      </p>
      {listForm({
        action: `/settings/lists/${String(list.id)}`,
        submitLabel: "Save changes",
        choices,
        settings,
        existing: list,
        prefix: `list-${String(list.id)}`,
      })}
    </article>,
  );
}

function previewRow(module: ImportListRow["module"], entry: ListPreviewEntry): string {
  const facts = entry.year === null ? "" : String(entry.year);
  return asString(
    <tr>
      <td class="table__break" data-label="">
        {pictured(
          entry.picture,
          asString(
            <>
              <strong>{escapeHtml(entry.title)}</strong>
              {facts === "" ? undefined : <span class="table__sub">{escapeHtml(facts)}</span>}
            </>,
          ),
          pictureShape(module),
        )}
      </td>
      <td data-label="Status" class="table__break">
        {badge(...PREVIEW_BADGES[entry.state])}
        <span class="table__sub">{escapeHtml(entry.note)}</span>
      </td>
    </tr>,
  );
}

export function listPreviewPage(preview: ListPreview): string {
  const { list, remoteName, entries, counts, truncated } = preview;
  const libraryLabel = libraryFor(list.module).longLabel;
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">{escapeHtml(remoteName)}</h2>
        {badge("pending", "preview only")}
      </div>
      <p>
        {escapeHtml(
          `${sourceSubtitle(list)} for ${libraryLabel}. Preview only — no titles were added and no searches were started.`,
        )}
      </p>
      <p class="text-muted mt-4">
        {escapeHtml(
          `${String(counts.add)} would add · ${String(counts.inLibrary)} already in library · ${String(counts.elsewhere)} in another library · ${String(counts.excluded)} deleted earlier · ${String(counts.wrongType)} wrong kind.`,
        )}
      </p>
      {truncated ? (
        <p class="form__hint mt-4">
          This list is very large, so only the first {String(entries.length)} entries are shown.
        </p>
      ) : undefined}
      <div class="table-wrap table-wrap--cards mt-4">
        <table class="table">
          <thead>
            <tr>
              <th>Title</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>{entries.map((entry) => previewRow(list.module, entry)).join("")}</tbody>
        </table>
      </div>
      <div class="form__actions mt-4">
        <a href="/settings?section=lists" class="button">
          Back to lists
        </a>
        <a href={`/settings/lists/${String(list.id)}/edit`} class="button">
          Edit list
        </a>
      </div>
    </article>,
  );
}
