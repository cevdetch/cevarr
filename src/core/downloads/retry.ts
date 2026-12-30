import type { IndexerRegistry } from "../indexers/registry";
import { indexerOf } from "../indexers/release-protocol";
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
  readonly versionId: number | null;
  readonly excludeTitles: ReadonlySet<string>;
}

export async function findNextRelease(options: FindNextReleaseOptions): Promise<NextRelease | null> {
  const { indexers, grabDecision, item, currentTitle, versionId, excludeTitles } = options;
  if (!isLibraryModule(item.module)) {
    return null;
  }

  const mediaType = item.module;
  const queries =
    libraryFor(mediaType).wantedAs === "item" ? grabDecision.queries(item) : grabDecision.queries(item, "");
  const found = await Promise.all(
    queries.map(async (query) => {
      const releases = await indexers.search({ query, mediaType });
      return releases;
    }),
  );
  const best = grabDecision.replacement(item.id, {
    currentTitle,
    versionId,
    releases: found.flat(),
    excludeTitles,
  });
  if (best === null) {
    return null;
  }
  return {
    title: best.title,
    link: best.link ?? "",
    indexerId: indexerOf(indexers.enabled(), best)?.id ?? null,
  };
}
