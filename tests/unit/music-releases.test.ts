import { describe, expect, test } from "bun:test";
import {
  matchMusicRelease,
  MUSIC_QUALITIES,
  musicQualityOf,
  musicSearchQueries,
  parseMusicQuality,
  parseMusicRelease,
} from "../../src/core/releases/music";
import type { AlbumFacts, MeasuredAudio } from "../../src/core/releases/music";

function facts(artist: string, title: string, extra: Partial<AlbumFacts> = {}): AlbumFacts {
  return {
    title,
    artistNames: [artist],
    variousArtists: false,
    year: null,
    editionYears: [],
    primaryType: "Album",
    secondaryTypes: [],
    otherTitles: [],
    ...extra,
  };
}

const violator = facts("Depeche Mode", "Violator", { year: 1990, editionYears: [2006, 2016] });
const computer = facts("Radiohead", "OK Computer", { year: 1997, editionYears: [2009, 2017] });
const memories = facts("Daft Punk", "Random Access Memories", { year: 2013, editionYears: [2023] });
const gnx = facts("Kendrick Lamar", "GNX", { year: 2024 });
const metallica = facts("Metallica", "Metallica", { year: 1991, editionYears: [2008] });

describe("parseMusicRelease", () => {
  test.each([
    ["Depeche Mode - Violator (1990) (UK PBTHAL LP 24-96) [FLAC]", "FLAC 24bit"],
    ["Depeche Mode - Violator  The 12 Singles (2020 Synth  pop) [Flac 16-44]", "FLAC 16bit"],
    ["(Audiophile) Depeche Mode - Violator [1990^2006][88.2khz-24bit][", "FLAC 24bit"],
    ["Depeche Mode - Violator (1990) Flac", "FLAC 16bit"],
    ["Radiohead - OK Computer (1997,2009 Deluxe) [FLAC] 88", "FLAC 16bit"],
    ["Radiohead - OK Computer [2017 Remastered 24-48] FLAC 88", "FLAC 24bit"],
    ["Radiohead - OK Computer (1997) [24.96 FLAC] vinyl", "FLAC 24bit"],
    ["Radiohead - OK Computer (1997,2009 Deluxe) [MP3 320] 88", "MP3 320"],
    ["Daft Punk - Random Access Memories (2023) (10th Anniversary) [FLAC 24-88]", "FLAC 24bit"],
    ["Daft Punk - Random Access Memories (10th Anniversary Edition) (2023) Mp3 320kbps", "MP3 320"],
    ["Kendrick Lamar - GNX (2024) [24Bit-48kHz] FLAC [PMEDIA] ⭐️", "FLAC 24bit"],
    ["[2026.12.23] Princession Orchestra - Discography [WEB] [FLAC 16B-44.1kHz]", "FLAC 16bit"],
    ["Metallica-Metallica (The Black Album) 1991 ..320kbps (stPaddy)", "MP3 320"],
    ["Metallica - Metallica Black Album [320-Bubanee]", "MP3 320"],
    ["Jay-Z - 4:44 (Deluxe Edition) (2017) 320", "MP3 320"],
    ["Green_Day-Father_Of_All-24-44-WEB-FLAC-2020-OBZEN", "FLAC 24bit"],
    ["Kid_Cudi-Entergalactic-24BIT-WEBFLAC-2022-NACHOS", "FLAC 24bit"],
    ["Beck.-.Guero.2005.[2016.Remastered].24bit.96kHz.LOSSLESS.FLAC", "FLAC 24bit"],
    ["[JMAX] [2026.12.24] BanG Dream! - Song (Cover) [FLAC 48kHz/24bit]", "FLAC 24bit"],
    ["Jake Shears - Jake Shears (Album) [2012] {MP3 256 kbps}", "MP3 256"],
    ["PJ Harvey - Let England Shake [mp3-256-2011][trfkad]", "MP3 256"],
    ["Sia - This Is Acting (Standard Edition) [2016-Web-MP3-V0(VBR)]", "MP3 V0"],
    ["VA - The Best 101 Love Ballads (2017) MP3 [192 kbps]", "MP3 192"],
    ["Caetano Veloso Discografia Completa MP3 @256", "MP3 256"],
    ["(Folk Rock / Pop) Aztec Two-Step - Naked - 2017, MP3, 320 kbps", "MP3 320"],
    ["A.I. - Sex & Robots [2007/MP3/V0(VBR)]", "MP3 V0"],
    ["Artist - Album (2019) MP3", "MP3 Unstated"],
    ["Artist - Album (2019) MP3 VBR", "MP3 VBR"],
    ["Artist - Album (2019) MP3 64kbps", "MP3 64"],
    ["Artist - Album (2019) MP3 8 kbps", "MP3 8"],
    ["Artist - Album (2019) [MP3 112]", "MP3 112"],
    ["Artist - Best Of MP3 80s Hits", "MP3 Unstated"],
    ["Artist - Album (2019) AAC VBR", "AAC VBR"],
    ["Artist - Album (2019) OGG Vorbis q5", "Vorbis 160"],
    ["Artist - Album (2019) OGG Vorbis Q10", "Vorbis 500"],
    ["Artist - Album (2019) WMA", "WMA Unstated"],
    ["Artist - Album [ALAC 24bit]", "ALAC 24bit"],
    ["Artist - Album [APE]", "APE 16bit"],
    ["Artist - Album [WavPack]", "WavPack 16bit"],
    ["Artist - Album (2019) WAV 24bit", "WAV 24bit"],
    ["Artist - Album (2019) [wav]", "WAV 16bit"],
    ["Wav Artist - Album (2019) FLAC", "FLAC 16bit"],
    ["Artist - Album (2020) [AAC 256]", "AAC 256"],
    ["Adele - 25", null],
    ["The Ape - Opus 101 (1989)", null],
  ])("%s", (title, expected) => {
    const parsed = parseMusicRelease(title);
    expect(parsed.resolution === null ? null : `${parsed.resolution} ${parsed.source}`).toBe(
      expected,
    );
  });

  test("reads year, codec, group and flags", () => {
    expect(parseMusicRelease("Green_Day-Father_Of_All-24-44-WEB-FLAC-2020-OBZEN")).toMatchObject({
      year: 2020,
      codec: "FLAC",
      releaseGroup: "OBZEN",
      hdr: null,
      season: null,
    });
    expect(parseMusicRelease("Taylor Swift - 1989 (2014) FLAC").year).toBe(2014);
    expect(parseMusicRelease("Beck.-.Guero.2005.[2016.Remastered].FLAC").year).toBe(2005);
    expect(parseMusicRelease("Artist - Album PROPER REPACK FLAC")).toMatchObject({
      proper: true,
      repack: true,
      releaseGroup: null,
    });
    expect(parseMusicRelease("Artist - Album [ALAC]").codec).toBe("ALAC");
  });

  test.each(["", "[[[", ")))", "⭐️", "___---"])("never throws on %j", (title) => {
    expect(parseMusicRelease(title).resolution).toBeNull();
    expect(matchMusicRelease(title, violator).matches).toBe(false);
  });
});

