import { withFileReader } from "../../core/matroska";
import type { RandomAccessReader } from "../../core/matroska";

const CHUNK = 64 * 1024;

function sumWords(bytes: Uint8Array): bigint {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sum = 0n;
  for (let offset = 0; offset < CHUNK; offset += 8) {
    sum += view.getBigUint64(offset, true);
  }
  return sum;
}

/**
 * The OpenSubtitles hash: the size plus the 64 bit words of the first and last
 * 64 KiB, modulo 2^64. Null for a file under 128 KiB.
 */
export async function movieHash({ size, read }: RandomAccessReader): Promise<string | null> {
  if (size < 2 * CHUNK) {
    return null;
  }
  const [head, tail] = await Promise.all([read(0, CHUNK), read(size - CHUNK, CHUNK)]);
  if (head.length !== CHUNK || tail.length !== CHUNK) {
    return null;
  }
  const hash = BigInt.asUintN(64, BigInt(size) + sumWords(head) + sumWords(tail));
  return hash.toString(16).padStart(16, "0");
}

export async function movieHashOfFile(path: string): Promise<string | null> {
  const hash = await withFileReader(path, movieHash);
  return hash;
}
