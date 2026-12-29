import { describe, expect, test } from "bun:test";
import { MusicBrainzError } from "../../src/core/metadata/musicbrainz";
import { createPatience } from "../../src/core/metadata/patience";
import type { Patience } from "../../src/core/metadata/patience";

function setup(): { readonly patience: Patience; readonly pauses: number[] } {
  const pauses: number[] = [];
  const patience = createPatience(async (ms) => {
    pauses.push(ms);
    await Promise.resolve();
  });
  return { patience, pauses };
}

/** Fails with these statuses, one a call, then answers. */
function failing(...statuses: number[]): () => Promise<string> {
  return async () => {
    await Promise.resolve();
    const status = statuses.shift();
    if (status !== undefined) {
      throw new MusicBrainzError(status, "No answer.");
    }
    return "album";
  };
}

describe("patience with MusicBrainz", () => {
  test("tries again after a pause while it is busy", async () => {
    const { patience, pauses } = setup();
    expect(await patience(failing(503, 429))).toBe("album");
    expect(pauses).toEqual([15_000, 45_000]);
  });

  test("does not wait for what waiting does not solve", async () => {
    const { patience, pauses } = setup();
    await expect(patience(failing(404))).rejects.toThrow("No answer.");
    expect(pauses).toEqual([]);
  });

  test("ends in an outage, until something goes well again", async () => {
    const { patience, pauses } = setup();
    await expect(patience(failing(503, 503, 503))).rejects.toThrow("No answer.");
    await expect(patience(failing(503))).rejects.toThrow("No answer.");
    expect(pauses).toHaveLength(2);
    await patience(failing());
    expect(await patience(failing(503))).toBe("album");
    expect(pauses).toHaveLength(3);
  });
});
