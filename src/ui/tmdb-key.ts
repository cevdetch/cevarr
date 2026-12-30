import { libraryFor } from "../core/libraries";
import type { LibraryModule } from "../core/libraries";
import type { MetadataProvider } from "../core/metadata/types";
import type { SettingsService } from "../core/settings";

export type TmdbKeyState = "missing" | "refused" | "accepted" | "unused";

/** How the saved TMDB key does; null when no active library asks TMDB. */
export function tmdbKeyState(
  { settings, metadata }: { readonly settings: SettingsService; readonly metadata: MetadataProvider },
  activeModules: readonly LibraryModule[],
): TmdbKeyState | null {
  if (!activeModules.some((module) => libraryFor(module).media === "video")) {
    return null;
  }
  return (settings.getSecret("metadata.tmdbApiKey") ?? "") === "" ? "missing" : (metadata.keyState?.() ?? "unused");
}

export const TMDB_REFUSED = "TMDB refuses the saved key, so no new titles or details can be fetched.";
