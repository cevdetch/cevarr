import { describe, expect, test } from "bun:test";
import { LIBRARIES, LIBRARY_MODULES } from "../../src/core/libraries";
import { qualitiesFor, qualityName } from "../../src/core/releases/known-qualities";
import { findQuality } from "../../src/core/releases/quality";
import { parseQualityFor } from "../../src/core/releases/rules";
import type { QualityProfile } from "../../src/core/releases/types";

type ProfileModule = "music" | "ebooks" | "audiobooks";

function placed(module: ProfileModule, name: string, extra: readonly string[] = []): string | null {
  const standard = LIBRARIES[module].defaultQualityProfile;
  const added = extra.map((text) => parseQualityFor(module, text)).filter((entry) => entry !== null);
  const profile: QualityProfile = {
    ...standard,
    id: 1,
    mediaType: module,
    qualities: [...standard.qualities, ...added],
    createdAt: "",
    sizeLimits: [],
    preferredGroups: [],
    preferDualAudio: false,
    formatScores: [],
  };
  const quality = parseQualityFor(module, name);
  const found = quality === null ? undefined : profile.qualities[findQuality(profile, quality)];
  return found === undefined ? null : qualityName(found);
}

describe("rules of a library's media", () => {
  test.each(LIBRARY_MODULES)("reads back every quality %s knows", (module) => {
    const known = qualitiesFor(module, []);

    expect(known.length).toBeGreaterThan(0);
    expect(known.map((quality) => parseQualityFor(module, qualityName(quality)))).toEqual([...known]);
  });

  test.each<readonly [ProfileModule, string, string | null]>([
    ["music", "ALAC 16bit", "FLAC 16bit"],
    ["music", "WAV 24bit", "FLAC 24bit"],
    ["music", "APE 16bit", "FLAC 16bit"],
    ["music", "WavPack 24bit", "FLAC 24bit"],
    ["music", "MP3 Unstated", null],
    ["music", "MP3 64", null],
    ["ebooks", "Unstated Ebook", null],
    ["audiobooks", "FLAC Audiobook", "Unstated Audiobook"],
  ])("a standard %s profile takes %s as %s", (module, name, expected) => {
    expect(placed(module, name)).toBe(expected);
  });

  test("a listed quality counts as itself", () => {
    expect(placed("music", "ALAC 16bit", ["ALAC 16bit"])).toBe("ALAC 16bit");
    expect(placed("audiobooks", "FLAC Audiobook", ["FLAC Audiobook"])).toBe("FLAC Audiobook");
  });
});
