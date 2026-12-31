import { afterEach, describe, expect, test } from "bun:test";
import { createLogger } from "../../src/core";
import { createAuthService } from "../../src/core/auth/auth";
import { addMember, listMembers } from "../../src/core/auth/members";
import { excludeDeletedItem } from "../../src/core/lists/exclusions";
import { createImportListRepository } from "../../src/core/lists/repository";
import { syncImportList } from "../../src/core/lists/sync";
import { TRAKT_CLIENT_ID_KEY } from "../../src/core/lists/trakt";
import type { TraktFetch } from "../../src/core/lists/trakt";
import type { MetadataProvider } from "../../src/core/metadata/types";
import type { RequestSources } from "../../src/core/requests/types";
import { bootLibraryApp, flashOf } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";

const SECRET_ID = "trakt-secret-client-id-9876543210";
const apps: LibraryApp[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) {
    app.close();
  }
});

const unused = async (): Promise<never> => {
  throw new Error("not used");
};

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

function fakeMetadata(): MetadataProvider {
  return {
    searchMovies: unused,
    getMovie: async (id) => ({
      id,
      title: `Movie ${id}`,
      year: 2024,
      overview: "",
      posterPath: null,
      runtime: 100,
      releaseDate: "2024-01-01",
      studio: "",
      certification: "",
      originalLanguage: "en",
      titles: [],
    }),
    searchSeries: unused,
    getSeries: async (id) => ({
      id,
      name: `Show ${id}`,
      firstAirDate: "2024-01-01",
      overview: "",
      posterPath: null,
      network: "",
      status: "Returning Series",
      originalLanguage: "en",
      titles: [],
      seasons: [],
    }),
    getSeasonEpisodes: async () => [],
    getMovieExternalIds: async () => ({ imdbId: null }),
    getSeriesExternalIds: async () => ({ tvdbId: null, imdbId: null }),
    findById: unused,
    getList: unused,
    getCollection: unused,
  };
}

async function boot(traktFetch: TraktFetch, auth = false): Promise<LibraryApp> {
  const app = await bootLibraryApp({ auth, metadata: fakeMetadata(), modules: ["movies", "tv"], traktFetch });
  apps.push(app);
  return app;
}

