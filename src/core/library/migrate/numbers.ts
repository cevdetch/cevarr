import { forEachLimited } from "../../limited";
import type { Logger } from "../../logging";
import { TmdbError } from "../../metadata/types";
import type { MetadataProvider } from "../../metadata/types";
import type { OldLibrary, OldTitle } from "./types";

const LOOKUPS = 4;

export interface NumberDeps {
  readonly metadata: Pick<MetadataProvider, "findById">;
  readonly logger: Logger;
}

async function withNumber({ metadata, logger }: NumberDeps, title: OldTitle, tvdbId: string): Promise<OldTitle> {
  try {
    const { id, type } = await metadata.findById("tvdb", tvdbId);
    return type === "series" ? { ...title, providerId: id } : title;
  } catch (error) {
    if (error instanceof TmdbError && error.status === 404) {
      return { ...title, leftOut: "TMDB does not know its TheTVDB number." };
    }
    logger.warn("series not looked up", { tvdbId, error: error instanceof Error ? error.message : String(error) });
    return { ...title, leftOut: "It has no TMDB number, and TMDB could not be asked for it. The log has the reason." };
  }
}

/** Finds the TMDB number of the titles that have only one of TheTVDB. */
export async function findNumbers(deps: NumberDeps, old: OldLibrary): Promise<OldLibrary> {
  const found = new Map<OldTitle, OldTitle>();
  await forEachLimited(old.titles, LOOKUPS, async (title) => {
    const { providerId, tvdbId, leftOut } = title;
    if (providerId === null && leftOut === undefined && typeof tvdbId === "string") {
      found.set(title, await withNumber(deps, title, tvdbId));
    }
  });
  return { ...old, titles: old.titles.map((title) => found.get(title) ?? title) };
}
