import type { LibraryModule } from "../libraries";
import type { ModuleContext, ModuleManifest } from "../modules";

/** Fetches the details of one item again, through the module that owns its library. */
export function createItemRefresh(
  modules: readonly ModuleManifest[],
  context: ModuleContext,
): (module: LibraryModule, itemId: number) => Promise<void> {
  return async (module, itemId) => {
    const owner = modules.find(({ libraries }) => libraries?.some(({ id }) => id === module) === true);
    await owner?.refreshItem?.(context, itemId);
  };
}
