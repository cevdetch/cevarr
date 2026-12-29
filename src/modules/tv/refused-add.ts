import { isLibraryModule, itemPath, libraryFor } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import { elsewhereReason, itemElsewhere } from "../../core/library/elsewhere";
import type { TvDeps } from "../../core/modules";
import { hasModulePage } from "../../ui/layout";
import { errorPage } from "../../ui/routes/responses";

/** The refusal for a series that another library has; null when it can be added. */
export function refusedAdd(
  { library, settings }: Pick<TvDeps, "library" | "settings">,
  module: LibraryModule,
  providerId: string,
): Response | null {
  const item = itemElsewhere(library, module, providerId);
  if (item === null) {
    return null;
  }
  const addPath = `${libraryFor(module).basePath}/add`;
  const open = isLibraryModule(item.module) && hasModulePage(settings, libraryFor(item.module).basePath);
  return errorPage(
    { settings },
    "Series not added",
    elsewhereReason(item, "series"),
    409,
    open
      ? { href: itemPath(item.module, item.id), label: `Open ${item.title}` }
      : { href: addPath, label: "New search" },
    addPath,
  );
}
