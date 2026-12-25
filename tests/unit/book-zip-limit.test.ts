import { describe, expect, test } from "bun:test";
import { BadZipError, unzipEntry } from "../../src/core/zip";
import type { ZipSource } from "../../src/core/zip";

/** A source that says it is huge and notes how much was asked of it. */
function huge(): { readonly source: ZipSource; readonly asked: readonly number[] } {
  const header = new Uint8Array(30);
  // The signature of a local file header.
  header.set([80, 75, 3, 4]);
  const asked: number[] = [];
  const source: ZipSource = {
    size: 2_000_000_000,
    read: (start, length) => {
      asked.push(length);
      return start === 0 ? header : new Uint8Array(0);
    },
  };
  return { source, asked };
}

describe("a zip entry that declares little and packs much", () => {
  test.each([0, 8])("is refused before it is read (method %d)", (method) => {
    const { source, asked } = huge();
    const entry = { name: "a", method, packed: 1_500_000_000, size: 10, offset: 0 };
    const limit = { maxBytes: 1024, tooLarge: "too large" };

    expect(() => unzipEntry(source, entry, limit)).toThrow(BadZipError);
    expect(Math.max(0, ...asked)).toBeLessThan(4096);
  });
});
