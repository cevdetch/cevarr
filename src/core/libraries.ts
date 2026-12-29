/**
 * What differs between the library modules, as data. Imports nothing, so any
 * file can depend on it without creating a cycle.
 */

export type LibraryItemType = "movie" | "series" | "album" | "ebook" | "audiobook";

/** Whether an item is downloaded as one thing, or episode by episode. */
export type WantedAs = "item" | "episodes";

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
  /** Heading of the number of items on the dashboard. */
  readonly countLabel: string;
  /** What is counted as wanted. */
  readonly wantedNoun: string;
  readonly addLabel: string;
  /** What the two halves of a quality are called. */
  readonly qualityLabels: { readonly resolution: string; readonly source: string };
  /** "text" is read, "speech" is a read-aloud book; "audio" is music. */
  readonly media: "video" | "audio" | "text" | "speech";
  readonly wantedAs: WantedAs;
  /**
   * Torznab categories a search asks for. Jackett leaves out the sites that have none
   * of them. All include 8000, "Other": many sites file part of their releases there.
   */
  readonly searchCategories: readonly string[];
  readonly basePath: string;
  readonly downloadCategory: string;
  readonly downloadCategoryLabel: string;
  readonly downloadCategoryEnv: string;
  readonly namingTemplate: string;
  readonly defaultQualityProfile: LibraryQualityProfile;
}

