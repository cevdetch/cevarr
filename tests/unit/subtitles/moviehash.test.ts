import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { movieHash, movieHashOfFile } from "../../../src/modules/subtitles/moviehash";
import type { RandomAccessReader } from "../../../src/modules/subtitles/types";

function reader(bytes: Uint8Array): RandomAccessReader {
  return {
    size: bytes.length,
    read: async (offset, length) => bytes.slice(offset, offset + length),
  };
}

/** 128 KiB of zeros with a 1 in the first word and a 2 in the last. */
function vector(): Uint8Array {
  const bytes = new Uint8Array(128 * 1024);
  bytes[0] = 1;
  bytes[bytes.length - 8] = 2;
  return bytes;
}

async function hashOf(bytes: Uint8Array): Promise<string | null> {
  return movieHash(reader(bytes));
}

describe("movie hash", () => {
  test("adds the size and the words of both ends", async () => {
    // 0x20000 + 1 + 2
    expect(await hashOf(vector())).toBe("0000000000020003");
  });

  test("wraps modulo 2^64", async () => {
    const bytes = vector();
    bytes.fill(255, 0, 8);
    // 0x20000 - 1 + 2
    expect(await hashOf(bytes)).toBe("0000000000020001");
  });

  test("has none below 128 KiB", async () => {
    expect(await hashOf(new Uint8Array(128 * 1024 - 1))).toBeNull();
  });

  test("reads from a path", async () => {
    const folder = await mkdtemp(path.join(tmpdir(), "cevarr-hash-"));
    try {
      const video = path.join(folder, "video.mkv");
      await writeFile(video, vector());
      expect(await movieHashOfFile(video)).toBe("0000000000020003");
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});
