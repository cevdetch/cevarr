import type { Database } from "bun:sqlite";
import { readFileLanguages } from "../../import/file-languages";
import { libraryFor } from "../../libraries";
import type { LibraryModule } from "../../libraries";
import type { Logger } from "../../logging";
import type { ReleasesRepository } from "../../releases/repository";
import { elsewhereReason, itemElsewhere } from "../elsewhere";
import type { LibraryRepository } from "../repository";
import { hasDetails, placeFiles } from "./place-files";
import type { FilesToPlace } from "./place-files";
import { ScanMatchError } from "./scanner";

export interface TitleToAdd extends FilesToPlace {
  readonly module: LibraryModule;
  readonly providerId: string;
  readonly title: string;
  readonly rootFolderId: number | null;
  readonly monitor: boolean;
  /** For a new item; the usual one of the library when left out. */
  readonly qualityProfileId?: number;
}

export interface AddTitleDeps {
  readonly db: Database;
  readonly library: LibraryRepository;
  readonly releases: Pick<ReleasesRepository, "listQualityProfilesByMediaType" | "setItemQualityProfile">;
  readonly logger: Logger;
  /** Fetches the details of an item; without it the names of the files have to do. */
  readonly refreshItem?: (module: LibraryModule, itemId: number) => Promise<void>;
}

/** The profile a library starts its titles with. */
export function usualProfileId(
  releases: Pick<ReleasesRepository, "listQualityProfilesByMediaType">,
  module: LibraryModule,
): number | null {
  const profiles = releases.listQualityProfilesByMediaType(module);
  const { name } = libraryFor(module).defaultQualityProfile;
  return (profiles.find((entry) => entry.name === name) ?? profiles[0])?.id ?? null;
}

/** The item of this title, added when the library does not have it. */
function itemFor({ library, releases }: AddTitleDeps, wanted: TitleToAdd): number {
  const { module, type, providerId, title, year, rootFolderId, monitor, qualityProfileId } = wanted;
  const elsewhere = itemElsewhere(library, module, providerId);
  if (elsewhere !== null) {
    throw new ScanMatchError(elsewhereReason(elsewhere, type));
  }
  const known = library.findItemByProvider("tmdb", providerId, type);
  if (known !== null) {
    // It keeps its details and monitoring.
    if (known.rootFolderId === null && rootFolderId !== null) {
      library.updateItemRootFolder(known.id, rootFolderId);
    }
    library.touchItem(known.id);
    return known.id;
  }
  const { id } = library.upsertItem({
    module,
    type,
    title,
    sortTitle: title,
    year,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId,
    monitor,
    rootFolderId,
    folderPath: "",
  });
  const profileId = qualityProfileId ?? usualProfileId(releases, module);
  if (profileId !== null) {
    releases.setItemQualityProfile(id, profileId);
  }
  return id;
}

async function fetchDetails(deps: AddTitleDeps, module: LibraryModule, itemId: number): Promise<void> {
  const { library, logger, refreshItem } = deps;
  if (refreshItem === undefined || hasDetails(library, library.findItemById(itemId))) {
    return;
  }
  try {
    await refreshItem(module, itemId);
  } catch (error) {
    // The files still count, and the daily refresh asks again.
    logger.warn("details not fetched for a scanned title", {
      item: itemId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Puts a title and its files in the library and returns the item. */
export async function addTitle(deps: AddTitleDeps, title: TitleToAdd): Promise<number> {
  const itemId = itemFor(deps, title);
  await fetchDetails(deps, title.module, itemId);
  placeFiles(deps, itemId, title);
  await readFileLanguages(deps.db, itemId);
  return itemId;
}
