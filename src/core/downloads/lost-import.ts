import { infoHashFromLink } from "./qbittorrent";
import type { DownloadRepository, DownloadRow } from "./types";
import { isTaken } from "./undo-rule";

/** Releases that were imported and whose files have been deleted since. */

type Downloads = Pick<DownloadRepository, "findDownloadByClientId" | "listDownloadsByItem" | "lostImports">;

export interface ReleaseOfItem {
  readonly itemId: number;
  readonly releaseTitle: string;
  readonly link: string;
}

function isLost(downloads: Downloads, row: DownloadRow): boolean {
  return row.status === "imported" && row.itemId !== null && downloads.lostImports(row.itemId).has(row.id);
}

/** Whether a download stands in the way of grabbing its release again. */
export function isHeld(downloads: Downloads, row: DownloadRow | null): boolean {
  return row !== null && isTaken(row) && !isLost(downloads, row);
}

/** The newest download of the item that brought this release and lost its files. */
export function lostImportOf(downloads: Downloads, { itemId, releaseTitle, link }: ReleaseOfItem): DownloadRow | null {
  const hash = infoHashFromLink(link)?.toLowerCase();
  const lost = downloads.lostImports(itemId);
  return (
    downloads
      .listDownloadsByItem(itemId)
      .find((row) => lost.has(row.id) && (row.releaseTitle === releaseTitle || row.clientId.toLowerCase() === hash)) ??
    null
  );
}
