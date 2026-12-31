import { afterEach, expect, test } from "bun:test";
import type { Release } from "../../src/core/indexers/types";
import { rankReleases } from "../../src/core/releases";
import { bootLibraryApp } from "../fixtures/library-app";
import type { LibraryApp } from "../fixtures/library-app";
import { listSnapshots } from "../../src/core/undo";

const apps: LibraryApp[] = [];
const LIST = "/settings?section=custom-formats";

afterEach(() => {
  for (const app of apps.splice(0)) {
    app.close();
  }
});

async function boot(): Promise<{ readonly app: LibraryApp; readonly profile: number }> {
  const app = await bootLibraryApp({ modules: ["movies"] });
  apps.push(app);
  const [profile] = app.releases.listQualityProfilesByMediaType("movies");
  if (profile === undefined) {
    throw new Error("no movie profile");
  }
  return { app, profile: profile.id };
}

function group(name: string, value: string, score: number): object {
  return {
    name,
    trash_scores: { default: score },
    specifications: [
      {
        implementation: "ReleaseGroupSpecification",
        negate: false,
        required: false,
        fields: { value: `^(${value})$` },
      },
    ],
  };
}

function release(title: string): Release {
  return {
    title,
    size: 5_000_000_000,
    seeders: 5,
    leechers: 0,
    peers: 5,
    infohash: null,
    guid: null,
    indexer: "x",
    category: null,
    publishDate: null,
    link: null,
  };
}

async function send(app: LibraryApp, path: string, fields: Record<string, string>): Promise<string> {
  const response = await app.post(path, Object.entries(fields));
  const html = await response.text();
  return html;
}

const IMPORT = "/settings/custom-formats/import";
const PAIR = JSON.stringify([group("Good groups", "GOOD", 100), group("Bad groups", "BAD", -10_000)]);

function scoresOf(app: LibraryApp, profile: number): readonly unknown[] {
  return (app.releases.findQualityProfile(profile)?.formatScores ?? []).map(({ name, score, refuses }) => [
    name,
    score,
    refuses === true,
  ]);
}

test("an import gives the chosen profile its scores, and what is far below zero is refused", async () => {
  const { app, profile } = await boot();
  await send(app, IMPORT, {
    origin: "radarr",
    json: PAIR,
    [`profile_${String(profile)}`]: "on",
  });
  expect(scoresOf(app, profile)).toEqual([
    ["Bad groups", 0, true],
    ["Good groups", 100, false],
  ]);
  const { html } = await app.get(LIST);
  expect(html).toContain("Release group is GOOD");
  expect(html).toContain(": refused");

  const stored = app.releases.findQualityProfile(profile);
  if (stored === null) {
    throw new Error("no profile");
  }
  const ranked = rankReleases(
    ["Film.2020.2160p.BluRay.x265-BAD", "Film.2020.720p.HDTV.x264-BAD", "Film.2020.1080p.WEB-DL.x264-GOOD"].map(
      (title) => release(title),
    ),
    {
      profile: stored,
      originalLanguage: "en",
      blocklistedTitles: new Set(),
      indexerPriority: () => 0,
      preferredProtocol: "torrent",
      now: () => new Date(),
    },
  );
  expect(ranked.map(({ accepted, reason, refusal }) => [accepted, reason, refusal])).toEqual([
    [true, null, null],
    [false, "720p HDTV is not in the profile", "profile"],
    [false, 'Refused by the custom format "Bad groups"', "profile"],
  ]);
});

test("a format that is there stays, unless it may be replaced", async () => {
  const { app, profile } = await boot();
  const fields = { origin: "radarr", json: PAIR };
  await send(app, IMPORT, fields);
  expect(scoresOf(app, profile)).toEqual([]);

  const other = JSON.stringify(group("Good groups", "BETTER", 100));
  const again = await send(app, IMPORT, { ...fields, json: other });
  expect(again).toContain("There is a format with this name already.");
  const pattern = (): string | undefined =>
    app.releases.listCustomFormats().find(({ name }) => name === "Good groups")?.conditions[0]?.value;
  expect(pattern()).toBe("^(GOOD)$");

  await send(app, IMPORT, { ...fields, json: other, replace: "on" });
  expect(pattern()).toBe("^(BETTER)$");
});

test("what cannot be read is said, and the form keeps what was typed", async () => {
  const { app } = await boot();
  expect(await send(app, IMPORT, { origin: "", json: PAIR })).toContain("Choose whether the formats were written for");
  expect(await send(app, IMPORT, { origin: "sonarr", json: "" })).toContain(
    "Choose a file or paste the JSON of a format.",
  );
  const broken = await send(app, IMPORT, { origin: "sonarr", json: "{ <b>" });
  expect(broken).toContain("The pasted text: This is not JSON.");
  expect(broken).toContain("{ &lt;b&gt;");
});

test("a deleted format comes back with its scores", async () => {
  const { app, profile } = await boot();
  await send(app, IMPORT, {
    origin: "radarr",
    json: PAIR,
    [`profile_${String(profile)}`]: "on",
  });
  const before = scoresOf(app, profile);
  const bad = app.releases.listCustomFormats().find(({ name }) => name === "Bad groups");
  await send(app, `/settings/custom-formats/${String(bad?.id)}/delete`, {});
  expect(scoresOf(app, profile)).toHaveLength(1);
  const token = listSnapshots().find(({ kind }) => kind === "customFormat")?.token;
  await send(app, `/undo/${String(token)}`, {});
  expect(scoresOf(app, profile)).toEqual(before);
});

test("a taken name is refused, and editing keeps more conditions than the form starts with", async () => {
  const { app } = await boot();
  const conditions = Array.from({ length: 14 }, (_, index) => ({
    field: "releaseGroup" as const,
    operator: "is" as const,
    value: `G${String(index)}`,
    optional: true,
  }));
  const { id } = app.releases.createCustomFormat({ name: "Many", conditions });
  const taken = await send(app, "/settings/custom-formats", { name: "Many" });
  expect(taken).toContain("There is already a format named Many.");

  const fields = Object.fromEntries(
    conditions.flatMap(({ field, operator, value }, index) => [
      [`field_${String(index)}`, field],
      [`operator_${String(index)}`, operator],
      [`value_${String(index)}`, value],
      [`need_${String(index)}`, "one"],
    ]),
  );
  await send(app, `/settings/custom-formats/${String(id)}/edit`, { name: "Many", ...fields });
  expect(app.releases.findCustomFormat(id)?.conditions).toEqual(conditions);
});

test("a profile saves what it refuses", async () => {
  const { app, profile } = await boot();
  const { id } = app.releases.createCustomFormat({
    name: "Extras",
    conditions: [{ field: "title", operator: "contains", value: "extras" }],
  });
  const path = `/settings/quality-profiles/${String(profile)}`;
  app.releases.setProfileFormatScores(profile, [{ formatId: id, score: 0, refuses: true }]);
  const { html } = await app.get(path);
  expect(html).toMatch(new RegExp(`name="formatRefuse_${String(id)}"[^>]* checked`, "u"));
});
