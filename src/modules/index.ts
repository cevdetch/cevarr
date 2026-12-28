import type { ModuleManifest } from "../core/modules";
import { booksModule } from "./books/manifest";
import { moviesModule } from "./movies/manifest";
import { musicModule } from "./music/manifest";
import { subtitlesModule } from "./subtitles";
import { tvModule } from "./tv/manifest";

export const ALL_MODULES: readonly ModuleManifest[] = [
  tvModule,
  moviesModule,
  musicModule,
  booksModule,
  subtitlesModule,
];
