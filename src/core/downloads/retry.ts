import type { IndexerRegistry } from "../indexers/registry";
import type { ItemRow } from "../library/repository";
import type { GrabDecision } from "../releases/grab-decision";
import { isLibraryModule, libraryFor } from "../libraries";

export interface NextRelease {
  readonly title: string;
  readonly link: string;
  readonly indexerId: number | null;
}

export interface FindNextReleaseOptions {
  readonly indexers: IndexerRegistry;
  readonly grabDecision: GrabDecision;
  readonly item: ItemRow;
  readonly currentTitle: string;
  readonly excludeTitles: ReadonlySet<string>;
}

export async function findNextRelease(
  options: FindNextReleaseOptions,
): Promise<NextRelease | null> {
  const { indexers, grabDecision, item, currentTitle, excludeTitles } = options;
  if (!isLibraryModule(item.module)) {
    return null;
  }

  const query =
    libraryFor(item.module).wantedAs === "item" && item.year !== null
      ? `${item.title} ${String(item.year)}`
      : item.title;

  const found = await indexers.search({ query, mediaType: item.module });
  const best = grabDecision.replacement(item.id, { currentTitle, releases: found, excludeTitles });
  if (best === null) {
    return null;
  }
  return {
    title: best.title,
    link: best.link ?? "",
    indexerId: indexers.enabled().find((row) => row.name === best.indexer)?.id ?? null,
  };
}