describe("matchMusicRelease", () => {
  test.each<[string, AlbumFacts]>([
    ["Depeche Mode - Violator (1990) (UK PBTHAL LP 24-96) [FLAC]", violator],
    ["Depeche Mode - Violator (Deluxe) (1990 Synth pop) [Flac 16-44]", violator],
    ["Depeche Mode - Violator (2016 Deluxe) [FLAC] 88", violator],
    ["(Audiophile) Depeche Mode - Violator [1990^2006][88.2khz-24bit][", violator],
    ["Depeche Mode - Violator (1990) Flac", violator],
    ["Radiohead - OK Computer (1997,2009 Deluxe) [FLAC] 88", computer],
    ["Radiohead - OK Computer [2017 Remastered 24-48] FLAC 88", computer],
    ["Radiohead - OK Computer (1997) [24.96 FLAC] vinyl", computer],
    ["Daft Punk - Random Access Memories (10th Anniversary) [FLAC] 88", memories],
    ["Daft Punk - Random Access Memories [FLAC]", memories],
    ["Kendrick Lamar - GNX (2024) Mp3 320kbps [PMEDIA] ⭐️", gnx],
    ["Metallica - Metallica (Black Album) (1991) [FLAC] 88", metallica],
    ["Metallica - Metallica (The Black Album) (FLAC) [tntvillage]", metallica],
    [
      "Metallica - Metallica [The Black Album] [1991] [Japanese Edition] [FLAC]-Sc4r3cr0w",
      metallica,
    ],
    ["Metallica-Metallica (The Black Album) 1991 ..320kbps (stPaddy)", metallica],
    ["Metallica - Metallica Black Album [320-Bubanee]", metallica],
    ["Metallica (1991) [FLAC]", metallica],
    ["AC/DC - Back In Black (1980) FLAC", facts("AC/DC", "Back in Black")],
    ["ACDC - Back In Black [MP3 320]", facts("AC/DC", "Back in Black")],
    ["P!nk - Funhouse (2008) FLAC", facts("P!nk", "Funhouse")],
    ["Pink - Funhouse (2008) FLAC", facts("P!nk", "Funhouse")],
    ["Sigur Ros - Takk... (2005) [FLAC]", facts("Sigur Rós", "Takk…")],
    ["Jay-Z - 4:44 (Deluxe Edition) (2017) 320", facts("Jay-Z", "4:44")],
    [
      "Metallica - ...And Justice for All (1988) FLAC",
      facts("Metallica", "...And Justice for All"),
    ],
    ["ADELE 25 CD FLAC 2015 PERFECT-GRP", facts("Adele", "25")],
    ["Taylor Swift - 1989 (2014) [FLAC]", facts("Taylor Swift", "1989")],
    ["Ed Sheeran - + (2011) FLAC", facts("Ed Sheeran", "+")],
    ["Beck.-.Guero.2005.[2016.Remastered].24bit.96kHz.LOSSLESS.FLAC", facts("Beck", "Guero")],
    [
      "This_Brutal_World-This_Brutal_World-16BIT-WEB-FLAC-2021-MOONBLOOD",
      facts("This Brutal World", "This Brutal World"),
    ],
    ["Green_Day-Father_Of_All-24-44-WEB-FLAC-2020-OBZEN", facts("Green Day", "Father of All")],
    ["Kid_Cudi-Entergalactic-24BIT-WEBFLAC-2022-NACHOS", facts("Kid Cudi", "Entergalactic")],
    [
      "Jake Shears - Jake Shears (Album) [2012] {MP3 256 kbps}",
      facts("Jake Shears", "Jake Shears"),
    ],
    [
      "PJ Harvey - Let England Shake [mp3-256-2011][trfkad]",
      facts("PJ Harvey", "Let England Shake"),
    ],
    [
      "Sia - This Is Acting (Standard Edition) [2016-Web-MP3-V0(VBR)]",
      facts("Sia", "This Is Acting"),
    ],
    ["John Coltrane - Kulu Se Mama (1965) [EAC-FLAC]", facts("John Coltrane", "Kulu Sé Mama")],
    [
      "Gorillaz - Humanz (Deluxe) - lossless FLAC Tracks - 2017 - CDrip",
      facts("Gorillaz", "Humanz"),
    ],
    ["Barış Manço - Ben Bilirim [1993/FLAC/Lossless/Log]", facts("Barış Manço", "Ben Bilirim")],
    [
      "(Eclectic Progressive Rock) [CD] Peter Hammill - From The Trees - 2017, FLAC (tracks + .cue), lossless",
      facts("Peter Hammill", "From the Trees"),
    ],
    [
      "VA - The Best 101 Love Ballads (2017) MP3 [192 kbps]",
      facts("Various Artists", "The Best 101 Love Ballads", {
        variousArtists: true,
        secondaryTypes: ["Compilation"],
      }),
    ],
  ])("accepts %s", (title, album) => {
    expect(matchMusicRelease(title, album)).toMatchObject({ matches: true, reason: null });
  });

  const twelve = { ...violator, otherTitles: ["Violator The 12 Singles"] };

  test.each<[string, AlbumFacts, string]>([
    [
      "Depeche Mode - Violator  The 12 Singles (2020 Synth  pop) [Flac 16-44]",
      twelve,
      "longer title",
    ],
    ["Depeche Mode - Violator  The 12 Singles (2020 Synth  pop) [Flac 16-44]", violator, "single"],
    ["Radiohead - OK Computer (Instrumentals) (1997) [FLAC 16-44]", computer, "instrumental"],
    ["Radiohead - OK Computer OKNOTOK (2017) FLAC", computer, "do not belong"],
    ["Radiohead - OK Computer Live in Berlin FLAC", computer, "live"],
    ["Radiohead - OK Computer (Karaoke Version) FLAC", computer, "karaoke"],
    ["Various - A Tribute to Radiohead OK Computer FLAC", computer, "tribute"],
    ["Vitamin String Quartet - Radiohead OK Computer FLAC", computer, "do not belong"],
    ["Radiohead - OK Computer (Demos) FLAC", computer, "demo"],
    ["Radiohead - OK Computer (Remixes) FLAC", computer, "remix"],
    ["Metallica - Discography 1983-2023 (FLAC) 88", metallica, "discography"],
    [
      "System Of A Down - Discography [FLAC Songs] [PMEDIA] ⭐️",
      facts("System Of A Down", "Toxicity"),
      "discography",
    ],
    [
      "Led Zeppelin - Studio Discography 1969-1982 (10 albums)(flac)",
      facts("Led Zeppelin", "Led Zeppelin"),
      "discography",
    ],
    [
      "Captain-Discography_1998_-_2001-CD-FLAC-2007-UTP",
      facts("Captain", "Captain"),
      "discography",
    ],
    ["Metallica - Load (1996) FLAC", metallica, "do not belong"],
    ["Metallica FLAC", metallica, "twice"],
    [
      "Led Zeppelin - Led Zeppelin II (1969) FLAC",
      facts("Led Zeppelin", "Led Zeppelin"),
      "do not belong",
    ],
    ["Guru - Jazzmatazz 2 FLAC", facts("Guru", "Jazzmatazz"), "do not belong"],
    ["Depeche Mode - Violator 2 FLAC", violator, "do not belong"],
    [
      "Genesis Owusu - Genesis (2001) FLAC",
      facts("Genesis", "Genesis", { year: 1969 }),
      "do not belong",
    ],
    ["Prince Royce - Purple Rain FLAC", facts("Prince", "Purple Rain"), "do not belong"],
    ["The Mode - Violator FLAC", violator, "artist"],
    ["Depeche Mode - Music for the Masses (Violator) FLAC", violator, "do not belong"],
    ["Depeche Mode - Some Other Record FLAC", violator, "album is not"],
    [
      "Weezer - Weezer (Blue Album) FLAC",
      facts("Weezer", "Weezer", { year: 2001, otherTitles: ["Weezer"] }),
      "year",
    ],
    ["Ed Sheeran - x (tracks + .cue) FLAC", facts("Ed Sheeran", "+"), "album is not"],
  ])("refuses %s", (title, album, reason) => {
    const result = matchMusicRelease(title, album);
    expect(result.matches).toBe(false);
    expect(result.reason?.toLowerCase()).toContain(reason);
  });

  test("lets the album type name the kind", () => {
    const live = facts("Nirvana", "MTV Unplugged in New York", { secondaryTypes: ["Live"] });
    expect(matchMusicRelease("Nirvana - MTV Unplugged in New York (Live) FLAC", live).matches).toBe(
      true,
    );
  });

  test("marks a year no edition has without refusing", () => {
    expect(matchMusicRelease("Depeche Mode - Violator (2001) FLAC", violator)).toEqual({
      matches: true,
      reason: null,
      yearFits: false,
    });
    expect(matchMusicRelease("Depeche Mode - Violator FLAC", violator).yearFits).toBe(true);
  });
});

