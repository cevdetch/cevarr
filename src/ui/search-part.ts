import type { Database } from "bun:sqlite";
import { isLibraryModule, libraryFor } from "../core/libraries";
import type { ItemRow } from "../core/library/repository";
import { createVersionsRepository } from "../core/library/versions";
import type { ItemVersion } from "../core/library/versions";
import type { SearchScope } from "./library-views";

/** What the version field says for the item's own version, where nothing said means all of them. */
export const OWN_VERSION = "main";

/**
 * The part of an item named by the address or the grab form: undefined for the
 * whole item, null when what it names is not part of the item.
 */
export type SearchScopeResolver = (
  item: ItemRow,
  field: (name: string) => string | null,
) => SearchScope | null | undefined;

/** What a search is for. */
export interface SearchPart {
  readonly scope: SearchScope | undefined;
  /** Null for the item's own version. */
  readonly version: ItemVersion | null;
}

/** A further version of the item; null for its own, undefined when the item has no such version. */
export function versionOfItem(
  db: Database,
  { id: itemId, module }: Pick<ItemRow, "id" | "module">,
  named: string | null,
): ItemVersion | null | undefined {
  if (named === null || named === OWN_VERSION) {
    return null;
  }
  const version =
    isLibraryModule(module) && libraryFor(module).keepsVersions
      ? createVersionsRepository(db).byId(Number(named))
      : null;
  return version?.itemId === itemId ? version : undefined;
}

/** Null when the fields name something that is not part of the item. */
export function searchPart(
  { db, scopeOf }: { readonly db: Database; readonly scopeOf: SearchScopeResolver | undefined },
  item: ItemRow,
  field: (name: string) => string | null,
): SearchPart | null {
  const scope = scopeOf?.(item, field);
  const version = versionOfItem(db, item, field("version"));
  return scope === null || version === undefined ? null : { scope, version };
}
