import { isLibraryModule, itemPath, libraryFor } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import { elsewhereReason, itemElsewhere } from "../../core/library/elsewhere";
import type { ModuleContext } from "../../core/modules";
import { hasModulePage } from "../layout";
import { errorPage } from "./responses";

/** The refusal for a movie or series whose TMDB number another library has; null when it can be added. */
export function refusedAdd(
  { library, settings }: Pick<ModuleContext, "library" | "settings">,
  module: LibraryModule,
  providerId: string,
): Response | null {
  const item = itemElsewhere(library, module, providerId);
  if (item === null) {
    return null;
  }
  const { basePath, itemType } = libraryFor(module);
  const type = itemType === "movie" ? "movie" : "series";
  const addPath = `${basePath}/add`;
  const open = isLibraryModule(item.module) && hasModulePage(settings, libraryFor(item.module).basePath);
  return errorPage(
    { settings },
    type === "movie" ? "Movie not added" : "Series not added",
    elsewhereReason(item, type),
    409,
    open
      ? { href: itemPath(item.module, item.id), label: `Open ${item.title}` }
      : { href: addPath, label: "New search" },
    addPath,
  );
}
