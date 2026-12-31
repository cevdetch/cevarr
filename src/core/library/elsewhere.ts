import type { LibraryModule } from "../libraries";
import { isLibraryModule, libraryFor } from "../libraries";
import type { ItemRow, LibraryRepository } from "./repository";

/** The item of the same type that has this TMDB number in another library. An item is in one library only. */
export function itemElsewhere(
  library: Pick<LibraryRepository, "findItemByProvider">,
  module: LibraryModule,
  tmdbId: string,
): ItemRow | null {
  const { itemType } = libraryFor(module);
  const item = library.findItemByProvider("tmdb", tmdbId, itemType);
  return item === null || item.module === module ? null : item;
}

/** Why a title cannot be added while that item is there. */
export function elsewhereReason(item: ItemRow, type: "movie" | "series"): string {
  const place = isLibraryModule(item.module) ? libraryFor(item.module).longLabel : item.module;
  return `"${item.title}" is already in ${place}, and a ${type} can be in one library only.`;
}
