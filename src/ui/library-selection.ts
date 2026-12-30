import { libraryFor } from "../core/libraries";
import type { LibraryModule } from "../core/libraries";
import { libraryFilter, listLibrary } from "../core/library/listing";
import type { ItemRow } from "../core/library/repository";
import type { ModuleContext } from "../core/modules";
import type { Flash } from "./flash";
import { formValue } from "./routes/responses";

/** More ticked rows than this are not handed back in an address. */
const MAX_TICKED = 100;

export const NOTHING_SELECTED: Flash = { type: "info", message: "Nothing was selected." };

interface SelectionForm {
  readonly get: (name: string) => unknown;
  readonly getAll: (name: string) => readonly unknown[];
}

/**
 * The items a form of a library list is about: the ticked ones, or everything
 * its filter and search match now, when it asks for all of it; the ticked ids are
 * then not read. Null when the filter is not one the list has, which must not
 * widen to the whole library.
 */
export function selectedItems(
  { db, settings, library }: Pick<ModuleContext, "db" | "settings" | "library">,
  module: LibraryModule,
  form: SelectionForm,
): readonly ItemRow[] | null {
  if (form.get("match") !== "all") {
    return [...new Set(form.getAll("ids"))].flatMap((id) => {
      const item = library.findItemById(Number(id));
      return item?.module === module ? item : [];
    });
  }
  const posted = formValue(form, "filter");
  const filter = libraryFilter(posted);
  if (posted !== filter) {
    return null;
  }
  const query = formValue(form, "query");
  return listLibrary(db, settings, { module, filter, query, limit: Number.MAX_SAFE_INTEGER, offset: 0 }).items;
}

/** The fields that say which page of the list a form was on. */
export function listFields(form: Pick<SelectionForm, "get">): readonly (readonly [string, string])[] {
  return ["filter", "query", "offset"].flatMap((name) => {
    const value = formValue(form, name);
    return value === null ? [] : [[name, value] as const];
  });
}

/** The list as it was, with these items ticked. */
export function listHref(
  module: LibraryModule,
  form: Pick<SelectionForm, "get">,
  ticked: readonly number[] = [],
): string {
  const { basePath } = libraryFor(module);
  const view = new URLSearchParams();
  for (const [name, value] of [...listFields(form), ...ticked.map((id) => ["selected", String(id)] as const)]) {
    view.append(name, value);
  }
  return view.size === 0 ? basePath : `${basePath}?${view.toString()}`;
}

/** The list as it was, with the selection ticked again unless it was everything or too long for an address. */
export function tickedHref(
  module: LibraryModule,
  form: Pick<SelectionForm, "get">,
  items: readonly Pick<ItemRow, "id">[],
): string {
  const isTicked = form.get("match") !== "all" && items.length <= MAX_TICKED;
  return listHref(module, form, isTicked ? items.map(({ id }) => id) : []);
}

/** The items a page named, as it named them; what matched the list may have changed since. */
export function namedIds(form: Pick<SelectionForm, "get">): readonly number[] {
  const ids = (formValue(form, "items") ?? "").split(",").map(Number);
  return [...new Set(ids)].filter((id) => Number.isSafeInteger(id) && id > 0);
}
