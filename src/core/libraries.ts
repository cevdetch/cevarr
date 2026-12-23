/**
 * What differs between the library modules, as data. Imports nothing, so any
 * file can depend on it without creating a cycle.
 */

export type LibraryItemType = "movie" | "series";

export interface LibraryQualityProfile {
  readonly name: string;
  readonly qualities: readonly { readonly resolution: string; readonly source: string }[];
  readonly codecPreference: readonly string[];
  readonly hdrPreference: readonly string[];
  readonly languages: readonly string[];
  readonly cutoff: number;
  readonly qualityDelays: readonly number[];
}

export interface LibraryDefinition {
  readonly itemType: LibraryItemType;
  readonly noun: string;
  readonly pluralNoun: string;
  readonly shortLabel: string;
  readonly longLabel: string;
  readonly basePath: string;
  readonly downloadCategory: string;
  readonly downloadCategoryEnv: string;
  readonly namingTemplate: string;
  readonly defaultQualityProfile: LibraryQualityProfile;
}

const movies: LibraryDefinition = Object.freeze({
  itemType: "movie",
  noun: "movie",
  pluralNoun: "movies",
  shortLabel: "Film",
  longLabel: "Movies",
  basePath: "/movies",
  downloadCategory: "movies",
  downloadCategoryEnv: "CEVARR_DOWNLOAD_CLIENT_CATEGORY_MOVIES",
  namingTemplate: "{{title}} ({{year}})/{{title}} ({{year}}) - {{quality}}.{{ext}}",
  defaultQualityProfile: {
    name: "Movie Standard",
    qualities: [
      { resolution: "2160p", source: "BluRay" },
      { resolution: "2160p", source: "WEB-DL" },
      { resolution: "1080p", source: "BluRay" },
      { resolution: "1080p", source: "WEB-DL" },
    ],
    codecPreference: ["HEVC", "H.264"],
    hdrPreference: ["Dolby Vision", "HDR10+", "HDR10", "HDR"],
    languages: [],
    cutoff: 3,
    qualityDelays: [0, 0, 0, 0],
  },
});

const tv: LibraryDefinition = Object.freeze({
  itemType: "series",
  noun: "series",
  pluralNoun: "series",
  shortLabel: "TV",
  longLabel: "TV",
  basePath: "/tv",
  downloadCategory: "tv",
  downloadCategoryEnv: "CEVARR_DOWNLOAD_CLIENT_CATEGORY_TV",
  namingTemplate:
    "{{series}}/Season {{seasonNumber}}/{{series}} - S{{seasonNumber:2}}E{{episodeNumber:2}} - {{episodeTitle}}.{{ext}}",
  defaultQualityProfile: {
    name: "TV Standard",
    qualities: [
      { resolution: "1080p", source: "BluRay" },
      { resolution: "1080p", source: "WEB-DL" },
      { resolution: "720p", source: "BluRay" },
      { resolution: "720p", source: "WEB-DL" },
    ],
    codecPreference: ["HEVC", "H.264"],
    hdrPreference: ["Dolby Vision", "HDR10", "HDR"],
    languages: [],
    cutoff: 1,
    qualityDelays: [0, 0, 0, 0],
  },
});

export const LIBRARIES = Object.freeze({ movies, tv });

export type LibraryModule = keyof typeof LIBRARIES;

export function isLibraryModule(value: unknown): value is LibraryModule {
  return typeof value === "string" && Object.hasOwn(LIBRARIES, value);
}

/** Every library module, movies first. */
export const LIBRARY_MODULES: readonly LibraryModule[] = Object.keys(LIBRARIES).filter(
  (key): key is LibraryModule => isLibraryModule(key),
);

/** Every library module in navigation order, TV first. */
export const NAV_ORDER_MODULES: readonly LibraryModule[] = LIBRARY_MODULES.toReversed();

export function libraryFor(module: LibraryModule): LibraryDefinition {
  return LIBRARIES[module];
}

export function moduleForItemType(itemType: LibraryItemType): LibraryModule {
  return itemType === "movie" ? "movies" : "tv";
}
