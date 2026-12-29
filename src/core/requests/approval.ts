import type { Database } from "bun:sqlite";
import type { LibraryModule } from "../libraries";
import { createLibraryRepository } from "../library/repository";
import type { RootFolderRow } from "../library/repository";
import { usualProfileId } from "../library/scan/add";
import type { Logger } from "../logging";
import { createReleasesRepository } from "../releases/repository";
import type { OpenRequest, Requests } from "./requests";
import type { AddOutcome, RequestSources } from "./types";

/** Where titles of a library can go, with what is chosen until the admin says otherwise. */
export interface AddChoices {
  readonly folders: readonly RootFolderRow[];
  readonly profiles: readonly { readonly id: number; readonly name: string }[];
  readonly usualProfileId: number | null;
}

/** What the admin picked; the usual ones stand in for what is missing or gone. */
export interface Picked {
  readonly rootFolderId?: number;
  readonly qualityProfileId?: number;
}

export interface Approval {
  readonly choicesFor: (library: LibraryModule) => AddChoices;
  /** Adds the title to its library. The request stays open when that fails. */
  readonly approve: (request: OpenRequest, picked?: Picked) => Promise<AddOutcome>;
}

export function createApproval(options: {
  readonly db: Database;
  readonly logger: Logger;
  readonly sources: RequestSources;
  readonly requests: Requests;
}): Approval {
  const { db, logger, sources, requests } = options;
  const items = createLibraryRepository(db);
  const releases = createReleasesRepository(db);

  function choicesFor(library: LibraryModule): AddChoices {
    return {
      folders: items.findRootFolders(library),
      profiles: releases.listQualityProfilesByMediaType(library),
      usualProfileId: usualProfileId(releases, library),
    };
  }

  async function add({ library, providerId, title }: OpenRequest, picked: Picked): Promise<AddOutcome> {
    const { folders, profiles, usualProfileId: usual } = choicesFor(library);
    const folder = folders.find(({ id }) => id === picked.rootFolderId) ?? folders[0];
    const source = sources.get(library);
    if (folder === undefined || source === undefined) {
      return { ok: false, reason: "Its library has no root folder yet." };
    }
    const profile = profiles.find(({ id }) => id === picked.qualityProfileId);
    try {
      return await source.add(providerId, { rootFolderId: folder.id, qualityProfileId: profile?.id ?? usual });
    } catch (error) {
      logger.error("requested title not added", {
        library,
        title,
        error: error instanceof Error ? error.message : String(error),
      });
      return { ok: false, reason: "Its details could not be read. Try again later." };
    }
  }

  return {
    choicesFor,
    approve: async (request, picked = {}): Promise<AddOutcome> => {
      const outcome = await add(request, picked);
      if (outcome.ok) {
        requests.decide(request.id, null);
        logger.info("request approved", { library: request.library, title: request.title });
      }
      return outcome;
    },
  };
}
