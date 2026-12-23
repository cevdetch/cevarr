import type { ModuleManifest } from "../core/modules";
import { moviesModule } from "./movies/manifest";
import { subtitlesModule } from "./subtitles";
import { tvModule } from "./tv/manifest";

export const ALL_MODULES: readonly ModuleManifest[] = [tvModule, moviesModule, subtitlesModule];
