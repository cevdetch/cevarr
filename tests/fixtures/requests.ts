/* eslint-disable eslint/require-await -- the stubbed source answers at once */
import { expect } from "bun:test";
import { createAuthService } from "../../src/core/auth/auth";
import { addMember, listMembers } from "../../src/core/auth/members";
import type { EpisodeDetails, MetadataProvider, MovieSearchResult, SeriesDetails } from "../../src/core/metadata/types";
import { bootLibraryApp, flashOf } from "./library-app";
import type { AppOptions, LibraryApp } from "./library-app";

const auth = createAuthService();
const MOVIES = new Map([
  ["11", "Alien <1>"],
  ["12", "Alien Two"],
  ["13", "Alien Three"],
]);

function unasked(): never {
  throw new Error("not asked");
}

function movie(id: string): MovieSearchResult {
  return {
    id,
    title: MOVIES.get(id) ?? unasked(),
    year: 1979,
    overview: "In space <no one> hears",
    posterPath: id === "11" ? "/alien11.jpg" : null,
  };
}

function season(seasonNumber: number): SeriesDetails["seasons"][number] {
  return {
    seasonNumber,
    title: `Season ${String(seasonNumber)}`,
    overview: "",
    posterPath: null,
  };
}

function episode(seasonNumber: number): EpisodeDetails {
  return {
    seasonNumber,
    episodeNumber: 1,
    title: "Pilot",
    airDate: "2025-08-12",
    runtime: 50,
    overview: "",
    stillPath: null,
  };
}

/** TMDB with three movies, and a series that has the number of the first. */
export function tmdb(isDown = (): boolean => false): MetadataProvider {
  const show = { id: "11", name: "Alien Show", firstAirDate: "2025-08-12", overview: "", posterPath: null };
  return {
    searchMovies: async () => (isDown() ? unasked() : [...MOVIES.keys()].map((id) => movie(id))),
    getMovie: async (id) => ({
      ...(isDown() ? unasked() : movie(id)),
      runtime: 100,
      releaseDate: null,
      studio: "",
      certification: "",
      originalLanguage: "en",
      titles: [],
    }),
    searchSeries: async () => [show],
    getSeries: async () => ({
      ...show,
      originalLanguage: "en",
      titles: [],
      seasons: [season(0), season(1), season(2)],
    }),
    getSeasonEpisodes: async (_id, number) => [episode(number)],
    getMovieExternalIds: async () => unasked(),
    getSeriesExternalIds: async () => unasked(),
    findById: async () => unasked(),
    getList: async () => unasked(),
    getCollection: async () => unasked(),
  };
}

export interface Visitor {
  readonly id: string;
  readonly read: (path: string) => Promise<string>;
  /** Asks for a title and returns the message that follows. */
  readonly ask: (library: string, providerId: string) => Promise<string>;
  readonly withdraw: (id: number) => Promise<string>;
  /** Enters where messages on the phone go to. */
  readonly saveTopic: (topic: string) => Promise<string>;
  readonly sendTest: () => Promise<string>;
}

export interface RequestsApp {
  readonly app: LibraryApp;
  readonly sam: Visitor;
  readonly kim: Visitor;
}

/** The app with two members, Sam and Kim. A request without their session is the admin's. */
export async function bootRequests(options: AppOptions = {}): Promise<RequestsApp> {
  const app = await bootLibraryApp({ metadata: tmdb(), ...options });
  await auth.createAdmin(app.db, "admin", "correct-horse");
  await addMember(app.db, "kim", "first-secret");
  await addMember(app.db, "sam", "first-secret");
  const visitors = listMembers(app.db).map(({ id }): Visitor => {
    const headers = { cookie: `cevarr_session=${auth.createSession(app.db, id).sessionId}` };
    const send = async (path: string, form: readonly (readonly [string, string])[]): Promise<string> => {
      const response = await app.post(path, form, headers);
      expect(response.headers.get("location")).toBe(path.startsWith("/account") ? "/account" : "/requests");
      return flashOf(response);
    };
    return {
      id,
      read: async (path) => {
        const { status, html } = await app.get(path, headers);
        expect(status).toBe(200);
        return html;
      },
      ask: async (library, providerId) => {
        const message = await send("/requests", [
          ["library", library],
          ["providerId", providerId],
        ]);
        return message;
      },
      withdraw: async (requestId) => {
        const message = await send("/requests/withdraw", [["id", String(requestId)]]);
        return message;
      },
      saveTopic: async (topic) => {
        const message = await send("/account/notifications", [["topic", topic]]);
        return message;
      },
      sendTest: async () => {
        const message = await send("/account/notifications/test", []);
        return message;
      },
    };
  });
  const [kim, sam] = visitors;
  if (kim === undefined || sam === undefined) {
    throw new Error("no members");
  }
  return { app, sam, kim };
}

export function countOfRequests(app: LibraryApp): number {
  return app.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM requests").get()?.n ?? -1;
}

export function setNumber(app: LibraryApp, itemId: number, providerId: string): void {
  app.db.run("UPDATE items SET provider_id = ? WHERE id = ?", [providerId, itemId]);
}
