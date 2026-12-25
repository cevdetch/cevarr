import { describe, expect, test } from "bun:test";
import {
  candidateKey,
  chooseSubtitles,
  matchLevel,
  rejectReason,
} from "../../../src/modules/subtitles/release-match";
import type { ChoiceContext } from "../../../src/modules/subtitles/release-match";
import type { SubtitleCandidate } from "../../../src/modules/subtitles/types";

const VIDEO = "Show.S01E02.1080p.WEB-DL-GRP.mkv";

function candidate(changes: Partial<SubtitleCandidate> = {}): SubtitleCandidate {
  return {
    provider: "opensubtitles",
    fileId: "1",
    language: "en",
    forced: false,
    hearingImpaired: false,
    aiTranslated: false,
    machineTranslated: false,
    fileCount: 1,
    season: 1,
    episode: 2,
    releaseName: "Show.S01E02.720p.HDTV-OTHER",
    hashMatch: false,
    downloadCount: 0,
    url: null,
    ...changes,
  };
}

function context(changes: Partial<ChoiceContext> = {}): ChoiceContext {
  return {
    wish: { language: "en", variant: "normal" },
    season: 1,
    episode: 2,
    videoRelease: VIDEO,
    blocklisted: new Set(),
    minimumMatch: "any",
    requireHash: false,
    ...changes,
  };
}

function order(candidates: SubtitleCandidate[], changes: Partial<ChoiceContext> = {}): string[] {
  return chooseSubtitles(candidates, context(changes)).map((choice) => choice.candidate.fileId);
}

describe("rejecting candidates", () => {
  test.each([
    ["language", { language: "de" }],
    ["aiTranslated", { aiTranslated: true }],
    ["machineTranslated", { machineTranslated: true }],
    ["multipleFiles", { fileCount: 2 }],
    ["episode", { season: 2 }],
    ["episode", { episode: 3 }],
    ["forced", { forced: true }],
  ] as const)("rejects for %s", (reason, changes) => {
    expect(rejectReason(candidate(changes), context())).toBe(reason);
  });

  test("rejects a blocklisted file", () => {
    const blocklisted = new Set([candidateKey(candidate())]);
    expect(rejectReason(candidate(), context({ blocklisted }))).toBe("blocklisted");
  });

  test("wants only foreign parts for a forced wish", () => {
    const wish = { language: "en", variant: "forced" } as const;
    expect(rejectReason(candidate(), context({ wish }))).toBe("notForced");
    expect(rejectReason(candidate({ forced: true }), context({ wish }))).toBeNull();
  });

  test("wants hearing impaired for an sdh wish", () => {
    const wish = { language: "en", variant: "sdh" } as const;
    expect(rejectReason(candidate(), context({ wish }))).toBe("notHearingImpaired");
    expect(rejectReason(candidate({ hearingImpaired: true }), context({ wish }))).toBeNull();
  });

  test("accepts an unknown episode and a regional language", () => {
    const found = candidate({ season: null, episode: null, language: "pt-BR" });
    const wish = { language: "pt", variant: "normal" } as const;
    expect(rejectReason(found, context({ wish }))).toBeNull();
  });
});

describe("order between sources", () => {
  test("breaks a tie with OpenSubtitles, then Gestdown, then Subf2m", () => {
    const found = (["subf2m", "gestdown", "opensubtitles"] as const).map((provider) =>
      candidate({ provider, fileId: provider }),
    );
    expect(order(found)).toEqual(["opensubtitles", "gestdown", "subf2m"]);
  });
});

describe("match level", () => {
  test("puts the hash before the source and the source before anything", () => {
    expect(matchLevel(candidate({ hashMatch: true }), VIDEO)).toBe("hash");
    expect(matchLevel(candidate({ releaseName: "Show.WEB-DL" }), VIDEO)).toBe("source");
    expect(matchLevel(candidate(), VIDEO)).toBe("any");
    expect(matchLevel(candidate({ releaseName: "Show" }), "Show.mkv")).toBe("any");
  });
});

