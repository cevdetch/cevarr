import { activeLibraries } from "../libraries";
import type { LibraryModule } from "../libraries";
import type { ModuleContext, ModuleManifest } from "../modules";
import type { RequestSource, RequestSources } from "./types";

export function createRequestSources(modules: readonly ModuleManifest[], context: ModuleContext): RequestSources {
  return new Map(
    activeLibraries(modules).flatMap((library): (readonly [LibraryModule, RequestSource])[] => {
      const owner = modules.find(({ libraries }) => libraries?.some(({ id }) => id === library) === true);
      const source = owner?.requests?.(context, library);
      return source === undefined ? [] : [[library, source]];
    }),
  );
}
