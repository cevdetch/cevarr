import { readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

const VIDEO_EXTENSIONS = [".mkv", ".mp4", ".avi", ".mov", ".wmv", ".m4v", ".ts", ".mpg", ".mpeg"];

/** Names media servers give to what comes with a movie or an episode. */
const EXTRAS_FOLDER = /^(?:extras|featurettes|trailers|behind the scenes|deleted scenes|interviews|samples?)$/iu;
const EXTRA_NAME = /(?:^|-)(?:trailer|sample)$/iu;

export interface FoundFile {
  readonly path: string;
  /** Below the scanned folder. */
  readonly relativePath: string;
  readonly size: number;
}

export function isVideoFile(name: string): boolean {
  const lower = name.toLowerCase();
  return VIDEO_EXTENSIONS.some((extension) => lower.endsWith(extension));
}

function isExtra(relativePath: string): boolean {
  const { dir, name } = path.parse(relativePath);
  // The first folder is the title's own, which can have any name.
  const [, ...inside] = dir.split(path.sep);
  return EXTRA_NAME.test(name) || inside.some((folder) => EXTRAS_FOLDER.test(folder));
}

/** The size of a file, "folder" for a folder, or null for what cannot be read. */
async function look(target: string): Promise<number | "folder" | null> {
  try {
    const found = await stat(target);
    if (found.isDirectory()) {
      return "folder";
    }
    return found.isFile() ? found.size : null;
  } catch {
    return null;
  }
}

/**
 * The videos below a folder by path, without trailers, samples and other extras.
 * Throws when the folder itself cannot be read; one inside it is passed over.
 */
export async function findVideos(root: string): Promise<readonly FoundFile[]> {
  const files: FoundFile[] = [];
  const seen = new Set<string>();

  async function walk(folder: string): Promise<void> {
    // A link can lead back to a folder above it.
    const real = await realpath(folder);
    if (seen.has(real)) {
      return;
    }
    seen.add(real);
    const entries = await readdir(folder, { withFileTypes: true });
    for (const entry of entries) {
      const target = path.join(folder, entry.name);
      if (!entry.isDirectory() && !entry.isSymbolicLink() && !isVideoFile(entry.name)) {
        continue;
      }
      // eslint-disable-next-line no-await-in-loop -- one after another, to be gentle to a disk others use
      const found = entry.isDirectory() ? "folder" : await look(target);
      if (found === "folder") {
        try {
          // eslint-disable-next-line no-await-in-loop -- as above
          await walk(target);
        } catch {
          // Not readable for Cevarr, so nothing it could take in.
        }
      } else if (found !== null && isVideoFile(entry.name)) {
        files.push({ path: target, relativePath: path.relative(root, target), size: found });
      }
    }
  }

  await walk(root);
  return files
    .filter(({ relativePath }) => !isExtra(relativePath))
    .toSorted((left, right) => (left.path < right.path ? -1 : 1));
}
