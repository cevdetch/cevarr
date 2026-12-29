import { describe, expect, test } from "bun:test";
import { chooseEdition, createMusicBrainzClient, MusicBrainzError } from "../../src/core/metadata/musicbrainz";
import type { Edition, MusicBrainzClient } from "../../src/core/metadata/musicbrainz";
import type { RequestQueue } from "../../src/core/metadata/request-queue";

interface Setup {
  readonly client: MusicBrainzClient;
  readonly urls: string[];
  readonly agents: string[];
  readonly waits: number[];
  readonly urgent: boolean[];
}

function setup(replies: (Response | Error)[]): Setup {
  const urls: string[] = [];
  const agents: string[] = [];
  const waits: number[] = [];
  const urgent: boolean[] = [];
  const queue: RequestQueue = {
    run: async (task, options) => {
      urgent.push(options?.urgent === true);
      return task();
    },
  };
  const client = createMusicBrainzClient({
    userAgent: () => "Cevarr/0.0.0",
    queue,
    baseUrl: "http://mb.test",
    sleep: async (ms) => {
      waits.push(ms);
    },
    fetch: (async (url: string, init: RequestInit) => {
      urls.push(url);
      agents.push(new Headers(init.headers).get("user-agent") ?? "");
      const reply = replies.shift() ?? new Error("no reply left");
      if (reply instanceof Error) {
        throw reply;
      }
      return reply;
    }) as typeof globalThis.fetch,
  });
  return { client, urls, agents, waits, urgent };
}

const json = (body: unknown): Response => Response.json(body);
const busy = (headers: Record<string, string> = {}): Response =>
  new Response("<html>busy</html>", { status: 503, headers });

const credit = [
  { name: "One", joinphrase: " & ", artist: { id: "a1", name: "One" } },
  { name: "Two", joinphrase: "", artist: { id: "a2", name: "Two" } },
];

function group(id: string): Record<string, unknown> {
  return { id, title: `Title ${id}`, "primary-type": "Album", "secondary-types": [] };
}

function edition(id: string, counts: [string, number][], extra: Partial<Edition> = {}): Edition {
  return {
    id,
    title: id,
    disambiguation: "",
    status: "Official",
    date: "1990-03-19",
    country: null,
    barcode: null,
    media: counts.map(([format, trackCount], index) => ({
      position: index + 1,
      format,
      trackCount,
    })),
    ...extra,
  };
}

function track(id: string, video = false): Record<string, unknown> {
  return {
    id,
    title: id,
    position: 1,
    length: null,
    "artist-credit": credit,
    recording: { id: `rec-${id}`, video, length: 1000 },
  };
}

function medium(position: number, format: string, ...titles: string[]): Record<string, unknown> {
  const tracks = titles.map((title) => track(title, title === "clip"));
  return { position, format, "track-count": tracks.length, tracks };
}

