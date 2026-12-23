import { constants } from "node:fs";
import {
  access,
  copyFile,
  link,
  lstat,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

/** Errors of file systems that cannot hard link. */
const NO_HARD_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK"]);

export function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error ? String(error.code) : "";
}

export interface FileStamp {
  readonly size: number;
  readonly mtimeMs: number;
}

/** Null when there is no such file. */
export async function fileStamp(file: string): Promise<FileStamp | null> {
  try {
    const stats = await stat(file);
    return stats.isFile() ? { size: stats.size, mtimeMs: Math.trunc(stats.mtimeMs) } : null;
  } catch {
    return null;
  }
}

export async function isWritable(folder: string): Promise<boolean> {
  try {
    await access(folder, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Whether anything has the name, a dangling link included. */
export async function isTaken(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}

export async function listFolder(folder: string): Promise<string[]> {
  try {
    return await readdir(folder);
  } catch {
    return [];
  }
}

export function sha256(data: string | Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}

/** The hash of the file's content; null when the file is gone. */
export async function fileHash(file: string): Promise<string | null> {
  try {
    return sha256(await readFile(file));
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/** For a file of our own that may never have been created. */
async function removeQuietly(file: string): Promise<void> {
  try {
    await unlink(file);
  } catch {
    // Nothing to remove.
  }
}

async function claim(temporary: string, target: string): Promise<void> {
  try {
    await link(temporary, target);
  } catch (error) {
    if (!NO_HARD_LINKS.has(errorCode(error))) {
      throw error;
    }
    try {
      await copyFile(temporary, target, constants.COPYFILE_EXCL);
    } catch (copyError) {
      // Unless the name was taken, what is there is this copy's own part.
      if (errorCode(copyError) !== "EEXIST") {
        await removeQuietly(target);
      }
      throw copyError;
    }
  }
}

/** Puts new content in place of the file as a whole, or leaves it as it is. */
export async function replaceFile(target: string, content: string): Promise<void> {
  const temporary = path.join(path.dirname(target), `.cevarr-tmp-${crypto.randomUUID()}`);
  try {
    await writeFile(temporary, content, { flag: "wx" });
    await rename(temporary, target);
  } finally {
    await removeQuietly(temporary);
  }
}

/**
 * Writes the file as a whole, or not at all. Whatever already has the name is
 * left as it is and reported as "exists".
 */
export async function writeNewFile(target: string, content: string): Promise<"written" | "exists"> {
  const temporary = path.join(path.dirname(target), `.cevarr-tmp-${crypto.randomUUID()}`);
  try {
    await writeFile(temporary, content, { flag: "wx" });
    await claim(temporary, target);
    return "written";
  } catch (error) {
    if (errorCode(error) === "EEXIST") {
      return "exists";
    }
    throw error;
  } finally {
    await removeQuietly(temporary);
  }
}
