import { libraryFor } from "../core/libraries";
import type { LibraryModule } from "../core/libraries";
import type { ItemRow } from "../core/library/repository";
import { asString, countOf, escapeHtml, UNDO_NOTE } from "./html";
import type { Choice, Choices } from "./library-choices";
import { librarySectionHead } from "./library-views";

/** Titles shown before the rest is folded away. */
const SHOWN = 10;

/** What a page about several items needs to name them, and to send them on. */
interface BulkPageOptions {
  readonly module: LibraryModule;
  readonly items: readonly ItemRow[];
  /** The list the selection was made on, with the rows ticked again. */
  readonly backHref: string;
  /** Hidden fields that lead back to that list. */
  readonly listFields: readonly (readonly [string, string])[];
}

export function itemCount(module: LibraryModule, count: number): string {
  const { noun, pluralNoun } = libraryFor(module);
  return countOf(count, noun, pluralNoun);
}

function titleRows(items: readonly ItemRow[]): string {
  return items
    .map(({ title, year }) => asString(<li>{escapeHtml(year === null ? title : `${title} (${String(year)})`)}</li>))
    .join("");
}

function titleList(items: readonly ItemRow[]): string {
  const rest = items.slice(SHOWN);
  return asString(
    <div class="picked mt-4">
      <ul class="picked__list">{titleRows(items.slice(0, SHOWN))}</ul>
      {rest.length === 0 ? undefined : (
        <details class="more">
          <summary class="button button--small button--ghost">{countOf(rest.length, "more title")}</summary>
          <ul class="picked__list">{titleRows(rest)}</ul>
        </details>
      )}
    </div>,
  );
}

function hiddenFields({ items, listFields }: BulkPageOptions): string {
  return asString(
    <>
      <input type="hidden" name="items" value={items.map(({ id }) => String(id)).join(",")} />
      {listFields.map(([name, value]) => asString(<input type="hidden" name={name} value={escapeHtml(value)} />))}
    </>,
  );
}

function changeField(options: {
  readonly name: string;
  readonly label: string;
  readonly choices: readonly { readonly id: string | number; readonly name: string }[];
  readonly hint?: string;
}): string {
  const { name, label, choices, hint } = options;
  return asString(
    <div class="form__field">
      <label class="form__label" for={name}>
        {label}
      </label>
      <select
        id={name}
        name={name}
        class="form__control"
        aria-describedby={hint === undefined ? undefined : `${name}-hint`}
      >
        <option value="">No change</option>
        {choices.map((choice) => asString(<option value={String(choice.id)}>{escapeHtml(choice.name)}</option>))}
      </select>
      {hint === undefined ? undefined : (
        <p class="form__hint" id={`${name}-hint`}>
          {hint}
        </p>
      )}
    </div>,
  );
}

const MONITORING: readonly { readonly id: string; readonly name: string }[] = [
  { id: "true", name: "Monitor for downloads" },
  { id: "false", name: "Do not monitor" },
];

function folderHint(folders: readonly Choice[]): string {
  return folders.length === 0
    ? "This library has no root folder yet. Add one in Settings."
    : "New files go there. Files already on disk stay where they are.";
}

export function bulkEditPage(options: BulkPageOptions & { readonly choices: Choices }): string {
  const { module, items, backHref, choices } = options;
  return asString(
    <article class="card">
      {librarySectionHead(`Edit ${itemCount(module, items.length)}`, undefined, { repeatsPageTitle: true })}
      <p class="text-muted">Only what you choose here changes. {UNDO_NOTE}</p>
      {titleList(items)}
      <form method="post" action={`${libraryFor(module).basePath}/edit-selected/save`} class="form form--wide mt-4">
        {hiddenFields(options)}
        {changeField({ name: "monitor", label: "Monitoring", choices: MONITORING })}
        {changeField({
          name: "rootFolderId",
          label: "Root folder",
          choices: choices.folders,
          hint: folderHint(choices.folders),
        })}
        {changeField({
          name: "qualityProfileId",
          label: "Quality profile",
          choices: choices.profiles,
          hint: "Further versions keep the profile they have.",
        })}
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Save changes
          </button>
          <a href={escapeHtml(backHref)} class="button button--ghost">
            Cancel
          </a>
        </div>
      </form>
    </article>,
  );
}

const SERIES_NOTE = "Removes these series from Cevarr, with their seasons and episodes.";

const DELETE_NOTES: Readonly<Record<LibraryModule, string>> = {
  movies: "Removes these movies from Cevarr.",
  tv: SERIES_NOTE,
  anime: SERIES_NOTE,
  music: "The albums leave the library and stay in the catalogues of their artists.",
  ebooks: "Removes these ebooks from Cevarr. The audiobooks of the same books are kept.",
  audiobooks: "Removes these audiobooks from Cevarr. The ebooks of the same books are kept.",
};

export function bulkDeletePage(options: BulkPageOptions & { readonly filesNote: string }): string {
  const { module, items, backHref, filesNote } = options;
  const count = itemCount(module, items.length);
  return asString(
    <article class="card">
      {librarySectionHead(`Delete ${count}`, undefined, { repeatsPageTitle: true })}
      <p class="text-muted">
        {DELETE_NOTES[module]} Files on disk are kept unless you tick the box below. {filesNote}
      </p>
      {titleList(items)}
      <form method="post" action={`${libraryFor(module).basePath}/delete-selected/confirm`} class="form mt-4">
        {hiddenFields(options)}
        <label class="checkbox">
          <input name="deleteFiles" type="checkbox" />
          <span>Delete files on disk</span>
        </label>
        <div class="form__actions">
          <button type="submit" class="button button--danger">
            Delete {count}
          </button>
          <a href={escapeHtml(backHref)} class="button button--ghost">
            Cancel
          </a>
        </div>
      </form>
    </article>,
  );
}
