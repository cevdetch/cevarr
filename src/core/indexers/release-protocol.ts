import type { IndexerProtocol, IndexerRow, Release } from "./types";

export function releaseProtocol({ protocol = "torrent" }: Pick<Release, "protocol">): IndexerProtocol {
  return protocol;
}

/** The indexer of a release. One with torrents and one with usenet posts can share a name. */
export function indexerOf(
  rows: readonly IndexerRow[],
  release: Pick<Release, "indexer" | "protocol">,
): IndexerRow | undefined {
  const wanted = releaseProtocol(release);
  return rows.find(({ name, protocol }) => name === release.indexer && protocol === wanted);
}
