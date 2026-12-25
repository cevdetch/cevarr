import { closeSync, lstatSync, openSync, readSync } from "node:fs";

/** What a file says of itself is cut to these before anything looks through it. */

const MOST_TEXT = 500;
export const MOST_AUTHORS = 50;

export function capped(value: string): string {
  return value.slice(0, MOST_TEXT);
}

/** The content of a regular file; null for anything else, links included, or when it holds more. */
export function readAtMost(file: string, most: number): Buffer | null {
  if (lstatSync(file, { throwIfNoEntry: false })?.isFile() !== true) {
    return null;
  }
  const descriptor = openSync(file, "r");
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= most) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, most + 1 - total));
      const length = readSync(descriptor, chunk, 0, chunk.length, null);
      if (length === 0) {
        return Buffer.concat(chunks);
      }
      chunks.push(chunk.subarray(0, length));
      total += length;
    }
    return null;
  } finally {
    closeSync(descriptor);
  }
}