const movies: LibraryDefinition = Object.freeze({
  itemType: "movie",
  noun: "movie",
  pluralNoun: "movies",
  shortLabel: "Movie",
  longLabel: "Movies",
  countLabel: "Movies",
  wantedNoun: "movies",
  addLabel: "Add a movie",
  qualityLabels: { resolution: "Resolution", source: "Source" },
  media: "video",
  wantedAs: "item",
  // 5070: animated films are often filed under anime, which is a kind of TV.
  searchCategories: ["2000", "5070", "8000"],
  basePath: "/movies",
  downloadCategory: "movies",
  downloadCategoryLabel: "Movie category",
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
  countLabel: "Series",
  wantedNoun: "episodes",
  addLabel: "Add TV",
  qualityLabels: { resolution: "Resolution", source: "Source" },
  media: "video",
  wantedAs: "episodes",
  searchCategories: ["5000", "8000"],
  basePath: "/tv",
  downloadCategory: "tv",
  downloadCategoryLabel: "TV category",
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

const music: LibraryDefinition = Object.freeze({
  itemType: "album",
  noun: "album",
  pluralNoun: "albums",
  shortLabel: "Music",
  longLabel: "Music",
  countLabel: "Albums",
  wantedNoun: "albums",
  addLabel: "Add music",
  qualityLabels: { resolution: "Format", source: "Grade" },
  media: "audio",
  wantedAs: "item",
  searchCategories: ["3000", "8000"],
  basePath: "/music",
  downloadCategory: "music",
  downloadCategoryLabel: "Music category",
  downloadCategoryEnv: "CEVARR_DOWNLOAD_CLIENT_CATEGORY_MUSIC",
  namingTemplate: "{{artist}}/{{album}} ({{year}})/{{disc}}{{track:2}} - {{title}}.{{ext}}",
  defaultQualityProfile: {
    name: "Lossless, MP3 meanwhile",
    qualities: [
      { resolution: "FLAC", source: "16bit" },
      { resolution: "FLAC", source: "24bit" },
      { resolution: "MP3", source: "320" },
      { resolution: "MP3", source: "V0" },
    ],
    codecPreference: [],
    hdrPreference: [],
    languages: [],
    cutoff: 1,
    qualityDelays: [0, 0, 1440, 1440],
  },
});

const ebooks: LibraryDefinition = Object.freeze({
  itemType: "ebook",
  noun: "ebook",
  pluralNoun: "ebooks",
  shortLabel: "Ebook",
  longLabel: "Ebooks",
  countLabel: "Ebooks",
  wantedNoun: "ebooks",
  addLabel: "Add an ebook",
  qualityLabels: { resolution: "Format", source: "Kind" },
  media: "text",
  wantedAs: "item",
  // Indexers file ebooks and audiobooks under one another's categories.
  searchCategories: ["3030", "7000", "7020", "8000"],
  basePath: "/ebooks",
  // Downloads are mounted at /media, where /media/ebooks is the library itself.
  downloadCategory: "books-ebooks",
  downloadCategoryLabel: "Ebook category",
  downloadCategoryEnv: "CEVARR_DOWNLOAD_CLIENT_CATEGORY_EBOOKS",
  namingTemplate: "{{author}}/{{series}}/{{position}} - {{title}}/{{title}}.{{ext}}",
  defaultQualityProfile: {
    name: "Ebook Standard",
    qualities: [
      { resolution: "EPUB", source: "Ebook" },
      { resolution: "AZW3", source: "Ebook" },
      { resolution: "MOBI", source: "Ebook" },
      { resolution: "PDF", source: "Ebook" },
    ],
    codecPreference: [],
    hdrPreference: [],
    languages: [],
    cutoff: 2,
    qualityDelays: [0, 0, 0, 1440],
  },
});

const audiobooks: LibraryDefinition = Object.freeze({
  itemType: "audiobook",
  noun: "audiobook",
  pluralNoun: "audiobooks",
  shortLabel: "Audiobook",
  longLabel: "Audiobooks",
  countLabel: "Audiobooks",
  wantedNoun: "audiobooks",
  addLabel: "Add an audiobook",
  qualityLabels: { resolution: "Format", source: "Kind" },
  media: "speech",
  wantedAs: "item",
  // Indexers file ebooks and audiobooks under one another's categories.
  searchCategories: ["3030", "7000", "7020", "8000"],
  basePath: "/audiobooks",
  // Downloads are mounted at /media, where /media/audiobooks is the library itself.
  downloadCategory: "books-audio",
  downloadCategoryLabel: "Audiobook category",
  downloadCategoryEnv: "CEVARR_DOWNLOAD_CLIENT_CATEGORY_AUDIOBOOKS",
  namingTemplate: "{{author}}/{{series}}/{{position}} - {{title}}/{{title}}.{{ext}}",
  defaultQualityProfile: {
    name: "Audiobook Standard",
    qualities: [
      { resolution: "M4B", source: "Audiobook" },
      { resolution: "MP3", source: "Audiobook" },
      { resolution: "Unstated", source: "Audiobook" },
    ],
    codecPreference: [],
    hdrPreference: [],
    languages: [],
    cutoff: 2,
    qualityDelays: [0, 0, 0],
  },
});

export const LIBRARIES = Object.freeze({ movies, tv, music, ebooks, audiobooks });

export type LibraryModule = keyof typeof LIBRARIES;

export function isLibraryModule(value: unknown): value is LibraryModule {
  return typeof value === "string" && Object.hasOwn(LIBRARIES, value);
}

/** Every library module, movies first. */
export const LIBRARY_MODULES: readonly LibraryModule[] = Object.keys(LIBRARIES).filter(
  (key): key is LibraryModule => isLibraryModule(key),
);

/** Every library module in navigation order. */
export const NAV_ORDER_MODULES: readonly LibraryModule[] = [
  "tv",
  "movies",
  "music",
  "ebooks",
  "audiobooks",
];

/** The library modules whose files are videos, in navigation order. */
export const VIDEO_MODULES: readonly LibraryModule[] = NAV_ORDER_MODULES.filter(
  (module) => LIBRARIES[module].media === "video",
);

export function libraryFor(module: LibraryModule): LibraryDefinition {
  return LIBRARIES[module];
}

/** The id of the module that owns the library; books have two. */
export function owningModule(library: LibraryModule): string {
  const { media } = LIBRARIES[library];
  return media === "text" || media === "speech" ? "books" : library;
}

/** The form field that holds a library's download category. */
export function categoryField(module: LibraryModule): string {
  return `category${module.charAt(0).toUpperCase()}${module.slice(1)}`;
}

export function moduleForItemType(itemType: LibraryItemType): LibraryModule {
  const module = LIBRARY_MODULES.find((key) => LIBRARIES[key].itemType === itemType);
  if (module === undefined) {
    throw new Error(`No library holds ${itemType} items`);
  }
  return module;
}

/** The libraries these modules own, in navigation order. */
export function activeLibraries(
  manifests: readonly { readonly libraries?: readonly LibraryDefinition[] }[],
): readonly LibraryModule[] {
  const owned = new Set(
    manifests.flatMap(({ libraries }) =>
      (libraries ?? []).map((library) => moduleForItemType(library.itemType)),
    ),
  );
  return NAV_ORDER_MODULES.filter((module) => owned.has(module));
}
