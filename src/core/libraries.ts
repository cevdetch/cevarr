/**
 * What differs between the library modules, as data. Imports nothing, so any
 * file can depend on it without creating a cycle.
 */

export type LibraryItemType = "movie" | "series" | "album" | "ebook" | "audiobook";

/** The ids of the libraries. Several may hold the same type of item. */
export type LibraryModule = "movies" | "tv" | "anime" | "music" | "ebooks" | "audiobooks";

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
  readonly id: LibraryModule;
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
  /** A title can have further versions, such as one in 4K beside its own. */
  readonly keepsVersions: boolean;
  /** Releases may number episodes straight through, seasons aside. */
  readonly absoluteNumbers: boolean;
  /** Releases may go by the original title in Latin letters, whatever the profile asks for. */
  readonly originalTitles: boolean;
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
  id: "movies",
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
  keepsVersions: true,
  absoluteNumbers: false,
  originalTitles: false,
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

/** Media servers read this layout, whatever numbers a release uses. */
const SERIES_TEMPLATE =
  "{{series}}/Season {{seasonNumber}}/{{series}} - S{{seasonNumber:2}}E{{episodeNumber:2}} - {{episodeTitle}}.{{ext}}";

const tv: LibraryDefinition = Object.freeze({
  id: "tv",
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
  keepsVersions: true,
  absoluteNumbers: false,
  originalTitles: false,
  searchCategories: ["5000", "8000"],
  basePath: "/tv",
  downloadCategory: "tv",
  downloadCategoryLabel: "TV category",
  downloadCategoryEnv: "CEVARR_DOWNLOAD_CLIENT_CATEGORY_TV",
  namingTemplate: SERIES_TEMPLATE,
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

const anime: LibraryDefinition = Object.freeze({
  id: "anime",
  itemType: "series",
  noun: "series",
  pluralNoun: "series",
  shortLabel: "Anime",
  longLabel: "Anime",
  countLabel: "Anime",
  wantedNoun: "episodes",
  addLabel: "Add anime",
  qualityLabels: { resolution: "Resolution", source: "Source" },
  media: "video",
  wantedAs: "episodes",
  keepsVersions: true,
  absoluteNumbers: true,
  originalTitles: true,
  searchCategories: ["5070", "8000"],
  basePath: "/anime",
  downloadCategory: "anime",
  downloadCategoryLabel: "Anime category",
  downloadCategoryEnv: "CEVARR_DOWNLOAD_CLIENT_CATEGORY_ANIME",
  namingTemplate: SERIES_TEMPLATE,
  defaultQualityProfile: {
    name: "Anime Standard",
    // Many groups name only the resolution, so that is enough here, also for the cutoff.
    qualities: [
      { resolution: "1080p", source: "BluRay" },
      { resolution: "1080p", source: "WEB-DL" },
      { resolution: "1080p", source: "Unstated" },
      { resolution: "720p", source: "BluRay" },
      { resolution: "720p", source: "WEB-DL" },
      { resolution: "720p", source: "Unstated" },
    ],
    codecPreference: ["HEVC", "H.264"],
    hdrPreference: ["Dolby Vision", "HDR10", "HDR"],
    languages: [],
    cutoff: 2,
    qualityDelays: [0, 0, 0, 0, 0, 0],
  },
});

const music: LibraryDefinition = Object.freeze({
  id: "music",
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
  keepsVersions: false,
  absoluteNumbers: false,
  originalTitles: false,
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
  id: "ebooks",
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
  keepsVersions: false,
  absoluteNumbers: false,
  originalTitles: false,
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
  id: "audiobooks",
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
  keepsVersions: false,
  absoluteNumbers: false,
  originalTitles: false,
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

export const LIBRARIES: Readonly<Record<LibraryModule, LibraryDefinition>> = Object.freeze({
  movies,
  tv,
  anime,
  music,
  ebooks,
  audiobooks,
});

export function isLibraryModule(value: unknown): value is LibraryModule {
  return typeof value === "string" && Object.hasOwn(LIBRARIES, value);
}

const LIBRARY_ITEM_TYPES: ReadonlySet<string> = new Set(Object.values(LIBRARIES).map(({ itemType }) => itemType));

export function isLibraryItemType(value: unknown): value is LibraryItemType {
  return typeof value === "string" && LIBRARY_ITEM_TYPES.has(value);
}

/** Every library module, movies first. */
export const LIBRARY_MODULES: readonly LibraryModule[] = Object.keys(LIBRARIES).filter((key): key is LibraryModule =>
  isLibraryModule(key),
);

/** Every library module in navigation order. */
export const NAV_ORDER_MODULES: readonly LibraryModule[] = ["tv", "anime", "movies", "music", "ebooks", "audiobooks"];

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

/** Whether the items of a module are series, which have seasons and episodes. */
export function holdsSeries(module: string): boolean {
  return isLibraryModule(module) && LIBRARIES[module].itemType === "series";
}

/** The page of an item. */
export function itemPath(module: string, itemId: number): string {
  const basePath = isLibraryModule(module) ? LIBRARIES[module].basePath : `/${module}`;
  return `${basePath}/${String(itemId)}`;
}

/** The manual search for an item, or for the episode or version a download of it is for. */
export function manualSearchPath(
  module: string,
  part: { readonly itemId: number; readonly episodeId: number | null; readonly versionId?: number | null },
): string {
  const fields = new URLSearchParams();
  if (part.episodeId !== null) {
    fields.set("episode", String(part.episodeId));
  }
  if (typeof part.versionId === "number") {
    fields.set("version", String(part.versionId));
  }
  const query = fields.toString();
  return `${itemPath(module, part.itemId)}/search${query === "" ? "" : `?${query}`}`;
}

/** The libraries these modules own, in navigation order; all of them when the modules are not known. */
export function activeLibraries(
  manifests?: readonly { readonly libraries?: readonly LibraryDefinition[] }[],
): readonly LibraryModule[] {
  if (manifests === undefined) {
    return NAV_ORDER_MODULES;
  }
  const owned = new Set(manifests.flatMap(({ libraries }) => (libraries ?? []).map(({ id }) => id)));
  return NAV_ORDER_MODULES.filter((module) => owned.has(module));
}
