import { afterEach, describe, expect, test } from "bun:test";
import type { MetadataProvider } from "../../../src/core/metadata/types";
import { createSubtitleRepository } from "../../../src/modules/subtitles/repository";
import type { VideoFile } from "../../../src/modules/subtitles/repository";
import { createTitleIds } from "../../../src/modules/subtitles/title-ids";
import type { TitleIdLookup } from "../../../src/modules/subtitles/title-ids";
import { createSubtitleLibrary, videoOf } from "../../fixtures/subtitles";

const DAY_MS = 24 * 60 * 60 * 1000;
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

interface Setup {
  readonly video: VideoFile;
  readonly asked: string[];
  readonly clock: { now: number };
  readonly answer: { imdbId: string | null; tvdbId: number | null; fails: boolean };
  readonly lookup: (video: VideoFile) => Promise<TitleIdLookup>;
}

async function setup(): Promise<Setup> {
  const library = createSubtitleLibrary();
  cleanups.push(library.close);
  const itemId = library.addMovie("Arrival");
  await library.importVideo(itemId);
  const clock = { now: Date.now() };
  const video = createSubtitleRepository(library.db, () => clock.now).findVideo(
    videoOf(library.db, itemId).id,
  );
  if (video === null) {
    throw new Error("expected a video");
  }
  const asked: string[] = [];
  const answer = {
    imdbId: "tt2543164" as string | null,
    tvdbId: null as number | null,
    fails: false,
  };
  // eslint-disable-next-line eslint/require-await -- the provider is asynchronous
  const external = async (
    kind: string,
  ): Promise<{ imdbId: string | null; tvdbId: number | null }> => {
    asked.push(kind);
    if (answer.fails) {
      throw new Error("TMDB is down");
    }
    return { imdbId: answer.imdbId, tvdbId: answer.tvdbId };
  };
  const metadata = {
    // eslint-disable-next-line typescript/promise-function-async -- forwards to an async call
    getMovieExternalIds: () => external("movie"),
    // eslint-disable-next-line typescript/promise-function-async -- forwards to an async call
    getSeriesExternalIds: () => external("series"),
  } as unknown as MetadataProvider;
  const lookup = createTitleIds({ db: library.db, metadata, now: () => clock.now });
  return { video, asked, clock, answer, lookup };
}

describe("title ids", () => {
  test.each([["tt2543164"], [null]])("keeps the answer %p for 30 days", async (imdbId) => {
    const { video, asked, clock, answer, lookup } = await setup();
    answer.imdbId = imdbId;

    const first = await lookup(video);
    clock.now += 29 * DAY_MS;
    const kept = await lookup(video);
    expect(first.ids).toEqual({ imdbId, tvdbId: null });
    expect(kept.ids).toEqual({ imdbId, tvdbId: null });
    expect(asked).toEqual(["movie"]);
    clock.now += 2 * DAY_MS;
    await lookup(video);
    expect(asked).toEqual(["movie", "movie"]);
  });

  test("prefers the TVDB id of the library", async () => {
    const { video, asked, answer, lookup } = await setup();
    answer.tvdbId = 1;

    const found = await lookup({ ...video, type: "series", tvdbId: 81_189 });

    expect(found.ids).toEqual({ imdbId: "tt2543164", tvdbId: 81_189 });
    expect(asked).toEqual(["series"]);
  });

  test("gives what is at hand when TMDB cannot be asked, and asks again", async () => {
    const { video, asked, answer, lookup } = await setup();
    answer.fails = true;

    const found = await lookup({ ...video, tvdbId: 81_189 });
    await lookup(video);

    expect(found.ids).toEqual({ imdbId: null, tvdbId: 81_189 });
    expect(found.error).toBeInstanceOf(Error);
    expect(asked).toHaveLength(2);
  });
});
