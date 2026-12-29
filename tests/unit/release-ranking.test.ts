import { describe, expect, test } from "bun:test";
import type { Release } from "../../src/core/indexers/types";
import {
  defaultMovieProfile,
  defaultProfileFor,
  defaultTvProfile,
  findQuality,
  meetsCutoff,
  qualityRank,
  rankReleases,
  REASON_BELOW_CUTOFF,
  REASON_BLOCKLISTED,
  REASON_LANGUAGE,
  REASON_NO_QUALITY,
} from "../../src/core/releases";

function release(title: string, overrides?: Partial<Release>): Release {
  const seeders = overrides?.seeders ?? 10;
  const leechers = overrides?.leechers ?? 2;
  return {
    title,
    size: 1_000_000_000,
    seeders,
    leechers,
    peers: seeders + leechers,
    infohash: null,
    guid: null,
    indexer: "indexer",
    category: null,
    publishDate: null,
    link: null,
    ...overrides,
  };
}

function options(profile = defaultTvProfile()): Parameters<typeof rankReleases>[1] {
  return {
    profile,
    originalLanguage: "en",
    blocklistedTitles: new Set(),
    indexerPriority: () => 0,
    preferredProtocol: "usenet",
    now: () => new Date(),
  };
}

/** The ranked releases by the last letter of their titles; the indexer "high" has the higher priority. */
function lastLetters(
  releases: readonly Release[],
  preferredProtocol: "torrent" | "usenet",
  profile = defaultTvProfile(),
): string {
  const ranked = rankReleases(releases, {
    ...options(profile),
    indexerPriority: ({ indexer }) => (indexer === "high" ? 10 : 0),
    preferredProtocol,
  });
  return ranked.map((entry) => entry.release.title.slice(-1)).join("");
}

describe("music ranking", () => {
  test("reads titles by the media of the profile", () => {
    const ranked = rankReleases(
      [
        release("Artist - Album (1997) [MP3 320]", { seeders: 500 }),
        release("Artist - Album (1997) [24bit-96kHz] FLAC", { seeders: 5 }),
        release("Artist - Album (1997) FLAC", { seeders: 1 }),
        release("Artist - Album (1997)"),
      ],
      options(defaultProfileFor("music")),
    );
    expect(ranked.map((entry) => [entry.quality?.source ?? null, entry.reason])).toEqual([
      ["16bit", null],
      ["24bit", null],
      ["320", REASON_BELOW_CUTOFF],
      [null, REASON_NO_QUALITY],
    ]);
  });
});

