import type { JobHandlerDeps } from "../modules";
import { createDownloadRepository } from "./repository";
import { searchAgain } from "./search-again";
import { isAutomaticRemoval } from "./stall-clock";

const DAY_MS = 24 * 60 * 60 * 1000;
/** How often a day another release is looked for on its own, for one item. */
const SEARCHES_A_DAY = 3;

/**
 * Searches for another release for each download that Cevarr removed on its own. One
 * that is replaced leaves the queue; the others stay there as failed.
 */
export async function searchAfterRemoval(context: JobHandlerDeps, removed: readonly number[]): Promise<void> {
  const downloads = createDownloadRepository(context.db);
  const since = new Date(Date.now() - DAY_MS).toISOString();
  const rows = removed.flatMap((id) => downloads.findDownload(id) ?? []);
  for (const [itemId, ended] of Map.groupBy(rows, (row) => row.itemId)) {
    if (itemId === null) {
      continue;
    }
    const today = downloads
      .listHistory({ itemId, eventType: "failure" })
      .filter(({ createdAt, data }) => createdAt >= since && isAutomaticRemoval(data.reason)).length;
    const left = Math.max(0, SEARCHES_A_DAY - (today - ended.length));
    for (const download of ended.slice(0, left)) {
      // eslint-disable-next-line eslint/no-await-in-loop -- a second search for the same item would be refused
      const { grabbed, message } = await searchAgain({ ...context, downloads }, context, download);
      context.logger.info("searched after a removed download", { downloadId: download.id, result: message });
      if (grabbed === null) {
        continue;
      }
      const { episodeId, releaseTitle } = download;
      downloads.createHistory({
        itemId,
        episodeId,
        eventType: "retry",
        data: { previous: releaseTitle, next: grabbed },
      });
      if (downloads.findDownload(download.id)?.status === "failed") {
        downloads.updateDownload(download.id, { status: "deleted", error: `Replaced by ${grabbed}` });
      }
    }
  }
  for (const { id } of rows) {
    if (downloads.findDownload(id)?.status === "failed") {
      context.publish?.("download.failed", { downloadId: id });
    }
  }
}
