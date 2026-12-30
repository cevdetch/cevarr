import { libraryFor } from "../core/libraries";
import type { LibraryModule } from "../core/libraries";
import { libraryFilter, listLibrary } from "../core/library/listing";
import type { ItemRow } from "../core/library/repository";
import type { ModuleContext } from "../core/modules";
import { formValue } from "./routes/responses";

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