describe("musicbrainz client", () => {
  test("escapes the search query and reads hits", async () => {
    const { client, urls, agents, urgent } = setup([
      json({
        artists: [
          {
            id: "a1",
            name: "AC/DC",
            "sort-name": "AC/DC",
            country: "AU",
            area: { name: "Australia" },
            "life-span": { begin: "1973", end: null },
            score: 100,
          },
        ],
      }),
    ]);
    const hits = await client.searchArtists("AC/DC (live)", { urgent: true });
    expect(new URL(urls[0] ?? "").searchParams.get("query")).toBe(String.raw`ac\/dc \(live\)`);
    expect(agents).toEqual(["Cevarr/0.0.0"]);
    expect(urgent).toEqual([true]);
    expect(hits[0]).toEqual({
      id: "a1",
      name: "AC/DC",
      sortName: "AC/DC",
      disambiguation: "",
      type: null,
      country: "AU",
      area: "Australia",
      activeFrom: "1973",
      activeTo: null,
      score: 100,
    });
  });

  test("returns the surviving id of a merged artist with its aliases", async () => {
    const { client } = setup([json({ id: "new", name: "N", aliases: [{ name: "M" }] })]);
    const artist = await client.getArtist("old");
    expect(artist.id).toBe("new");
    expect(artist.aliases).toEqual(["M"]);
  });

  test("reads every page of release groups", async () => {
    const { client, urls } = setup([
      json({ "release-group-count": 2, "release-groups": [group("g1")] }),
      json({ "release-group-count": 2, "release-groups": [group("g2")] }),
    ]);
    const groups = await client.listReleaseGroups("a1");
    expect(groups.map((entry) => entry.id)).toEqual(["g1", "g2"]);
    expect(urls[1]).toContain("release-group-status=website-default&limit=100&offset=1");
  });

  test("searches albums by title, by artist and by both in one request", async () => {
    const { client, urls } = setup([json({ "release-groups": [{ ...group("g1"), "artist-credit": credit }] })]);
    const albums = await client.searchAlbums("Live OR (Dead)");
    expect(albums.map(({ id, artistCredit }) => [id, artistCredit])).toEqual([["g1", "One & Two"]]);
    expect(new URL(urls[0] ?? "").searchParams.get("query")).toBe(
      String.raw`primarytype:(album OR ep) AND ((artist:"live or \(dead\)" AND NOT secondarytype:*)^4 OR ` +
        String.raw`releasegroup:"live or \(dead\)" OR (releasegroup:(live or \(dead\)) AND artist:(live or \(dead\))))`,
    );
  });

  test("joins the artist credit of a release group", async () => {
    const { client } = setup([json({ ...group("g1"), "artist-credit": credit })]);
    const result = await client.getReleaseGroup("g1");
    expect(result.artistCredit).toBe("One & Two");
    expect(result.artists).toEqual([
      { id: "a1", name: "One" },
      { id: "a2", name: "Two" },
    ]);
  });

  test("lists editions with their media", async () => {
    const { client } = setup([
      json({
        "release-count": 1,
        releases: [
          {
            id: "r1",
            title: "R",
            barcode: "",
            media: [{ position: 1, format: null, "track-count": 9 }],
          },
        ],
      }),
    ]);
    const [first] = await client.listEditions("g1");
    expect(first?.media).toEqual([{ position: 1, format: null, trackCount: 9 }]);
    expect(first?.barcode).toBeNull();
  });

  test("leaves out video discs, video tracks, data tracks and SACD layers", async () => {
    const { client } = setup([
      json({
        id: "r1",
        title: "R",
        "artist-credit": credit,
        media: [
          { ...medium(1, "Hybrid SACD (CD layer)", "cd"), "data-tracks": [track("data")] },
          medium(2, "Hybrid SACD (SACD layer, multichannel)", "sacd"),
          medium(3, "DVD", "dvd"),
          medium(4, "CD", "clip", "song"),
        ],
      }),
    ]);
    const result = await client.getEdition("r1");
    expect(result.tracks.map((entry) => [entry.disc, entry.trackId])).toEqual([
      [1, "cd"],
      [4, "song"],
    ]);
    expect(result.tracks[0]?.lengthMs).toBe(1000);
    expect(result.tracks[0]?.artistCredit).toBe("One & Two");
  });

  test("retries with growing waits and honours Retry-After", async () => {
    const { client, waits, urls } = setup([
      busy(),
      new Error("reset"),
      busy({ "retry-after": "30" }),
      new Response("", { status: 429 }),
      json({ id: "a1", name: "N" }),
    ]);
    await client.getArtist("a1");
    expect(urls).toHaveLength(5);
    expect(waits).toEqual([1000, 2000, 30_000, 8000]);
  });

  test("gives up after four retries", async () => {
    const { client, urls } = setup([busy(), busy(), busy(), busy(), busy()]);
    const error = await client.getArtist("a1").catch((error_: unknown) => error_);
    expect(error).toBeInstanceOf(MusicBrainzError);
    expect(error).toMatchObject({ status: 503 });
    expect(urls).toHaveLength(5);
  });

  test("tries more often when MusicBrainz asks for a short wait only", async () => {
    const soon = Array.from({ length: 12 }, () => busy({ "retry-after": "1" }));
    const { client, urls, waits } = setup([...soon, busy({ "retry-after": "1" })]);
    const error: unknown = await client.getArtist("x").catch((error_: unknown) => error_);
    expect(error).toMatchObject({ status: 503 });
    expect(urls).toHaveLength(13);
    expect(new Set(waits)).toEqual(new Set([1000]));
  });

  test("does not retry other errors and rejects unreadable answers", async () => {
    const missing = setup([new Response("{}", { status: 404 })]);
    await expect(missing.client.getArtist("a1")).rejects.toMatchObject({ status: 404 });
    const broken = setup([json({ name: "no id" })]);
    await expect(broken.client.getArtist("a1")).rejects.toMatchObject({ status: 502 });
  });
});

describe("choosing an edition", () => {
  test("takes the most common count, then digital, then CD, then the earliest", () => {
    const deluxe = edition("deluxe", [["Digital Media", 15]]);
    const vinyl = edition("vinyl", [['12" Vinyl', 9]], { date: "1990" });
    const later = edition("later", [["CD", 9]], { date: "2006-03-31" });
    const sacd = edition("sacd", [
      ["Hybrid SACD (CD layer)", 9],
      ["Hybrid SACD (SACD layer)", 9],
      ["DVD", 25],
    ]);
    const digital = edition("digital", [["Digital Media", 9]], { date: null });
    expect(chooseEdition([deluxe, vinyl, later, sacd, digital])?.id).toBe("digital");
    expect(chooseEdition([deluxe, vinyl, later, sacd])?.id).toBe("sacd");
  });

  test("takes a clean edition only when there is no other", () => {
    const clean = edition("clean", [["Digital Media", 9]], {
      date: "1990",
      disambiguation: "clean",
    });
    const uncensored = edition("uncensored", [["CD", 9]], { disambiguation: "uncensored" });
    expect(chooseEdition([clean, uncensored])?.id).toBe("uncensored");
    expect(chooseEdition([clean])?.id).toBe("clean");
  });

  test("ignores editions that are not official", () => {
    expect(chooseEdition([edition("boot", [["CD", 9]], { status: "Bootleg" })])).toBeNull();
    expect(chooseEdition([])).toBeNull();
  });
});
