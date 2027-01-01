import { linkSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, unlinkSync } from "node:fs";
import { copyFile, readdir } from "node:fs/promises";
import type { ParsedRelease } from "../releases/types";
import { parseRelease } from "../releases/parser";
import { isTemporaryFile } from "./executor";
import type { ImportFs } from "./executor";

export interface ImportFileCandidate {
  readonly path: string;
  readonly name: string;
  readonly size: number;
  readonly parsed: ParsedRelease;
  readonly season: number | null;
  readonly episode: number | null;
}

export const VIDEO_EXTENSIONS = [".mkv", ".mp4", ".avi", ".mov", ".wmv", ".m4v", ".ts", ".mpg", ".mpeg"];

const EXTRA_WORDS = new Set(["extras", "extra", "featurette", "featurettes", "trailer", "trailers"]);

function isVideoFile(name: string, videoExtensions: readonly string[]): boolean {
  const lower = name.toLowerCase();
  return videoExtensions.some((extension) => lower.endsWith(extension));
}

function wordsOf(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((word) => word !== "");
}

/**
 * Samples and extras are recognised by whole words that are not part of the
 * item's own title, so "Extraction" and "Trailer Park Boys" still import. A
 * file with episode coordinates is an episode whatever its title says.
 */
export function isSampleOrExtra(name: string, parsed: ParsedRelease, itemTitle: string): boolean {
  const titleWords = new Set(wordsOf(itemTitle));
  const words = wordsOf(name);
  if (words.includes("sample") && !titleWords.has("sample")) {
    return true;
  }
  if (parsed.season !== null && parsed.episode !== null) {
    return false;
  }
  return (
    words.some((word) => EXTRA_WORDS.has(word) && !titleWords.has(word)) ||
    words.join(" ").includes("behind the scenes")
  );
}

function readDirectoryRecursively(directory: string): string[] {
  try {
    const rootStat = lstatSync(directory);
    if (rootStat.isSymbolicLink()) {
      return [];
    }
    if (rootStat.isFile()) {
      return [directory];
    }
    if (!rootStat.isDirectory()) {
      return [];
    }
  } catch {
    return [];
  }

  const entries: string[] = [];
  let items: string[];
  try {
    items = readdirSync(directory, { withFileTypes: true }).map((entry) => entry.name);
  } catch {
    return [];
  }

  for (const name of items) {
    const fullPath = directory.endsWith("/") ? `${directory}${name}` : `${directory}/${name}`;
    try {
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        continue;
      }
      if (stat.isDirectory()) {
        for (const nestedPath of readDirectoryRecursively(fullPath)) {
          entries.push(nestedPath);
        }
      } else if (stat.isFile()) {
        entries.push(fullPath);
      }
    } catch {
      // Skip entries that cannot be stat'ed.
    }
  }

  return entries;
}

function fileSize(path: string): number {
  try {
    return lstatSync(path).size ?? 0;
  } catch {
    return 0;
  }
}

function fileName(filePath: string): string {
  return filePath.slice(filePath.lastIndexOf("/") + 1);
}

export function readVideoFiles(sourcePath: string, itemTitle: string): ImportFileCandidate[] {
  const files = readDirectoryRecursively(sourcePath);
  const candidates: ImportFileCandidate[] = [];

  for (const filePath of files) {
    const name = fileName(filePath);
    if (!isVideoFile(name, VIDEO_EXTENSIONS)) {
      continue;
    }
    const parsed = parseRelease(name);
    if (isSampleOrExtra(name, parsed, itemTitle)) {
      continue;
    }

    candidates.push({
      path: filePath,
      name,
      size: fileSize(filePath),
      parsed,
      season: null,
      episode: null,
    });
  }

  return candidates;
}

export const nodeFs: ImportFs = {
  stat: statSync,
  copyFile,
  link: linkSync,
  rename: renameSync,
  unlink: unlinkSync,
  rm: rmSync,
  mkdir: (path, options) => {
    mkdirSync(path, options);
  },
};

export async function findTemporaryFiles(directory: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const entry of entries) {
    const entryPath = directory.endsWith("/") ? `${directory}${entry.name}` : `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      // eslint-disable-next-line eslint/no-await-in-loop -- one folder at a time keeps few handles open
      found.push(...(await findTemporaryFiles(entryPath)));
    } else if (entry.isFile() && isTemporaryFile(entry.name)) {
      found.push(entryPath);
    }
  }
  return found;
}
