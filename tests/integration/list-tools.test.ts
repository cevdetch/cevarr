import { afterEach, describe, expect, test } from "bun:test";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";

const opened: LibraryApp[] = [];

afterEach(() => {
  for (const app of opened.splice(0)) {
    app.close();
  }
});

async function boot(): Promise<LibraryApp> {
  const app = await bootLibraryApp();
  opened.push(app);
  app.addMovie("Arrival");
  return app;
}

/** The control that phones show in place of the fields and selection tools. */
function fold(html: string): string {
  return /<details class="list-tools">.*?<\/details>/su.exec(html)?.[0] ?? "";
}

function summary(html: string): string {
  return /<summary[^>]*>(?<words>.*?)<\/summary>/su.exec(fold(html))?.groups?.words?.trim() ?? "";
}

describe.each(["/wanted", "/movies"])("the list at %s", (path) => {
  test("keeps the fields and selection tools behind one closed control", async () => {
    const app = await boot();

    const { html } = await app.get(path);

    expect(fold(html)).toContain('role="search"');
    expect(fold(html)).toContain("data-select-all");
    expect(fold(html)).toContain("data-select-none");
    expect(fold(html)).not.toContain("<details open");
  });

  test("marks the bar of the selection and the list it stays in reach of", async () => {
    const app = await boot();

    const { html } = await app.get(path);

    expect(html).toContain('class="card bulk-list"');
    expect(html).toMatch(/class="[^"]*\bbulk-bar\b[^"]*"/u);
    expect(html).toContain('class="selection-count"');
  });
});

describe("what the control says is active", () => {
  test("names the filter and the order on Wanted", async () => {
    const app = await boot();

    const plain = await app.get("/wanted");
    const filtered = await app.get("/wanted?query=arr&sort=title");

    expect(summary(plain.html)).toBe("Filter and select");
    expect(summary(filtered.html)).toBe("Filter and select: &quot;arr&quot;, by title");
  });

  test("names the search on a library list, escaped", async () => {
    const app = await boot();

    const plain = await app.get("/movies");

    expect(summary(plain.html)).toBe("Search and select");
    const { html } = await app.get(`/movies?query=${encodeURIComponent("<b>")}`);
    expect(summary(html)).toContain("&lt;b&gt;");
    expect(summary(html)).not.toContain("<b>");
  });

  test("offers no selection when the view has no rows", async () => {
    const app = await boot();

    const pages = await Promise.all(
      ["/wanted?query=nothing", "/movies?query=nothing"].map(async (path) => app.get(path)),
    );

    for (const { html } of pages) {
      expect(fold(html)).toContain('role="search"');
      expect(fold(html)).not.toContain("data-select-all");
    }
  });

  test("keeps the unmonitor form of the wanted filter in the control", async () => {
    const app = await boot();

    const { html } = await app.get("/movies?filter=wanted");

    expect(fold(html)).toContain('action="/settings/library/unmonitor-wanted"');
  });
});
