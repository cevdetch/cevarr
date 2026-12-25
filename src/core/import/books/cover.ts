import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { DownloadFile } from "./collect";

/** Finds a cover among the files of a download, for a book whose source has none. */

const MOST_BYTES = 5 * 1024 * 1024;
const NAMED = /^(?:cover|folder)\.(?:jpe?g|png)$/iu;
const IMAGE = /^(?:jpe?g|png)$/u;

/** The extension the content calls for, or null when it is no image. */
function imageType(file: string): "jpg" | "png" | null {
  const head = Buffer.alloc(4);
  const descriptor = openSync(file, "r");
  try {
    readSync(descriptor, head, 0, head.length, 0);
  } finally {
    closeSync(descriptor);
  }
  const hex = head.toString("hex");
  if (hex.startsWith("ffd8ff")) {
    return "jpg";
  }
  return hex === "89504e47" ? "png" : null;
}

export interface CoverFile {
  readonly path: string;
  readonly extension: string;
}

/** A file named like a cover, or the only image there is. */
export function downloadCover(files: readonly DownloadFile[]): CoverFile | null {
  const images = files.filter((file) => !file.hidden && IMAGE.test(file.extension));
  const named = images.find((file) => NAMED.test(file.name));
  const found = named ?? (images.length === 1 ? images[0] : undefined);
  if (found === undefined || statSync(found.path).size > MOST_BYTES) {
    return null;
  }
  const extension = imageType(found.path);
  return extension === null ? null : { path: found.path, extension };
}
