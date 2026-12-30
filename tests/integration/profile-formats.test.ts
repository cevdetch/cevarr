import { afterEach, expect, test } from "bun:test";
import { listSnapshots, purgeSnapshot } from "../../src/core/undo";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";

const apps: LibraryApp[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) {
    app.close();
  }
});

async function boot(): Promise<LibraryApp> {
  const app = await bootLibraryApp({ modules: ["movies", "books"] });
  apps.push(app);
  return app;
}

function profileOf(app: LibraryApp, library: "movies" | "ebooks"): number {
  const [profile] = app.releases.listQualityProfilesByMediaType(library);
  if (profile === undefined) {
    throw new Error(`no profile for ${library}`);
  }
  return profile.id;
}

test("formats about the picture are offered to video profiles only", async () => {
  const app = await boot();
  // The formats every new install starts with.
  for (const { id } of app.releases.listCustomFormats()) {
    app.releases.deleteCustomFormat(id);
  }
  const hdr = app.releases.createCustomFormat({
    name: "HDR10",
    conditions: [{ field: "hdr", operator: "is", value: "HDR10" }],
  });
  const film = await app.get(`/settings/quality-profiles/${String(profileOf(app, "movies"))}`);
  expect(film.html).toContain('aria-label="Score of HDR10"');

  const ebooks = profileOf(app, "ebooks");
  const path = `/settings/quality-profiles/${String(ebooks)}`;
  const none = await app.get(path);
  expect(none.html).not.toContain("Score of HDR10");
  expect(none.html).toContain("The custom formats are all about video.");

  app.releases.createCustomFormat({
    name: "Retail",
    conditions: [{ field: "title", operator: "contains", value: "retail" }],
  });
  const retail = await app.get(path);
  expect(retail.html).toContain('aria-label="Score of Retail"');
  expect(retail.html).not.toContain("Score of HDR10");

  // Books name their file type where a film names its picture.
  for (const [name, field, value] of [
    ["Epub", "resolution", "EPUB"],
    ["Full HD", "resolution", "1080p"],
    ["Web", "source", "web-dl"],
    ["Hevc", "codec", "HEVC"],
  ] as const) {
    app.releases.createCustomFormat({ name, conditions: [{ field, operator: "is", value }] });
  }
  const mixed = await app.get(path);
  expect(mixed.html).toContain('aria-label="Score of Epub"');
  for (const name of ["Full HD", "Web", "Hevc"]) {
    expect(mixed.html).not.toContain(`Score of ${name}"`);
  }

  // A score given before stays in sight, or it could never be taken off.
  app.releases.setProfileFormatScores(ebooks, [{ formatId: hdr.id, score: 5 }]);
  const scored = await app.get(path);
  expect(scored.html).toContain('aria-label="Score of HDR10"');
});

test("the undo history says when there is nothing to undo", async () => {
  // The undo store is shared by every app of a test run.
  for (const { token } of listSnapshots()) {
    purgeSnapshot(token);
  }
  const app = await boot();
  const { html } = await app.get("/recently-deleted");
  expect(html).toContain("Nothing to undo");
  expect(html).not.toContain("<th>Expires</th>");
});