describe("web sources", () => {
  test.each([
    ["WEB", "WEB-DL", "source"],
    ["WEB", "WEBRip", "source"],
    ["WEB-DL", "WEB", "source"],
    ["WEBRip", "WEB", "source"],
    ["WEB-DL", "WEBRip", "any"],
    ["WEB", "HDTV", "any"],
  ] as const)("a %s subtitle for a %s video is %s", (subtitle, video, level) => {
    const found = candidate({ releaseName: `Show.1080p.${subtitle}-GRP` });
    expect(matchLevel(found, `Show.1080p.${video}-GRP.mkv`)).toBe(level);
  });
});

describe("release group alone", () => {
  test.each([
    ["GRP", "source"],
    ["Version grp, fixed", "source"],
    ["GRPX", "any"],
    ["HDTV GRP", "any"],
  ] as const)("a subtitle named %s is %s", (releaseName, level) => {
    expect(matchLevel(candidate({ releaseName }), "Show.1080p.WEB-DL-GRP.mkv")).toBe(level);
  });

  test("the best of several release names counts and is shown", () => {
    const releaseNames = ["Show.HDTV-OTHER", "Show.WEB-DL-GRP"];
    const [choice] = chooseSubtitles(
      [candidate({ releaseName: "Show.HDTV-OTHER", releaseNames })],
      context({ videoRelease: "Show.WEB-DL-GRP" }),
    );
    expect(choice).toMatchObject({
      level: "source",
      candidate: { releaseName: "Show.WEB-DL-GRP" },
    });
  });
});

describe("ranking", () => {
  test("orders by level, then plain before SDH, group, resolution and downloads", () => {
    const candidates = [
      candidate({ fileId: "downloads", downloadCount: 9 }),
      candidate({ fileId: "plain" }),
      candidate({ fileId: "resolution", releaseName: "Show.1080p" }),
      candidate({ fileId: "group", releaseName: "Show.720p-grp" }),
      candidate({ fileId: "sdh", hearingImpaired: true, releaseName: "Show.1080p-GRP" }),
      candidate({ fileId: "source", releaseName: "Show.WEB-DL", hearingImpaired: true }),
      candidate({ fileId: "hash", hashMatch: true, hearingImpaired: true }),
    ];
    expect(order(candidates)).toEqual([
      "hash",
      "group",
      "sdh",
      "source",
      "resolution",
      "downloads",
      "plain",
    ]);
  });

  test("does not prefer plain over SDH for an sdh wish", () => {
    const candidates = [
      candidate({ fileId: "plain" }),
      candidate({ fileId: "sdh", hearingImpaired: true, downloadCount: 1 }),
    ];
    expect(order(candidates, { wish: { language: "en", variant: "sdh" } })).toEqual([
      "sdh",
      "plain",
    ]);
  });

  test("hides other languages and keeps other rejects with their reason", () => {
    const choices = chooseSubtitles(
      [candidate({ language: "de" }), candidate({ aiTranslated: true })],
      context(),
    );
    expect(choices.map(({ reason, automatic }) => ({ reason, automatic }))).toEqual([
      { reason: "aiTranslated", automatic: false },
    ]);
  });
});

describe("automatic downloads", () => {
  test("need the minimum match", () => {
    const [choice] = chooseSubtitles([candidate()], context({ minimumMatch: "source" }));
    expect(choice).toMatchObject({ reason: "belowMinimumMatch", automatic: false });
  });

  test("need a hash match when it is required", () => {
    const sameSource = candidate({ releaseName: "Show.WEB-DL" });
    const [choice] = chooseSubtitles([sameSource], context({ requireHash: true }));
    expect(choice).toMatchObject({ reason: "needsHash", automatic: false });
    const [hashed] = chooseSubtitles(
      [candidate({ hashMatch: true })],
      context({ requireHash: true, minimumMatch: "source" }),
    );
    expect(hashed).toMatchObject({ reason: null, automatic: true });
  });
});
