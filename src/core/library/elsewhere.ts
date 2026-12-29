import type { LibraryModule } from "../libraries";
import { isLibraryModule, libraryFor } from "../libraries";
import type { ItemRow, LibraryRepository } from "./repository";

/** The item that has this TMDB number in another library. An item is in one library only. */
export function itemElsewhere(
  library: Pick<LibraryRepository, "findItemByProvider">,
  module: LibraryModule,
  tmdbId: string,
): ItemRow | null {
  const item = library.findItemByProvider("tmdb", tmdbId);
  return item === null || item.module === module ? null : item;
}

/** Why a title cannot be added while that item is there. */
export function elsewhereReason(item: ItemRow, type: "movie" | "series"): string {
  const place = isLibraryModule(item.module) ? libraryFor(item.module).longLabel : item.module;
  // TMDB numbers movies and series apart, so both can have the same number.
  return item.type === type
    ? `"${item.title}" is already in ${place}, and a ${type} can be in one library only.`
    : `"${item.title}" in ${place} has the same TMDB number, and Cevarr cannot hold both.`;
}
