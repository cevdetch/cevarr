import { afterEach, describe, expect, test } from "bun:test";
import { frames } from "../../src/ui/frames";
import { listView, rememberView } from "../../src/ui/list-view";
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

function request(address: string, cookie = ""): Request {
  return new Request(`http://localhost${address}`, { headers: { cookie } });
}

function cookies(address: string): string[] {
  return rememberView(new Response(""), request(address)).headers.getSetCookie();
}

describe("the view of the libraries", () => {
  test("is a grid until the browser chose, and an address wins", () => {
    expect(listView(request("/movies"))).toBe("grid");
    expect(listView(request("/movies", "cevarr_view=list"))).toBe("list");
    expect(listView(request("/tv?view=grid", "cevarr_view=list"))).toBe("grid");
    expect(listView(request("/movies?view=<b>", "cevarr_view=x"))).toBe("grid");
  });

  test("is remembered only when an address asks for one", () => {
    expect(cookies("/movies")).toEqual([]);
    expect(cookies("/movies?view=other")).toEqual([]);
    expect(cookies("/movies?view=list")).toEqual([
      "cevarr_view=list; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax",
    ]);
  });
});

test("the search over all libraries shows small pictures", async () => {
  const app = await boot();
  const film = app.addMovie("Record of a film", "2000-01-01", true);
  app.addSeries("Record without a poster", true);
  const album = app.addAlbum("Record", "2000-01-01", true);
  app.db.run("UPDATE items SET poster_path = '/aB1.jpg' WHERE id = ?", [film]);
  const { html } = await app.get("/search?q=record");
  expect(html).toContain('class="thumb" src="/posters/w92/aB1.jpg"');
  expect(html).toContain(`class="thumb thumb--square" src="/music/${String(album)}/cover"`);
  expect(html).toContain('<span class="thumb"></span>');
});

describe("a library as a grid", () => {
  test("shows a poster, or a mark without one, with the box that selects the title", async () => {
    const app = await boot();
    const film = app.addMovie("Film", "2000-01-01", true);
    app.addMovie("Bare", "2000-01-01", true);
    app.db.run("UPDATE items SET poster_path = '/aB1.jpg' WHERE id = ?", [film]);
    const { html } = await app.get("/movies");

    expect(html.match(/<li class="frame">/gu)).toHaveLength(2);
    expect(html.match(/<img src="[^"]*"/gu)).toEqual(['<img src="/posters/w342/aB1.jpg"']);
    expect(html).toContain('aria-label="Select Film"');
    expect(html).not.toContain("<table");
  });

  test("an album shows its cover", async () => {
    const app = await boot();
    const album = app.addAlbum("Record", "2000-01-01", true);
    const { html } = await app.get("/music");
    expect(html).toContain(`<img src="/music/${String(album)}/cover"`);
    expect(html).toContain("frame__picture--square");
  });

  test("the switch keeps the filter and the words", async () => {
    const app = await boot();
    app.addSeries("Show", true);
    const { html } = await app.get("/tv?filter=monitored&query=show");
    expect(html).toContain('href="/tv?filter=monitored&amp;offset=0&amp;query=show&amp;view=list"');
    const list = await app.get("/tv?filter=monitored&query=show&view=list");
    expect(list.html).toContain("<table");
    expect(list.html).not.toContain('class="frame"');
  });

  test("a title cannot add markup", () => {
    const html = frames([
      { href: "/movies/1", title: "<b>", picture: '/x"y', icon: "movies", facts: ["<i>"], marks: "" },
    ]);
    expect(html).not.toContain("<b>");
    expect(html).not.toContain("<i>");
    expect(html).not.toContain('x"y');
  });
});