describe("titles as indexers send them", () => {
  const swift = facts("Taylor Swift", "1989", {
    year: 2014,
    otherTitles: ["1989 (Taylor's Version)"],
  });

  test.each([
    "Taylor Swift - 1989 (Taylor&rsquo;s Version) (2023) FLAC 88",
    "Taylor Swift - 1989 (Taylor&#39;s Version) (2023) FLAC",
    "Taylor Swift - 1989 (Taylor&#x2019;s Version) FLAC",
  ])("decodes entities in %s", (title) => {
    expect(matchMusicRelease(title, swift).reason).toContain("longer title");
  });

  test("reads an escaped ampersand as and", () => {
    const album = facts("Simon and Garfunkel", "Bookends");
    expect(matchMusicRelease("Simon &amp; Garfunkel - Bookends FLAC", album).matches).toBe(true);
  });

  test.each([
    "Metallica - Metallica 1991 (11CD 2021 Remastered Box) FLAC (Jamal The Moroccan)",
    "Metallica - Metallica (1991) [4CD] FLAC",
    "Metallica - Metallica (1991) (Deluxe Boxset) FLAC",
    "Metallica - Metallica (1991) 6 CD FLAC",
  ])("refuses the box %s", (title) => {
    expect(matchMusicRelease(title, metallica).reason).toContain("discography");
  });

  test.each(["2CD", "3CD"])("keeps %s", (discs) => {
    expect(
      matchMusicRelease(`Metallica - Metallica (1991) [${discs}] FLAC`, metallica).matches,
    ).toBe(true);
  });

  test("lets the album title name a box", () => {
    const box = facts("Can", "The Lost Tapes Box");
    expect(matchMusicRelease("Can - The Lost Tapes Box FLAC", box).matches).toBe(true);
  });

  test.each<[string, AlbumFacts]>([
    ["Sigur Ros - Agaetis byrjun FLAC", facts("Sigur Rós", "Ágætis byrjun")],
    ["Sigur Rós - Ágætis byrjun FLAC", facts("Sigur Ros", "Agaetis byrjun")],
    ["Mo - Strasse FLAC", facts("MØ", "Straße")],
    ["Bjorn - Lodz Thor Oeuvre Dordi FLAC", facts("Bjørn", "Łódź Þor Œuvre Ðorđi")],
  ])("spells out letters in %s", (title, album) => {
    expect(matchMusicRelease(title, album).matches).toBe(true);
  });

  test("asks with plain letters first, then as written", () => {
    expect(musicSearchQueries(facts("Sigur Rós", "Ágætis byrjun"))).toEqual([
      "Sigur Ros Agaetis byrjun",
      "Sigur Ros Agætis byrjun",
    ]);
  });

  test.each([
    "Depeche Mode - Violator Flac.",
    "Depeche Mode - Violator Apple Lossless",
    "Depeche Mode - Violator Official FLAC",
    "Depeche Mode - Violator uncompressed HDtracks FLAC",
    "Depeche Mode - Violator Japan Japanese CBR MP3",
    "Depeche Mode - Violator 1990 Electronic",
    "Depeche Mode - Violator FLAC Electronic",
  ])("accepts the harmless words in %s", (title) => {
    expect(matchMusicRelease(title, violator).reason).toBeNull();
  });

  test.each(["Depeche Mode - Violator Electronic FLAC", "Depeche Mode - Violator Apple FLAC"])(
    "refuses %s",
    (title) => {
      expect(matchMusicRelease(title, violator).matches).toBe(false);
    },
  );

  test.each([
    "Artist - Album 24-192",
    "Artist - Album [24bit/96KHz]",
    "Artist - Album (Hi-Res)",
    "Artist - Album 24Bit-96",
    "Artist - Album 96kHz",
  ])("reads %s as 24 bit", (title) => {
    expect(parseMusicRelease(title)).toMatchObject({
      resolution: "FLAC",
      source: "24bit",
      codec: null,
    });
  });

  test.each([
    "Artist - Album 16bit 44.1kHz",
    "Artist - Album 128kbps 44.1kHz",
    "Artist - Album 48kHz",
  ])("gives %s no lossless quality", (title) => {
    expect(parseMusicRelease(title).resolution).toBeNull();
  });
});

