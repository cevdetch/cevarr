import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { AUDIOBOOK_EXTENSIONS } from "../import/books/audiobook";
import { EBOOK_EXTENSIONS } from "../import/books/ebook";
import { VIDEOS } from "../library/scan/files";
import type { ClientItem } from "./client";
import { libraryUses } from "./imported-files";
import { plainName } from "./sabnzbd-jobs";
import type { DownloadRepository, DownloadRow } from "./types";

/** A PDF is mostly a booklet. */
function isBookOrAudio(file: string): boolean {
  const extension = path.extname(file).slice(1).toLowerCase();
  return extension !== "pdf" && (AUDIOBOOK_EXTENSIONS.has(extension) || EBOOK_EXTENSIONS.has(extension));
}

/** Whether a file is something to import, by its path from the folder that holds the job. */
function isMedia(file: string): boolean {
  return VIDEOS.isWanted(file) ? !VIDEOS.isExtra(file) : isBookOrAudio(file);
}

function holdsMedia(source: string): boolean {
  if (!statSync(source).isDirectory()) {
    return isMedia(path.basename(source));
  }
  const files = readdirSync(source, { recursive: true, encoding: "utf8" });
  return files.some((file) => isMedia(path.join(path.basename(source), file)));
}

/**
 * Deletes what is left of an imported usenet job, which nothing seeds. Kept when
 * the library uses it or when it holds something that was not imported.
 */
export function clearImportedJob(
  db: Database,
  job: { readonly itemId: number; readonly source: string; readonly files: readonly string[] },
): "cleared" | "kept" {
  const { source } = job;
  if (!existsSync(source)) {
    return "cleared";
  }
  if (libraryUses(db, job) || holdsMedia(source)) {
    return "kept";
  }
  rmSync(source, { recursive: true, force: true });
  return "cleared";
}

/** The job a download became when it was retried in the client, which gives it a new id. */
export function retriedJob(
  downloads: Pick<DownloadRepository, "findDownloadByClientId">,
  { releaseTitle }: Pick<DownloadRow, "releaseTitle">,
  jobs: readonly ClientItem[],
): ClientItem | undefined {
  const wanted = plainName(releaseTitle);
  return jobs.find(({ id, name }) => plainName(name) === wanted && downloads.findDownloadByClientId(id) === null);
}
