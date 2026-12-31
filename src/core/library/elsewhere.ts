import type { LibraryModule } from "../libraries";
import { isLibraryModule, libraryFor, VIDEO_MODULES } from "../libraries";
import type { ItemRow, LibraryRepository } from "./repository";

const VIDEO_ITEM_TYPES = [...new Set(VIDEO_MODULES.map((id) => libraryFor(id).itemType))];

/** The item that has this TMDB number in another library. An item is in one library only. */
export function itemElsewhere(
  library: Pick<LibraryRepository, "findItemByProvider">,
  module: LibraryModule,
  tmdbId: string,
): ItemRow | null {
  const { itemType } = libraryFor(module);
  const sameType = library.findItemByProvider("tmdb", tmdbId, itemType);
  if (sameType !== null) {
    return sameType.module === module ? null : sameType;
  }
  // Until the items table includes type in its unique key, another video type also clashes.
  for (const otherType of VIDEO_ITEM_TYPES) {
    if (otherType === itemType) {
      continue;
    }
    const clash = library.findItemByProvider("tmdb", tmdbId, otherType);
    if (clash !== null) {
      return clash;
    }
  }
  return null;
}

/** Why a title cannot be added while that item is there. */
export function elsewhereReason(item: ItemRow, type: "movie" | "series"): string {
  const place = isLibraryModule(item.module) ? libraryFor(item.module).longLabel : item.module;
  // TMDB numbers movies and series apart, so both can have the same number.
  return item.type === type
    ? `"${item.title}" is already in ${place}, and a ${type} can be in one library only.`
    : `"${item.title}" in ${place} has the same TMDB number, and Cevarr cannot hold both.`;
}