describe("quality ranking", () => {
  test("ranks 1080p BluRay above 1080p WEB-DL", () => {
    const bluRay = qualityRank({ resolution: "1080p", source: "BluRay" });
    const webDl = qualityRank({ resolution: "1080p", source: "WEB-DL" });
    expect(bluRay).toBeLessThan(webDl);
  });

  test("findQuality locates a quality in the profile ladder", () => {
    const profile = defaultTvProfile();
    const index = findQuality(profile, { resolution: "1080p", source: "BluRay" });
    expect(index).toBe(0);
    expect(findQuality(profile, { resolution: "999p", source: "Unknown" })).toBe(-1);
  });

  test("meetsCutoff uses cutoff index inclusive", () => {
    const profile = defaultTvProfile();
    expect(meetsCutoff(profile, 0)).toBe(true);
    expect(meetsCutoff(profile, 1)).toBe(true);
    expect(meetsCutoff(profile, 2)).toBe(false);
  });

  test("accepts highest allowed quality and rejects below cutoff with reason", () => {
    const profile = defaultTvProfile();
    const ranked = rankReleases(
      [release("Movie.2023.720p.WEB-DL-GROUP", { seeders: 100 }), release("Movie.2023.1080p.WEB-DL-GROUP")],
      options(profile),
    );

    expect(ranked.length).toBe(2);
    expect(ranked[0]?.accepted).toBe(true);
    expect(ranked[0]?.release.title).toContain("1080p");
    expect(ranked[1]?.accepted).toBe(false);
    expect(ranked[1]?.reason).toBe(REASON_BELOW_CUTOFF);
  });

  test("rejects releases with no recognizable quality", () => {
    const ranked = rankReleases([release("Some.Unknown.Title")], options());
    expect(ranked[0]?.accepted).toBe(false);
    expect(ranked[0]?.reason).toBe(REASON_NO_QUALITY);
  });

  test("says which quality the profile leaves out", () => {
    const reasons = (["Film.2024.1080p.HDCAM.x264-GRP", "Film.2024.1080p.x264-GRP"] as const).map(
      (title) => rankReleases([release(title)], options(defaultMovieProfile()))[0]?.reason,
    );
    expect(reasons).toEqual(["Pre-release CAM is not in the profile", "1080p Unstated is not in the profile"]);
  });

  test("a plain WEB release counts as WEB-DL unless the profile lists WEB", () => {
    const web = { resolution: "1080p", source: "WEB" };
    const profile = defaultTvProfile();
    expect(findQuality(profile, web)).toBe(1);
    expect(findQuality({ ...profile, qualities: [...profile.qualities, web] }, web)).toBe(4);
    const onlyWeb = { ...profile, qualities: [web] };
    expect(findQuality(onlyWeb, { resolution: "1080p", source: "WEB-DL" })).toBe(-1);
  });

  test("SDTV and standard definition HDTV are one quality", () => {
    const profile = defaultTvProfile();
    const listing = (source: string): typeof profile => ({
      ...profile,
      qualities: [{ resolution: "480p", source }],
    });
    expect(findQuality(listing("HDTV"), { resolution: "480p", source: "SDTV" })).toBe(0);
    expect(findQuality(listing("SDTV"), { resolution: "480p", source: "HDTV" })).toBe(0);
    expect(findQuality(listing("SDTV"), { resolution: "1080p", source: "HDTV" })).toBe(-1);
  });

  test("no default profile takes a pre-release, a disc or an unstated source", () => {
    const sources = [defaultMovieProfile(), defaultTvProfile()].flatMap(({ qualities }) =>
      qualities.map(({ source }) => source),
    );
    expect(new Set(sources)).toEqual(new Set(["BluRay", "WEB-DL"]));
  });

  test("rejects blocklisted releases", () => {
    const ranked = rankReleases([release("Movie.2023.1080p.WEB-DL-GROUP")], {
      ...options(defaultTvProfile()),
      blocklistedTitles: new Set(["Movie.2023.1080p.WEB-DL-GROUP"]),
    });
    expect(ranked[0]?.accepted).toBe(false);
    expect(ranked[0]?.reason).toBe(REASON_BLOCKLISTED);
  });

  test("rejects releases whose language is not allowed", () => {
    const profile = {
      ...defaultTvProfile(),
      languages: ["en"],
    };
    const ranked = rankReleases([release("Movie.2023.1080p.WEB-DL.Japanese-GROUP")], options(profile));
    expect(ranked[0]?.accepted).toBe(false);
    expect(ranked[0]?.reason).toBe(REASON_LANGUAGE);
  });

  test("a better audio language outranks a better quality, and a possible one comes between", () => {
    const profile = { ...defaultMovieProfile(), languages: ["fr", "original"] };
    const ranked = rankReleases(
      [
        release("Film.2023.2160p.BluRay-A"),
        release("Film.2023.MULTi.1080p.BluRay-B"),
        release("Film.2023.FRENCH.1080p.WEB-DL-C"),
        release("Film.2023.GERMAN.2160p.BluRay-D"),
      ],
      options(profile),
    );
    expect(ranked.map((entry) => [entry.release.title.slice(-1), entry.reason])).toEqual([
      ["C", null],
      ["B", null],
      ["A", null],
      ["D", REASON_LANGUAGE],
    ]);
  });

  test("tie-breaks by indexer priority then seeders", () => {
    const profile = defaultTvProfile();
    const ranked = rankReleases(
      [
        release("Movie.2023.1080p.WEB-DL.A", { seeders: 50, indexer: "low" }),
        release("Movie.2023.1080p.WEB-DL.B", { seeders: 5, indexer: "high" }),
      ],
      {
        ...options(profile),
        indexerPriority: ({ indexer }) => (indexer === "high" ? 10 : 0),
      },
    );
    expect(ranked[0]?.release.title).toContain(".B");
    expect(ranked[1]?.release.title).toContain(".A");
  });

  describe("a torrent and a usenet post", () => {
    const TORRENT = release("Movie.2023.1080p.WEB-DL.T", { indexer: "high" });
    const DEAD = release("Movie.2023.1080p.WEB-DL.D", { seeders: 0, indexer: "high" });
    const POST = release("Movie.2023.1080p.WEB-DL.U", { seeders: 0, leechers: 0, protocol: "usenet" });
    test("follow the preference, and a torrent without seeders comes last", () => {
      expect(lastLetters([DEAD, TORRENT, POST], "usenet")).toBe("UTD");
      expect(lastLetters([DEAD, POST, TORRENT], "torrent")).toBe("TUD");
    });

    test("go by quality first", () => {
      const better = release("Movie.2023.1080p.BluRay.B");
      const profile = defaultMovieProfile();
      expect(lastLetters([POST, better], "usenet", profile)).toBe("BU");
    });

    test("go by the preferred group first, as a post needs no seeders", () => {
      const profile = { ...defaultTvProfile(), preferredGroups: ["U"] };
      const post = { ...POST, title: "Movie.2023.1080p.WEB-DL-U" };
      expect(lastLetters([TORRENT, post], "torrent", profile)).toBe("UT");
    });
  });

  test("tie-breaks by seeders descending when priority equal", () => {
    const profile = defaultTvProfile();
    const ranked = rankReleases(
      [release("Movie.2023.1080p.WEB-DL.A", { seeders: 5 }), release("Movie.2023.1080p.WEB-DL.B", { seeders: 50 })],
      options(profile),
    );
    expect(ranked[0]?.release.title).toContain(".B");
    expect(ranked[1]?.release.title).toContain(".A");
  });

  test("tie-breaks by newer publish date", () => {
    const profile = defaultTvProfile();
    const ranked = rankReleases(
      [
        release("Movie.2023.1080p.WEB-DL.A", {
          publishDate: "2023-01-01T00:00:00Z",
          seeders: 10,
        }),
        release("Movie.2023.1080p.WEB-DL.B", {
          publishDate: "2023-01-02T00:00:00Z",
          seeders: 10,
        }),
      ],
      options(profile),
    );
    expect(ranked[0]?.release.title).toContain(".B");
  });

  test("tie-breaks by size descending when all else equal", () => {
    const profile = defaultTvProfile();
    const ranked = rankReleases(
      [
        release("Movie.2023.1080p.WEB-DL.A", { size: 1_000_000_000 }),
        release("Movie.2023.1080p.WEB-DL.B", { size: 5_000_000_000 }),
      ],
      options(profile),
    );
    expect(ranked[0]?.release.title).toContain(".B");
  });

  test("movie default profile has 2160p BluRay at top", () => {
    const profile = defaultMovieProfile();
    expect(findQuality(profile, { resolution: "2160p", source: "BluRay" })).toBe(0);
    expect(profile.cutoff).toBe(3);
  });

  test("custom format score breaks ties between equal qualities before seeders", () => {
    const profile = {
      ...defaultMovieProfile(),
      formatScores: [
        {
          formatId: 1,
          name: "Dolby Vision",
          score: 100,
          conditions: [{ field: "hdr" as const, operator: "is" as const, value: "Dolby Vision" }],
        },
      ],
    };
    const ranked = rankReleases(
      [
        release("Movie.2023.2160p.BluRay.x265-GROUP", { seeders: 500 }),
        release("Movie.2023.2160p.BluRay.x265.Dolby.Vision-GROUP", { seeders: 1 }),
      ],
      options(profile),
    );
    expect(ranked[0]?.release.title).toContain("Dolby");
    expect(ranked[0]?.customFormatScore).toBe(100);
    expect(ranked[0]?.matchedFormats).toEqual(["Dolby Vision"]);
    expect(ranked[1]?.customFormatScore).toBe(0);
  });

  test("better quality still beats a higher format score", () => {
    const profile = {
      ...defaultMovieProfile(),
      formatScores: [
        {
          formatId: 1,
          name: "Dolby Vision",
          score: 1000,
          conditions: [{ field: "hdr" as const, operator: "is" as const, value: "Dolby Vision" }],
        },
      ],
    };
    const ranked = rankReleases(
      [release("Movie.2023.1080p.BluRay.x265.Dolby.Vision-GROUP"), release("Movie.2023.2160p.BluRay.x265-GROUP")],
      options(profile),
    );
    expect(ranked[0]?.release.title).toContain("2160p");
    expect(ranked[0]?.accepted).toBe(true);
  });

  test("accepted releases outrank rejected ones regardless of format score", () => {
    const profile = {
      ...defaultMovieProfile(),
      formatScores: [
        {
          formatId: 1,
          name: "Dolby Vision",
          score: 1000,
          conditions: [{ field: "hdr" as const, operator: "is" as const, value: "Dolby Vision" }],
        },
      ],
    };
    const ranked = rankReleases(
      [release("Movie.2023.720p.BluRay.x265.Dolby.Vision-GROUP"), release("Movie.2023.1080p.BluRay.x265-GROUP")],
      options(profile),
    );
    expect(ranked[0]?.accepted).toBe(true);
    expect(ranked[0]?.release.title).toContain("1080p");
  });
});

