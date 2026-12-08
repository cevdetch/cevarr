import type { ModuleManifest } from "../core/modules";
import { moviesModule } from "./movies/manifest";
import { tvModule } from "./tv/manifest";
import { downloadsModule } from "./downloads/manifest";

export const ALL_MODULES: readonly ModuleManifest[] = [tvModule, moviesModule, downloadsModule];