describe("qualities", () => {
  test("lists the best first and reads names", () => {
    expect(MUSIC_QUALITIES[0]).toEqual({ resolution: "FLAC", source: "24bit" });
    expect(parseMusicQuality("flac 24bit")).toEqual({ resolution: "FLAC", source: "24bit" });
    expect(parseMusicQuality("1080p BluRay")).toBeNull();
  });

  test.each<[Partial<MeasuredAudio>, string | null]>([
    [{ codec: "FLAC", lossless: true, bitsPerSample: 24 }, "FLAC 24bit"],
    [{ codec: "ALAC", lossless: true, bitsPerSample: 16 }, "ALAC 16bit"],
    [{ codec: "Monkey's Audio", lossless: true, bitsPerSample: 16 }, "APE 16bit"],
    [{ codec: "PCM", extension: "wv", lossless: true, bitsPerSample: 24 }, "WavPack 24bit"],
    [{ codec: "PCM", extension: "wav", lossless: true, bitsPerSample: 16 }, "WAV 16bit"],
    [{ codec: "TTA", lossless: true, bitsPerSample: 16 }, "FLAC 16bit"],
    [{ bitrateKbps: 64 }, "MP3 64"],
    [{ bitrateKbps: 112 }, "MP3 112"],
    [{ bitrateKbps: 118 }, "MP3 128"],
    [{ bitrateKbps: 88, variable: true }, "MP3 96"],
    [{ codec: "Vorbis", bitrateKbps: 499 }, "Vorbis 500"],
    [{ codec: "Vorbis", bitrateKbps: 215 }, "Vorbis 192"],
    [{ codec: "Vorbis", bitrateKbps: 440 }, "Vorbis 320"],
    [{ bitrateKbps: 245, variable: true }, "MP3 V0"],
    [{ bitrateKbps: 190, variable: true }, "MP3 V2"],
    [{ bitrateKbps: 318 }, "MP3 320"],
    [{ bitrateKbps: 250 }, "MP3 256"],
    [{ codec: "AAC", bitrateKbps: 258, variable: true }, "AAC 256"],
    [{ codec: "Opus", bitrateKbps: 155 }, "Opus 160"],
    [{ bitrateKbps: null }, null],
    [{ codec: "unheard" }, null],
  ])("measures %j", (file, expected) => {
    const quality = musicQualityOf({
      codec: "MP3",
      lossless: false,
      bitsPerSample: null,
      bitrateKbps: 320,
      variable: false,
      ...file,
    });
    expect(quality === null ? null : `${quality.resolution} ${quality.source}`).toBe(expected);
  });
});

describe("musicSearchQueries", () => {
  test.each<[AlbumFacts, string[]]>([
    [violator, ["Depeche Mode Violator"]],
    [metallica, ["Metallica 1991"]],
    [facts("AC/DC", "Back in Black"), ["AC DC Back in Black", "ACDC Back in Black"]],
    [facts("Sigur Rós", "( )", { year: 2002 }), ["Sigur Ros 2002"]],
    [facts("P!nk", "Can’t Take Me Home"), ["Pink Cant Take Me Home"]],
  ])("asks for %j", (album, expected) => {
    expect(musicSearchQueries(album)).toEqual(expected);
  });
});
