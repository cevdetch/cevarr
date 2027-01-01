import path from "node:path";
import { isLibraryModule, libraryFor } from "../core/libraries";
import type { LibraryModule } from "../core/libraries";
import type { MovedFile } from "../core/library/move-files";
import { planItems } from "../core/library/rename";
import type { RenamePlan } from "../core/library/rename";
import { itemCount } from "./bulk-views";
import { asString, countOf, escapeHtml, UNDO_NOTE } from "./html";
import { librarySectionHead } from "./library-views";

export interface CountLabel {
  readonly noun: string;
  readonly pluralNoun: string;
}

interface RenamePage {
  readonly module: LibraryModule;
  readonly countLabel?: CountLabel | undefined;
  /** Whether the page is about a selection rather than the one title it is named after. */
  readonly several: boolean;
  /** The titles whose files get other names. */
  readonly plans: readonly RenamePlan[];
  /** Titles with files that keep their names for a reason. */
  readonly kept: readonly RenamePlan[];
  /** Titles left for another time, as one page would get too long. */
  readonly later: number;
  readonly listing: string;
  readonly action: string;
  readonly backHref: string;
  readonly listFields: readonly (readonly [string, string])[];
  /** Said above the list when it is not the one that was confirmed. */
  readonly notice: string | null;
}

export function fileCount(plans: readonly RenamePlan[]): number {
  return plans.flatMap(({ parts }) => parts.flatMap(({ files }) => files)).length;
}

/** The former name above the new one, which names its folder only when that changes too. */
function change({ from, to }: MovedFile, root: string): string {
  const before = path.relative(root, from);
  const after = path.dirname(from) === path.dirname(to) ? path.basename(to) : path.relative(root, to);
  return asString(
    <li class="rename">
      <span class="rename__from">
        <span class="visually-hidden">From </span>
        {escapeHtml(before)}
      </span>
      <span class="rename__to">
        <span class="visually-hidden">to </span>
        {escapeHtml(after)}
      </span>
    </li>,
  );
}

function titleOf({ item }: RenamePlan): string {
  return item.year === null ? item.title : `${item.title} (${String(item.year)})`;
}

function changes(plan: RenamePlan, several: boolean): string {
  const rows = plan.parts.flatMap(({ files, root }) => files.map((file) => change(file, root))).join("");
  return asString(
    <section class="rename-group">
      {several ? <h3 class="rename-title">{escapeHtml(titleOf(plan))}</h3> : undefined}
      <ul class="renames">{rows}</ul>
    </section>,
  );
}

function keptFiles(plans: readonly RenamePlan[]): string {
  const files = plans.flatMap(({ kept }) => kept);
  return files.length === 0
    ? ""
    : asString(
        <article class="card">
          {librarySectionHead("Left as they are", countOf(files.length, "file"))}
          <ul class="renames">
            {files.map((file) =>
              asString(
                <li class="rename">
                  <span class="rename__file">{escapeHtml(path.basename(file.path))}</span>
                  <span class="rename__reason">{escapeHtml(file.reason)}</span>
                </li>,
              ),
            )}
          </ul>
        </article>,
      );
}

function folderWarning(plans: readonly RenamePlan[]): string | null {
  const kinds = new Set(
    plans.flatMap((plan) =>
      planItems(plan).flatMap(({ module }) => (isLibraryModule(module) ? [libraryFor(module).media] : [])),
    ),
  );
  if (kinds.has("audio")) {
    return "Renaming an album folder changes its path, so music players may lose play counts or your place in it. In-place downloads stay as they are.";
  }
  if (kinds.has("speech") && kinds.has("text")) {
    return "Renaming a book or audiobook folder changes its path, so players and readers may lose your place or play counts. In-place downloads stay as they are.";
  }
  if (kinds.has("speech")) {
    return "Renaming an audiobook folder changes its path, so players may lose your place in the book or play counts. In-place downloads stay as they are.";
  }
  return kinds.has("text")
    ? "Renaming a book folder changes its path, so readers may lose your place in the book. In-place downloads stay as they are."
    : null;
}

function groupCount(module: LibraryModule, countLabel: CountLabel | undefined, count: number): string {
  return countLabel === undefined ? itemCount(module, count) : countOf(count, countLabel.noun, countLabel.pluralNoun);
}

function confirmForm(options: RenamePage, count: string): string {
  const { module, countLabel, several, plans, later, listing, action, backHref } = options;
  const warning = folderWarning(plans);
  return asString(
    <form method="post" action={action} class="form form--wide">
      <p class="form__hint">
        These are the names an import would give the files today. They are renamed, not copied, so downloads that are
        still seeding are not touched. {UNDO_NOTE}
      </p>
      {warning === null ? undefined : <p class="form__hint">{warning}</p>}
      {later === 0 ? undefined : (
        <p class="form__hint">
          {groupCount(module, countLabel, later)} more {later === 1 ? "has" : "have"} files to rename. Only the first{" "}
          {String(plans.length)} are done at once, so come back here for the rest.
        </p>
      )}
      <input type="hidden" name="listing" value={listing} />
      {several ? (
        <input
          type="hidden"
          name="items"
          value={plans.flatMap((plan) => planItems(plan).map(({ id }) => String(id))).join(",")}
        />
      ) : undefined}
      {options.listFields.map(([name, value]) =>
        asString(<input type="hidden" name={name} value={escapeHtml(value)} />),
      )}
      <div class="form__actions">
        <button type="submit" class="button button--primary">
          Rename {count}
        </button>
        <a href={escapeHtml(backHref)} class="button button--ghost">
          Cancel
        </a>
      </div>
    </form>,
  );
}

/** Shows the names files would get, and asks before giving them. */
export function renamePage(options: RenamePage): string {
  const { module, countLabel, several, plans, kept, backHref, notice } = options;
  const count = countOf(fileCount(plans), "file");
  return asString(
    <>
      <article class="card">
        {librarySectionHead(
          "New names",
          several && plans.length > 0 ? `${count} of ${groupCount(module, countLabel, plans.length)}` : count,
          { repeatsPageTitle: true },
        )}
        {notice === null ? undefined : (
          <p class="form__error" role="alert">
            {notice}
          </p>
        )}
        {plans.length === 0 ? (
          <>
            <p>
              {kept.length === 0
                ? "Every file has the name an import would give it. There is nothing to rename."
                : "There is nothing to rename."}
            </p>
            <p>
              <a href={escapeHtml(backHref)} class="button">
                Back
              </a>
            </p>
          </>
        ) : (
          <>
            {confirmForm(options, count)}
            {plans.map((plan) => changes(plan, several)).join("")}
          </>
        )}
      </article>
      {keptFiles(kept)}
    </>,
  );
}
