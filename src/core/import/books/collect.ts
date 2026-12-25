import { lstat, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { ImportWaitsError } from "../audio/album";

/** More than any book is made of. */
const MOST_FILES = 5000;

export interface DownloadFile {
  readonly path: string;
  /** From the download folder, with "/" between the parts. */
  readonly relativePath: string;
  readonly name: string;
  /** In lower case, without the dot. */
  readonly extension: string;
  readonly size: number;
  /** The file or a folder above it starts with a dot. */
  readonly hidden: boolean;
}

export const naturalOrder = new Intl.Collator("en", { numeric: true });

function described(file: string, relativePath: string, size: number): DownloadFile {
  return {
    path: file,
    relativePath,
    name: path.basename(file),
    extension: path.extname(file).slice(1).toLowerCase(),
    size,
    hidden: relativePath.split("/").some((part) => part.startsWith(".")),
  };
}

/** Every file of a download, in natural order. Symlinks are not followed. */
export async function collectFiles(sourcePath: string): Promise<readonly DownloadFile[]> {
  const root = await stat(sourcePath);
  if (root.isFile()) {
    return [described(sourcePath, path.basename(sourcePath), root.size)];
  }
  const files: DownloadFile[] = [];
  const folders = [""];
  for (const folder of folders) {
    // eslint-disable-next-line no-await-in-loop -- the folders found join the list
    for (const name of await readdir(path.join(sourcePath, folder))) {
      const relativePath = folder === "" ? name : `${folder}/${name}`;
      const file = path.join(sourcePath, relativePath);
      // eslint-disable-next-line no-await-in-loop -- one look at a time is enough
      const found = await lstat(file);
      if (found.isDirectory()) {
        folders.push(relativePath);
      } else if (found.isFile()) {
        files.push(described(file, relativePath, found.size));
      }
      if (files.length + folders.length > MOST_FILES) {
        throw new ImportWaitsError(["The download has too many files to be one book."]);
      }
    }
  }
  return files.toSorted((left, right) =>
    naturalOrder.compare(left.relativePath, right.relativePath),
  );
}
