import { lstat, readdir } from "node:fs/promises";
import nodePath from "node:path";

export interface CollectedFile {
  readonly path: string;
  /** From the collected folder, or the name when a single file was given. */
  readonly relativePath: string;
  readonly name: string;
  readonly size: number;
}

export interface CollectedAudio {
  readonly files: readonly CollectedFile[];
  readonly cueSheets: readonly CollectedFile[];
}

const AUDIO_NAME = /\.(?:flac|mp3|m4a|ogg|opus|wma|ape|wv|wav|aiff|aac)$/iu;
const CUE_NAME = /\.cue$/iu;
// Only the ways release groups name samples: "01 - Sample" can be a real track.
const SAMPLE_NAME = /^sample(?:[-._]|$)|[^ ][-._]sample$/iu;
const SAMPLE_FOLDER = /^samples?$/iu;

export function isAudioName(name: string): boolean {
  return AUDIO_NAME.test(name);
}

/** Whether a file or a folder is named as a sample of the release. */
export function isSampleName(name: string): boolean {
  return SAMPLE_FOLDER.test(name) || SAMPLE_NAME.test(name.replace(/\.[^.]*$/u, ""));
}

function isWanted(name: string): boolean {
  return (AUDIO_NAME.test(name) || CUE_NAME.test(name)) && !SAMPLE_NAME.test(name.replace(/\.[^.]*$/u, ""));
}

async function describe(path: string, relativePath: string): Promise<CollectedFile> {
  const { size } = await lstat(path);
  return { path, relativePath, name: nodePath.basename(path), size };
}

async function walk(folder: string, prefix: string): Promise<CollectedFile[]> {
  const entries = await readdir(folder, { withFileTypes: true });
  const found = await Promise.all(
    entries.map(async (entry): Promise<CollectedFile[]> => {
      const { name } = entry;
      const path = nodePath.join(folder, name);
      // A symlink is neither a directory nor a file here, so it is not followed.
      if (name.startsWith(".")) {
        return [];
      }
      if (entry.isDirectory()) {
        return SAMPLE_FOLDER.test(name) ? [] : walk(path, `${prefix}${name}/`);
      }
      return entry.isFile() && isWanted(name) ? [await describe(path, `${prefix}${name}`)] : [];
    }),
  );
  return found.flat();
}

async function listed(path: string): Promise<CollectedFile[]> {
  const info = await lstat(path);
  if (info.isDirectory()) {
    return walk(path, "");
  }
  const name = nodePath.basename(path);
  return info.isFile() && isWanted(name) ? [await describe(path, name)] : [];
}

/** The audio files and CUE sheets at or below a path, in the order a person would list them. */
export async function collectAudio(path: string): Promise<CollectedAudio> {
  const order = new Intl.Collator("en", { numeric: true });
  const found = await listed(path);
  const sorted = found.toSorted(
    (left, right) =>
      order.compare(left.relativePath, right.relativePath) || (left.relativePath < right.relativePath ? -1 : 1),
  );
  return {
    files: sorted.filter((file) => AUDIO_NAME.test(file.name)),
    cueSheets: sorted.filter((file) => CUE_NAME.test(file.name)),
  };
}
