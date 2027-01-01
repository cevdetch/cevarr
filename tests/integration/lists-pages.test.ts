import { afterEach, describe, expect, test } from "bun:test";
import { createAuthService } from "../../src/core/auth/auth";
import { addMember, listMembers } from "../../src/core/auth/members";
import { createImportListRepository } from "../../src/core/lists/repository";
import { TmdbError } from "../../src/core/metadata/types";
import type { MetadataProvider, TmdbListResult } from "../../src/core/metadata/types";
import { bootLibraryApp, flashOf } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";

const apps: LibraryApp[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) {
    app.close();
  }
});

const unused = async (): Promise<never> => {
  throw new Error("not used");
};

function fakeMetadata(options: {
  readonly list?: () => Promise<TmdbListResult>;
  readonly collection?: () => Promise<TmdbListResult>;
}): MetadataProvider {
  return {
    searchMovies: unused,
    getMovie: unused,
    searchSeries: unused,
    getSeries: unused,
    getSeasonEpisodes: unused,
    getMovieExternalIds: unused,
    getSeriesExternalIds: unused,
    findById: unused,
    getList: options.list ?? unused,
    getCollection: options.collection ?? unused,
  };
}

async function boot(metadata: MetadataProvider): Promise<LibraryApp> {
  const app = await bootLibraryApp({ metadata, modules: ["movies", "tv", "anime"] });
  apps.push(app);
  return app;
}