describe("Trakt lists and watchlists (Settings -> Lists)", () => {
  test("off means off: hides Trakt sources and refuses Trakt lists when Client ID is unset", async () => {
    let calls = 0;
    const app = await boot(async () => {
      calls += 1;
      return Response.json([]);
    });
    app.library.addRootFolder("movies", "/media/movies");

    const page = await app.get("/settings?section=lists");
    expect(page.status).toBe(200);
    expect(page.html).toContain('id="trakt"');
    expect(page.html).toContain("off");
    expect(page.html).not.toContain('value="trakt_list"');
    expect(page.html).not.toContain('value="trakt_watchlist"');

    const refused = await app.post("/settings/lists", [
      ["name", "Blocked"],
      ["source", "trakt_list"],
      ["externalId", "https://trakt.tv/users/alice/lists/sci-fi"],
      ["module", "movies"],
    ]);
    expect(flashOf(refused)).toContain("Trakt Client ID");
    expect(createImportListRepository(app.db).listAll()).toEqual([]);
    expect(calls).toBe(0);
  });

  test("masks saved Client ID, validates input, keeps on blank submit, and handles removal cleanly", async () => {
    const app = await boot(async () => Response.json([]));
    app.library.addRootFolder("movies", "/media/movies");

    const empty = await app.post("/settings/lists/trakt", [["clientId", "   "]]);
    expect(flashOf(empty)).toContain("Enter a Trakt Client ID");

    const withSpace = await app.post("/settings/lists/trakt", [["clientId", "bad key"]]);
    expect(flashOf(withSpace)).toContain("without spaces");

    const withControl = await app.post("/settings/lists/trakt", [["clientId", "bad\u0007key"]]);
    expect(flashOf(withControl)).toContain("printable characters");

    const saved = await app.post("/settings/lists/trakt", [["clientId", SECRET_ID]]);
    expect(flashOf(saved)).toContain("Trakt Client ID saved.");

    const masked = app.settings.mask(TRAKT_CLIENT_ID_KEY);
    expect(masked).not.toBeNull();
    expect(masked).not.toContain(SECRET_ID);

    const page = await app.get("/settings?section=lists");
    expect(page.html).toContain(masked ?? "");
    expect(page.html).not.toContain(SECRET_ID);
    expect(page.html).toContain('value="trakt_list"');
    expect(page.html).toContain('value="trakt_watchlist"');

    const kept = await app.post("/settings/lists/trakt", [["clientId", ""]]);
    expect(flashOf(kept)).toContain("unchanged");
    expect(app.settings.getSecret(TRAKT_CLIENT_ID_KEY)).toBe(SECRET_ID);

    const createTrakt = await app.post("/settings/lists", [
      ["name", "Alice Picks"],
      ["source", "trakt_list"],
      ["externalId", "https://trakt.tv/users/alice/lists/picks"],
      ["module", "movies"],
    ]);
    expect(flashOf(createTrakt)).toContain("List saved.");
    const repo = createImportListRepository(app.db);
    const [existing] = repo.listAll();
    if (existing === undefined) {
      throw new Error("missing list");
    }

    const removed = await app.post("/settings/lists/trakt/remove", []);
    expect(flashOf(removed)).toContain("Trakt Client ID removed.");
    expect(app.settings.getSecret(TRAKT_CLIENT_ID_KEY) ?? "").toBe("");

    const afterRemove = await app.get("/settings?section=lists");
    expect(afterRemove.html).toContain("Add a Trakt Client ID below before previewing or syncing saved Trakt lists.");
    expect(afterRemove.html).not.toContain('value="trakt_list"');

    const newRefused = await app.post("/settings/lists", [
      ["name", "Second"],
      ["source", "trakt_list"],
      ["externalId", "1234"],
      ["module", "movies"],
    ]);
    expect(flashOf(newRefused)).toContain("Trakt Client ID");

    // Existing Trakt list remains editable even after Client ID is removed.
    const editPage = await app.get(`/settings/lists/${String(existing.id)}/edit`);
    expect(editPage.html).toContain('value="trakt_list"');
    const renamed = await app.post(`/settings/lists/${String(existing.id)}`, [
      ["name", "Alice Renamed"],
      ["source", "trakt_list"],
      ["externalId", "users/alice/lists/picks"],
      ["module", "movies"],
    ]);
    expect(flashOf(renamed)).toContain("List updated.");
    expect(repo.findById(existing.id)?.name).toBe("Alice Renamed");
  });

  test("blocks member access to Trakt Client ID routes", async () => {
    const app = await boot(async () => Response.json([]), true);
    const auth = createAuthService();
    await addMember(app.db, "sam", "first-secret");
    const [sam] = listMembers(app.db);
    if (sam === undefined) {
      throw new Error("missing member");
    }
    const session = auth.createSession(app.db, sam.id);
    const headers = { cookie: `cevarr_session=${session.sessionId}; cevarr_csrf=${session.csrfToken}` };
    const saveRes = await app.post("/settings/lists/trakt", [["clientId", SECRET_ID]], headers);
    const removeRes = await app.post("/settings/lists/trakt/remove", [], headers);
    expect([saveRes.status, removeRes.status]).toEqual([403, 403]);
    expect(app.settings.getSecret(TRAKT_CLIENT_ID_KEY) ?? "").toBe("");
  });

  test("previews and syncs Trakt movie lists and series watchlists with exclusions and error safety", async () => {
    let movieMode: "preview" | "sync" | "empty" | "private" | "forbidden" = "preview";
    let traktCalls = 0;
    const app = await boot(async (input) => {
      traktCalls += 1;
      const url = requestUrl(input);
      if (url.includes("/users/alice/lists/sci-fi/items/movie")) {
        if (movieMode === "empty") {
          return Response.json([]);
        }
        if (movieMode === "private") {
          return new Response(`private ${SECRET_ID}`, { status: 401 });
        }
        if (movieMode === "forbidden") {
          return new Response(`invalid ${SECRET_ID}`, { status: 403 });
        }
        if (movieMode === "sync") {
          return Response.json([
            { movie: { title: "Arrival", year: 2016, ids: { tmdb: 10 } } },
            { movie: { title: "Unpreviewed", year: 2025, ids: { tmdb: 99 } } },
          ]);
        }
        return Response.json([
          { movie: { title: "Arrival <script>x</script>", year: 2016, ids: { tmdb: 10 } } },
          { movie: { title: "Deleted", year: 2020, ids: { tmdb: 20 } } },
        ]);
      }
      if (url.includes("/lists/98765/items/movie")) {
        return Response.json([{ movie: { title: "Dune", year: 2021, ids: { tmdb: 438_631 } } }]);
      }
      if (url.includes("/users/bob/watchlist/shows")) {
        return Response.json([
          { show: { title: "Severance", year: 2022, ids: { tmdb: 95_396 } } },
          { show: { title: "Deleted Show", year: 2021, ids: { tmdb: 777 } } },
        ]);
      }
      return new Response("not found", { status: 404 });
    });
    app.settings.set(TRAKT_CLIENT_ID_KEY, SECRET_ID);
    const movieFolder = app.library.addRootFolder("movies", "/media/movies");
    const tvFolder = app.library.addRootFolder("tv", "/media/tv");
    excludeDeletedItem(app.db, { provider: "tmdb", providerId: "20", type: "movie", title: "Deleted" });
    excludeDeletedItem(app.db, { provider: "tmdb", providerId: "777", type: "series", title: "Deleted Show" });

    await app.post("/settings/lists", [
      ["name", "Alice Sci-Fi"],
      ["source", "trakt_list"],
      ["externalId", "https://trakt.tv/users/alice/lists/sci-fi"],
      ["module", "movies"],
      ["rootFolderId", String(movieFolder.id)],
      ["monitored", "on"],
    ]);
    await app.post("/settings/lists", [
      ["name", "Bob Shows"],
      ["source", "trakt_watchlist"],
      ["externalId", "bob"],
      ["module", "tv"],
      ["rootFolderId", String(tvFolder.id)],
      ["monitored", "on"],
    ]);
    await app.post("/settings/lists", [
      ["name", "Numeric List"],
      ["source", "trakt_list"],
      ["externalId", "98765"],
      ["module", "movies"],
      ["rootFolderId", String(movieFolder.id)],
      ["monitored", "on"],
    ]);
    const repo = createImportListRepository(app.db);
    const [movieList, showList, numericList] = repo.listAll();
    if (movieList === undefined || showList === undefined || numericList === undefined) {
      throw new Error("missing saved Trakt lists");
    }
    expect(movieList.externalId).toBe("users/alice/lists/sci-fi");
    expect(showList.externalId).toBe("users/bob/watchlist");
    expect(numericList.externalId).toBe("lists/98765");

    // Previewing Trakt works without a TMDB key; saving Edit unchanged works for numeric lists too.
    const numPreview = await app.post(`/settings/lists/${String(numericList.id)}/preview`, []);
    expect(numPreview.status).toBe(200);
    const numEditPage = await app.get(`/settings/lists/${String(numericList.id)}/edit`);
    expect(numEditPage.html).toContain('value="lists/98765"');
    const numEnabled = await app.post(`/settings/lists/${String(numericList.id)}`, [
      ["name", "Numeric List"],
      ["source", "trakt_list"],
      ["externalId", numericList.externalId],
      ["module", "movies"],
      ["rootFolderId", String(movieFolder.id)],
      ["monitored", "on"],
      ["enabled", "on"],
    ]);
    expect(flashOf(numEnabled)).toContain("List updated.");
    expect(repo.findById(numericList.id)?.enabled).toBe(true);

    const previewRes = await app.post(`/settings/lists/${String(movieList.id)}/preview`, []);
    expect(previewRes.status).toBe(200);
    const previewHtml = await previewRes.text();
    expect(previewHtml).toContain("Trakt list · users/alice/lists/sci-fi");
    expect(previewHtml).toContain("Arrival &lt;script&gt;x&lt;/script&gt;");
    expect(previewHtml).not.toContain("<script>x</script>");
    expect(previewHtml).not.toContain(SECRET_ID);
    expect(repo.findById(movieList.id)?.previewedIds).toEqual(["10"]);

    await app.post(`/settings/lists/${String(movieList.id)}`, [
      ["name", "Alice Sci-Fi"],
      ["source", "trakt_list"],
      ["externalId", "users/alice/lists/sci-fi"],
      ["module", "movies"],
      ["rootFolderId", String(movieFolder.id)],
      ["monitored", "on"],
      ["enabled", "on"],
    ]);

    // Syncing a Trakt list without a TMDB API key stops upfront without calling Trakt or TMDB.
    const callsBeforeNoTmdb = traktCalls;
    const noTmdbSync = await app.post(`/settings/lists/${String(movieList.id)}/sync`, []);
    expect(flashOf(noTmdbSync)).toContain("Add a TMDB API key under Settings → Metadata first.");
    expect(traktCalls).toBe(callsBeforeNoTmdb);
    expect(repo.findById(movieList.id)?.lastSyncedAt).toBeNull();

    app.settings.set("metadata.tmdbApiKey", "tmdb-test-key");

    movieMode = "sync";
    const syncRes = await app.post(`/settings/lists/${String(movieList.id)}/sync`, []);
    expect(flashOf(syncRes)).toContain("Added 1 title.");
    const syncedAt = repo.findById(movieList.id)?.lastSyncedAt;
    expect(syncedAt).not.toBeNull();
    expect(app.library.findItemByProvider("tmdb", "10", "movie")).not.toBeNull();
    expect(app.library.findItemByProvider("tmdb", "99", "movie")).toBeNull();

    movieMode = "empty";
    const emptyRes = await app.post(`/settings/lists/${String(movieList.id)}/sync`, []);
    expect(flashOf(emptyRes)).toContain("That list is empty.");
    expect(repo.findById(movieList.id)?.lastSyncedAt).toBe(syncedAt);

    movieMode = "private";
    const privateRes = await app.post(`/settings/lists/${String(movieList.id)}/sync`, []);
    expect(flashOf(privateRes)).toContain("private");
    expect(flashOf(privateRes)).not.toContain("rejected the Client ID");
    expect(flashOf(privateRes)).not.toContain(SECRET_ID);
    expect(repo.findById(movieList.id)?.lastSyncedAt).toBe(syncedAt);

    movieMode = "forbidden";
    const forbiddenRes = await app.post(`/settings/lists/${String(movieList.id)}/sync`, []);
    expect(flashOf(forbiddenRes)).toContain("Trakt rejected the Client ID.");
    expect(flashOf(forbiddenRes)).not.toContain(SECRET_ID);
    expect(repo.findById(movieList.id)?.lastSyncedAt).toBe(syncedAt);

    const showPreview = await app.post(`/settings/lists/${String(showList.id)}/preview`, []);
    expect(await showPreview.text()).toContain("Severance");
    expect(repo.findById(showList.id)?.previewedIds).toEqual(["95396"]);

    // Submitting the exact pre-filled Edit form value ("users/bob/watchlist") enables the watchlist cleanly.
    const showEditPage = await app.get(`/settings/lists/${String(showList.id)}/edit`);
    expect(showEditPage.html).toContain('value="users/bob/watchlist"');
    const showEnabledRes = await app.post(`/settings/lists/${String(showList.id)}`, [
      ["name", "Bob Shows"],
      ["source", "trakt_watchlist"],
      ["externalId", showList.externalId],
      ["module", "tv"],
      ["rootFolderId", String(tvFolder.id)],
      ["monitored", "on"],
      ["enabled", "on"],
    ]);
    expect(flashOf(showEnabledRes)).toContain("List updated.");
    const logLines: string[] = [];
    const logger = createLogger({
      level: "debug",
      sink: (line) => {
        logLines.push(line);
      },
    });
    const enabledShows = repo.findById(showList.id);
    if (enabledShows === null) {
      throw new Error("missing show list");
    }
    const sources: RequestSources = new Map([
      [
        "tv",
        {
          hint: "",
          search: async () => [],
          lookup: async () => null,
          itemId: () => null,
          add: async (providerId) => {
            const id = app.addSeries(`Show ${providerId}`);
            app.db.run("UPDATE items SET provider_id = ? WHERE id = ?", [providerId, id]);
            return { ok: true };
          },
        },
      ],
    ]);
    const outcome = await syncImportList(
      {
        db: app.db,
        settings: app.settings,
        logger,
        metadata: fakeMetadata(),
        sources,
        traktFetch: async () => Response.json([{ show: { title: "Severance", year: 2022, ids: { tmdb: 95_396 } } }]),
      },
      enabledShows,
    );
    expect(outcome).toEqual({ ok: true, added: 1, skipped: 0, capped: 0, failed: 0 });
    expect(logLines.join("\n")).not.toContain(SECRET_ID);
  });
});