function order(profile: ReturnType<typeof defaultMovieProfile>, ...found: Release[]): string[] {
  return rankReleases(found, options(profile)).map(({ release: { title } }) => title);
}

function onlyHdr(format: string): ReturnType<typeof defaultMovieProfile> {
  return { ...defaultMovieProfile(), codecPreference: [], hdrPreference: [format] };
}

describe("group and dual audio preferences", () => {
  const anime = defaultProfileFor("anime");
  const first = "[Alpha] Show - 12 (1080p) [x264]";
  const second = "[Beta-Subs] Show - 12 (1080p) [HEVC]";
  const dual = "[Gamma] Show - 12 (1080p) [x264] [Dual Audio]";

  test("groups decide in order, whatever their capitals, before the codec", () => {
    const found = [release(second, { seeders: 90 }), release(dual, { seeders: 50 }), release(first)];
    expect(order({ ...anime, preferredGroups: ["ALPHA", "beta-subs"] }, ...found)).toEqual([first, second, dual]);
    expect(order(anime, ...found)).toEqual([second, dual, first]);
  });

  test("dual audio comes before the groups, and only when asked for", () => {
    const profile = { ...anime, preferredGroups: ["Alpha"] };
    expect(order(profile, release(dual), release(first))).toEqual([first, dual]);
    expect(order({ ...profile, preferDualAudio: true }, release(first), release(dual))).toEqual([dual, first]);
  });

  test("a group with a hyphen in its name is found at the end", () => {
    const other = "Movie.2023.2160p.WEB-DL.x265-Z0N3";
    const wanted = "Movie.2023.2160p.WEB-DL.x265-D-Z0N3";
    const profile = { ...defaultMovieProfile(), preferredGroups: ["D-Z0N3"] };
    expect(order(profile, release(other, { seeders: 90 }), release(wanted))).toEqual([wanted, other]);
  });

  test("never outrank a better quality, and do not lift a release that nobody seeds", () => {
    const profile = { ...anime, preferredGroups: ["Alpha"], preferDualAudio: true };
    const disc = "[Delta] Show - 12 (BD 1080p)";
    expect(order(profile, release(first), release(dual), release(disc))).toEqual([disc, dual, first]);
    expect(order(profile, release(dual, { seeders: 0 }), release(second))).toEqual([second, dual]);
  });
});

