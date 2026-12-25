import { afterEach, describe, expect, test } from "bun:test";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";

const apps: LibraryApp[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) {
    app.close();
  }
});

async function boot(): Promise<LibraryApp> {
  const app = await bootLibraryApp();
  apps.push(app);
  return app;
}

/** A series with one aired episode and a file whose name says no episode. */
function stopped(
  app: LibraryApp,
  title = "Show <1>",
  monitor = true,
): { readonly seriesId: number; readonly fileId: number; readonly episodeId: number } {
  const seriesId = app.addSeries(title, monitor);
  const seasonId = app.addSeason(seriesId, 1);
  const episodeId = app.addEpisode({ seriesId, seasonId, number: 1 });
  const fileId = app.addFile(seriesId, `${title} home video.mkv`);
  return { seriesId, fileId, episodeId };
}

const NAME = "Show &lt;1&gt;";

describe("a series with a file that cannot be placed", () => {
  test("is named on the dashboard with a link to linking the file", async () => {
    const app = await boot();
    const { seriesId, fileId } = stopped(app);

    const { html } = await app.get("/");
    expect(html).toContain(`${NAME}: a file is not linked to its episodes`);
    expect(html).toContain(`href="/tv/${String(seriesId)}/files/${String(fileId)}/episodes"`);
    expect(html).not.toContain("Show <1>");
  });

  test("leads to the series when it has several such files", async () => {
    const app = await boot();
    const { seriesId } = stopped(app);
    app.addFile(seriesId, "another.mkv");

    const { html } = await app.get("/");
    expect(html).toContain("files are not linked to their episodes");
    expect(html).toContain(`href="/tv/${String(seriesId)}">Open the series`);
  });

  test("is counted with the others, and each is named on Wanted", async () => {
    const app = await boot();
    const first = stopped(app);
    const second = stopped(app, "Other");

    const dashboard = await app.get("/");
    expect(dashboard.html).toContain("2 series have files that are not linked");
    expect(dashboard.html).toContain('href="/wanted"');
    const wanted = await app.get("/wanted");
    for (const { seriesId, fileId } of [first, second]) {
      expect(wanted.html).toContain(
        `href="/tv/${String(seriesId)}/files/${String(fileId)}/episodes"`,
      );
    }
    expect(wanted.html).toContain(`${NAME}: a file is not linked`);
    expect(wanted.html).toContain("Other: a file is not linked");
    expect(wanted.html).not.toContain("Everything monitored and released is on disk");
  });

  test("is marked in the TV list", async () => {
    const app = await boot();
    const { seriesId } = stopped(app);

    const { html } = await app.get("/tv");
    expect(html).toContain(`aria-label="File not linked: ${NAME}"`);
    expect(html).toContain(`href="/tv/${String(seriesId)}"`);
  });

  test("says nothing of a series that is not monitored", async () => {
    const app = await boot();
    stopped(app, "Show <1>", false);

    for (const path of ["/", "/wanted", "/tv"]) {
      // eslint-disable-next-line eslint/no-await-in-loop -- a few pages
      const { html } = await app.get(path);
      expect(html).not.toContain("File not linked");
    }
  });

  test("says nothing once the file is linked", async () => {
    const app = await boot();
    const { seriesId, fileId, episodeId } = stopped(app);

    const linked = await app.post(`/tv/${String(seriesId)}/files/${String(fileId)}/episodes`, [
      ["episodes", String(episodeId)],
    ]);
    expect(linked.status).toBeLessThan(400);
    for (const path of ["/", "/wanted", "/tv"]) {
      // eslint-disable-next-line eslint/no-await-in-loop -- a few pages
      const { html } = await app.get(path);
      expect(html).not.toContain("File not linked");
    }
  });
});
