import { unlink } from "node:fs/promises";
import type { Logger } from "../../core/logging";
import { fileHash } from "./files";
import type { SubtitleFileRow, SubtitleRepository } from "./repository";

export interface OwnFileDependencies {
  readonly repository: SubtitleRepository;
  readonly logger: Logger;
}

/** "changed" files were edited or replaced since Cevarr wrote them, and stay. */
export type RemovalOutcome = "removed" | "missing" | "changed";

/**
 * Removes a file Cevarr wrote if it is still as written, and forgets it in
 * every case.
 */
export async function removeOwnFile(
  dependencies: OwnFileDependencies,
  row: SubtitleFileRow,
): Promise<RemovalOutcome> {
  const hash = await fileHash(row.path);
  let outcome: RemovalOutcome = "missing";
  if (hash === row.sha256) {
    await unlink(row.path);
    outcome = "removed";
  } else if (hash !== null) {
    outcome = "changed";
  }
  dependencies.repository.deleteSubtitleFile(row.id);
  return outcome;
}

/** Removes the subtitles of a video that went away; returns the files removed. */
export async function removeSubtitlesOf(
  dependencies: OwnFileDependencies,
  options: {
    readonly videoPath: string;
    readonly itemId: number;
    /** Only those written up to this time, when the path holds a new video. */
    readonly writtenBy?: string;
  },
): Promise<readonly string[]> {
  const { repository, logger } = dependencies;
  const removed: string[] = [];
  const rows = repository
    .findSubtitleFiles(options.videoPath)
    .filter((row) => options.writtenBy === undefined || row.createdAt <= options.writtenBy);
  for (const row of rows) {
    try {
      // eslint-disable-next-line eslint/no-await-in-loop -- a video has few subtitles
      if ((await removeOwnFile(dependencies, row)) === "removed") {
        removed.push(row.path);
        repository.addHistory({
          itemId: options.itemId,
          mediaFileId: null,
          event: "removed",
          language: row.language,
          variant: row.variant,
          releaseName: row.releaseName,
          provider: row.provider,
          providerFileId: row.providerFileId,
        });
      }
    } catch (error) {
      logger.error("subtitle could not be removed", { path: row.path, error });
    }
  }
  return removed;
}