describe("HDR and codec preferences", () => {
  const plain = "Movie.2023.2160p.WEB-DL.x264-A";
  const hevc = "Movie.2023.2160p.WEB-DL.x265-B";
  const hdr = "Movie.2023.2160p.WEB-DL.HDR10.x264-C";
  const plus = "Movie.2023.2160p.WEB-DL.HDR10+.x264-D";

  test("decide between equal qualities, HDR first, before seeders", () => {
    expect(
      order(
        defaultMovieProfile(),
        release(plain, { seeders: 500 }),
        release(hevc, { seeders: 50 }),
        release(hdr, { seeders: 5 }),
      ),
    ).toEqual([hdr, hevc, plain]);
  });

  test("never outrank a better quality or a format score", () => {
    const disc = "Movie.2023.2160p.BluRay.x264-E";
    expect(order(defaultMovieProfile(), release(hdr), release(disc))).toEqual([disc, hdr]);
    const scored = {
      ...defaultMovieProfile(),
      formatScores: [
        {
          formatId: 1,
          name: "H.264",
          score: 1,
          conditions: [{ field: "codec" as const, operator: "is" as const, value: "H.264" }],
        },
      ],
    };
    expect(order(scored, release(hevc), release(plain))).toEqual([plain, hevc]);
  });

  test("refuse nothing", () => {
    const profile = { ...defaultMovieProfile(), codecPreference: ["AV1"], hdrPreference: ["SDR"] };
    expect(rankReleases([release(hdr)], options(profile))[0]?.accepted).toBe(true);
  });

  test("do not lift a release that nobody seeds", () => {
    expect(order(defaultMovieProfile(), release(hdr, { seeders: 0 }), release(plain, { seeders: 3 }))).toEqual([
      plain,
      hdr,
    ]);
  });

  test("SDR stands for no HDR format, and HDR10+ for HDR10 when only that is listed", () => {
    expect(order(onlyHdr("SDR"), release(hdr), release(plain))).toEqual([plain, hdr]);
    expect(order(onlyHdr("HDR10"), release(plain, { seeders: 90 }), release(plus))).toEqual([plus, plain]);
  });

  test("without any, seeders decide as before", () => {
    const profile = { ...defaultMovieProfile(), codecPreference: [], hdrPreference: [] };
    expect(order(profile, release(hdr), release(plain, { seeders: 90 }))).toEqual([plain, hdr]);
  });
});