describe("Settings -> Lists admin pages (Step 1: preview only)", () => {
  test("validates forms, prevents duplicates, and handles create/edit/delete", async () => {
    const app = await boot(fakeMetadata({}));
    const movieFolder = app.library.addRootFolder("movies", "/media/movies");
    const tvFolder = app.library.addRootFolder("tv", "/media/tv");

    const initial = await app.get("/settings?section=lists");
    expect(initial.status).toBe(200);
    expect(initial.html).toContain("No lists yet");
    expect(initial.html).toContain("Settings → Metadata");

    const badCollection = await app.post("/settings/lists", [
      ["name", "Wrong"],
      ["source", "tmdb_collection"],
      ["externalId", "9"],
      ["module", "tv"],
    ]);
    expect(flashOf(badCollection)).toContain("movies only");

    const badFolder = await app.post("/settings/lists", [
      ["name", "Mismatch"],
      ["source", "tmdb_list"],
      ["externalId", "42"],
      ["module", "movies"],
      ["rootFolderId", String(tvFolder.id)],
    ]);
    expect(flashOf(badFolder)).toContain("does not belong");

    const created = await app.post("/settings/lists", [
      ["name", "Sci-Fi List"],
      ["source", "tmdb_list"],
      ["externalId", "https://www.themoviedb.org/list/42-sci-fi"],
      ["module", "movies"],
      ["rootFolderId", String(movieFolder.id)],
      ["monitored", "on"],
    ]);
    expect(flashOf(created)).toContain("List saved.");
    const repo = createImportListRepository(app.db);
    const [saved] = repo.listAll();
    expect(saved?.externalId).toBe("42");
    expect(saved?.enabled).toBe(false);

    const duplicate = await app.post("/settings/lists", [
      ["name", "Dup"],
      ["source", "tmdb_list"],
      ["externalId", "42"],
      ["module", "movies"],
    ]);
    expect(flashOf(duplicate)).toContain("already saved");

    const editPage = await app.get(`/settings/lists/${String(saved?.id)}/edit`);
    expect(editPage.status).toBe(200);
    expect(editPage.html).toContain("Sci-Fi List");

    const deleted = await app.post(`/settings/lists/${String(saved?.id)}/delete`, []);
    expect(flashOf(deleted)).toContain("List removed.");
    expect(repo.listAll()).toEqual([]);
  });

  test("previews without adding items, preserves preview on empty/error, and clears preview on target change", async () => {
    let mode: "ok" | "empty" | "error" = "ok";
    const app = await boot(
      fakeMetadata({
        list: async () => {
          if (mode === "error") {
            throw new TmdbError("boom", 500);
          }
          if (mode === "empty") {
            return { id: "42", name: "Empty", entries: [], truncated: false };
          }
          return {
            id: "42",
            name: "Sci-Fi <script>x</script>",
            truncated: false,
            entries: [
              { id: "10", type: "movie", title: "Arrival <b>1</b>", year: 2016, posterPath: null },
              { id: "20", type: "movie", title: "Existing Movie", year: 2020, posterPath: null },
              { id: "30", type: "series", title: "A Series", year: 2024, posterPath: null },
            ],
          };
        },
        collection: async () => ({
          id: "9",
          name: "Dune Collection",
          truncated: false,
          entries: [{ id: "438631", type: "movie", title: "Dune", year: 2021, posterPath: null }],
        }),
      }),
    );
    app.settings.set("metadata.tmdbApiKey", "fake-key");
    const movieFolder = app.library.addRootFolder("movies", "/media/movies");
    const existingMovie = app.addMovie("Existing Movie");
    app.db.run("UPDATE items SET provider_id = '20' WHERE id = ?", [existingMovie]);
    const repo = createImportListRepository(app.db);
    const saved = repo.create({
      name: "Sci-Fi List",
      source: "tmdb_list",
      externalId: "42",
      module: "movies",
      rootFolderId: movieFolder.id,
      qualityProfileId: null,
      monitored: true,
      enabled: false,
    });

    const previewRes = await app.post(`/settings/lists/${String(saved.id)}/preview`, []);
    expect(previewRes.status).toBe(200);
    const previewHtml = await previewRes.text();
    expect(previewHtml).toContain("Sci-Fi &lt;script&gt;x&lt;/script&gt;");
    expect(previewHtml).not.toContain("<script>x</script>");
    expect(previewHtml).toContain("Arrival &lt;b&gt;1&lt;/b&gt;");
    expect(previewHtml).toContain(
      "1 would add · 1 already in library · 0 in another library · 0 deleted earlier · 1 wrong kind.",
    );
    expect(repo.findById(saved.id)?.previewedIds).toEqual(["10"]);
    expect(app.db.query("SELECT id FROM items").all()).toHaveLength(1);

    mode = "empty";
    const emptyRes = await app.post(`/settings/lists/${String(saved.id)}/preview`, []);
    expect(flashOf(emptyRes)).toContain("That list is empty.");
    expect(repo.findById(saved.id)?.previewedIds).toEqual(["10"]);

    mode = "error";
    const errorRes = await app.post(`/settings/lists/${String(saved.id)}/preview`, []);
    expect(flashOf(errorRes)).toContain("Nothing was changed.");
    expect(repo.findById(saved.id)?.previewedIds).toEqual(["10"]);

    const badEnable = await app.post(`/settings/lists/${String(saved.id)}`, [
      ["name", "Dune Set"],
      ["source", "tmdb_collection"],
      ["externalId", "https://www.themoviedb.org/collection/9-dune"],
      ["module", "movies"],
      ["rootFolderId", String(movieFolder.id)],
      ["monitored", "on"],
      ["enabled", "on"],
    ]);
    expect(flashOf(badEnable)).toContain("Preview this list before switching it on.");
    expect(repo.findById(saved.id)?.enabled).toBe(false);

    const updated = await app.post(`/settings/lists/${String(saved.id)}`, [
      ["name", "Dune Set"],
      ["source", "tmdb_collection"],
      ["externalId", "https://www.themoviedb.org/collection/9-dune"],
      ["module", "movies"],
      ["rootFolderId", String(movieFolder.id)],
      ["monitored", "on"],
    ]);
    expect(flashOf(updated)).toContain("List updated.");
    expect(repo.findById(saved.id)?.previewedIds).toBeNull();

    const collectionPreview = await app.post(`/settings/lists/${String(saved.id)}/preview`, []);
    expect(await collectionPreview.text()).toContain("Dune Collection");
    expect(repo.findById(saved.id)?.previewedIds).toEqual(["438631"]);

    const nowEnabled = await app.post(`/settings/lists/${String(saved.id)}`, [
      ["name", "Dune Set"],
      ["source", "tmdb_collection"],
      ["externalId", "9"],
      ["module", "movies"],
      ["rootFolderId", String(movieFolder.id)],
      ["monitored", "on"],
      ["enabled", "on"],
    ]);
    expect(flashOf(nowEnabled)).toContain("List updated.");
    expect(repo.findById(saved.id)?.enabled).toBe(true);
  });

  test("preserves special characters and entity-like text in attributes without double-escaping on edit", async () => {
    const app = await boot(fakeMetadata({}));
    app.library.addRootFolder("movies", "/media/movies");
    const name = 'Tom & Jerry\'s "Best" &copy;';

    await app.post("/settings/lists", [
      ["name", name],
      ["source", "tmdb_list"],
      ["externalId", "42"],
      ["module", "movies"],
    ]);
    const repo = createImportListRepository(app.db);
    const [saved] = repo.listAll();
    expect(saved?.name).toBe(name);

    const escaped = "Tom &amp; Jerry&#039;s &quot;Best&quot; &amp;copy;";
    const listPage = await app.get("/settings?section=lists");
    expect(listPage.html).toContain(`aria-label="Preview ${escaped}"`);
    expect(listPage.html).toContain(`aria-label="Edit ${escaped}"`);
    expect(listPage.html).toContain(`aria-label="Delete ${escaped}"`);
    expect(listPage.html).toContain(`data-confirm="Remove the list ${escaped}?"`);
    expect(listPage.html).not.toContain("&amp;amp;");
    expect(listPage.html).not.toContain("&amp;#039;");
    expect(listPage.html).not.toContain("&amp;quot;");

    const editPage = await app.get(`/settings/lists/${String(saved?.id)}/edit`);
    expect(editPage.html).toContain(`value="${escaped}"`);
    expect(editPage.html).not.toContain("&amp;amp;");
    expect(editPage.html).not.toContain("&amp;#039;");
    expect(editPage.html).not.toContain("&amp;quot;");

    const updated = await app.post(`/settings/lists/${String(saved?.id)}`, [
      ["name", name],
      ["source", "tmdb_list"],
      ["externalId", "42"],
      ["module", "movies"],
    ]);
    expect(flashOf(updated)).toContain("List updated.");
    expect(repo.findById(saved?.id ?? 0)?.name).toBe(name);
  });

  test("keeps a disabled library selectable on edit without moving the list or clearing its preview", async () => {
    const app = await bootLibraryApp({ metadata: fakeMetadata({}), modules: ["movies"] });
    apps.push(app);
    app.library.addRootFolder("movies", "/media/movies");
    const tvFolder = app.library.addRootFolder("tv", "/media/tv");
    const repo = createImportListRepository(app.db);
    const saved = repo.create({
      name: "Saved TV List",
      source: "tmdb_list",
      externalId: "88",
      module: "tv",
      rootFolderId: tvFolder.id,
      qualityProfileId: null,
      monitored: true,
      enabled: false,
    });
    repo.savePreview(saved.id, ["101"], "2026-01-01T00:00:00.000Z");

    const editPage = await app.get(`/settings/lists/${String(saved.id)}/edit`);
    expect(editPage.status).toBe(200);
    expect(editPage.html).toMatch(/<option[^>]*value="tv"[^>]*selected/u);

    const updated = await app.post(`/settings/lists/${String(saved.id)}`, [
      ["name", "Renamed TV List"],
      ["source", "tmdb_list"],
      ["externalId", "88"],
      ["module", "tv"],
      ["rootFolderId", String(tvFolder.id)],
      ["monitored", "on"],
    ]);
    expect(flashOf(updated)).toContain("List updated.");
    const after = repo.findById(saved.id);
    expect(after?.name).toBe("Renamed TV List");
    expect(after?.module).toBe("tv");
    expect(after?.rootFolderId).toBe(tvFolder.id);
    expect(after?.previewedIds).toEqual(["101"]);
    expect(after?.previewedAt).toBe("2026-01-01T00:00:00.000Z");

    // Creating a new list for a disabled library is still refused.
    const refused = await app.post("/settings/lists", [
      ["name", "New TV"],
      ["source", "tmdb_list"],
      ["externalId", "99"],
      ["module", "tv"],
    ]);
    expect(flashOf(refused)).toContain("active movie or series library");
  });

  test("blocks member access to every list route", async () => {
    const app = await bootLibraryApp({ auth: true, metadata: fakeMetadata({}), modules: ["movies", "tv"] });
    apps.push(app);
    const auth = createAuthService();
    await addMember(app.db, "sam", "first-secret");
    const [sam] = listMembers(app.db);
    if (sam === undefined) {
      throw new Error("missing member");
    }
    const session = auth.createSession(app.db, sam.id);
    const headers = { cookie: `cevarr_session=${session.sessionId}; cevarr_csrf=${session.csrfToken}` };
    const checks = await Promise.all([
      app.get("/settings?section=lists", headers),
      app.post("/settings/lists", [], headers),
      app.get("/settings/lists/1/edit", headers),
      app.post("/settings/lists/1", [], headers),
      app.post("/settings/lists/1/preview", [], headers),
      app.post("/settings/lists/1/sync", [], headers),
      app.post("/settings/lists/1/delete", [], headers),
    ]);
    expect(checks.map((res) => ("status" in res ? res.status : 0))).toEqual([403, 403, 403, 403, 403, 403, 403]);
  });
});
