import { afterEach, describe, expect, test } from "bun:test";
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

describe("a file that is not there", () => {
  test("is called No file, without a warning, when nothing searches for it", async () => {
    const app = await boot();
    app.addMovie("Film", "2000-01-01", false);
    const { html } = await app.get("/movies?filter=missing");

    expect(html).toContain("Film");
    expect(html).toMatch(/badge--neutral" data-badge-status="missing">\s*No file\s*</u);
    expect(html).toContain("No file, not wanted");
  });

  test("is called wanted again once it is monitored", async () => {
    const app = await boot();
    app.addMovie("Film", "2000-01-01", true);
    const { html } = await app.get("/movies");

    expect(html).toMatch(/badge--warning" data-badge-status="wanted">\s*wanted\s*</u);
    expect(html).not.toContain('data-badge-status="missing"');
  });

  test("keeps its warning on an episode that is out and searched for", async () => {
    const app = await boot();
    const show = app.addSeries("Show", true);
    const season = app.addSeason(show, 1);
    app.addEpisode({ seriesId: show, seasonId: season, number: 1 });
    const { html } = await app.get(`/tv/${String(show)}`);

    expect(html).toMatch(/badge--warning" data-badge-status="wanted">\s*Missing\s*</u);
  });

  test("Help says it is out", async () => {
    const app = await boot();
    const { html } = await app.get("/help");

    expect(html).toContain("Out, and without a file.");
  });
});
