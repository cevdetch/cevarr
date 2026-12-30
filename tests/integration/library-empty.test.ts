import { afterEach, describe, expect, test } from "bun:test";
import { libraryListPage } from "../../src/ui/library-views";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";

const apps: LibraryApp[] = [];

async function boot(): Promise<LibraryApp> {
  const app = await bootLibraryApp();
  apps.push(app);
  return app;
}

afterEach(() => {
  for (const app of apps.splice(0)) {
    app.close();
  }
});

const EMPTY = [
  ["/movies", "movies", "Add a movie"],
  ["/tv", "series", "Add a series"],
  ["/music", "albums", "Add music"],
] as const;

describe("an empty list", () => {
  test.each(EMPTY)("%s offers to add when the library is empty", async (path, plural, add) => {
    const app = await boot();
    const { html } = await app.get(`${path}?filter=wanted`);

    expect(html).toContain(`No ${plural} yet`);
    expect(html).toContain(add);
  });

  test.each([
    ["monitored", "No monitored movies"],
    ["wanted", "No wanted movies"],
    ["missing", "No movies without a file and not wanted"],
    ["downloading", "No downloading movies"],
  ])("names the %s filter and links to everything", async (filter, title) => {
    const app = await boot();
    const id = app.addMovie("Film", "2999-01-01", false);
    if (filter === "missing") {
      app.addFile(id, "Film.mkv", {});
    }
    const { html } = await app.get(`/movies?filter=${filter}`);

    expect(html).toContain(title);
    expect(html).not.toContain("No movies yet");
    expect(html).toContain('href="/movies">Show all movies</a>');
    expect(html).not.toContain(">Add a movie</a></div></article>");
  });

  test.each(EMPTY)("%s names the filter and the words", async (path, plural) => {
    const app = await boot();
    app.addMovie("Film", "2000-01-01", true);
    app.addSeries("Show", true);
    app.addAlbum("Record", "2000-01-01", true);
    const { html } = await app.get(`${path}?filter=wanted&query=zzz`);

    expect(html).toContain(`No wanted ${plural} match &quot;zzz&quot;`);
    expect(html).toContain(`href="${path}">Show all ${plural}</a>`);
  });

  test("an offset past the end leads back to the first page", async () => {
    const app = await boot();
    app.addMovie("Film", "2000-01-01", true);
    const { html } = await app.get("/movies?filter=wanted&offset=100");

    expect(html).toContain("No movies on this page");
    expect(html).toContain('href="/movies?filter=wanted&amp;offset=0">Show the first page</a>');
    expect(html).not.toContain("Showing 101");
  });
});

describe("a list that failed to load", () => {
  test.each(EMPTY.slice(0, 2))("%s does not call the library empty", async (path, plural) => {
    const app = await boot();
    app.db.run("ALTER TABLE media_files RENAME TO media_files_away");
    const failed = await app.get(path);

    expect(failed.html).toContain("Failed to load library.");
    expect(failed.html).not.toContain(`No ${plural} yet`);

    app.db.run("ALTER TABLE media_files_away RENAME TO media_files");
    const back = await app.get(path);
    expect(back.html).toContain(`No ${plural} yet`);
  });

  // The music list shares the page and has no way of its own to fail softly.
  test("the shared list page says only that loading failed", () => {
    const html = libraryListPage({
      module: "music",
      view: "list",
      title: "Music",
      itemLabel: "album",
      itemLabelPlural: "albums",
      addLabel: "Add music",
      filter: "all",
      query: null,
      items: [],
      total: 0,
      librarySize: 0,
      limit: 50,
      offset: 0,
      error: "Failed to load library.",
    });

    expect(html).toContain("Failed to load library.");
    expect(html).not.toContain("No albums yet");
  });
});
