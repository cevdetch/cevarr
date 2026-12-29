import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Elysia } from "elysia";
import { createLogger, createReleasesRepository, createSettingsService, runMigrations } from "../../src/core";
import type { QualityProfile } from "../../src/core";
import { qualityName } from "../../src/core/releases/known-qualities";
import { withSettingsRoutes } from "../../src/ui/routes/settings-routes";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { discardLogLine } from "../fixtures/logs";
import { loadCoreMigrations } from "../fixtures/migrations";

const databases: TestDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

type Fields = readonly (readonly [string, string])[];

interface Saved {
  readonly status: number;
  readonly text: string;
}

function address(id: number): string {
  return `http://localhost/settings/quality-profiles/${String(id)}`;
}

function unescape(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function attribute(tag: string, name: string): string {
  return unescape(new RegExp(` ${name}="([^"]*)"`, "u").exec(tag)?.[1] ?? "");
}

/** What a browser sends for the editor form when nothing is touched. */
function formFields(html: string): [string, string][] {
  const form = /<form[^>]*data-order-form[\s\S]*?<\/form>/u.exec(html)?.[0] ?? "";
  const controls = form.match(/<input\b[^>]*>|<select\b[\s\S]*?<\/select>/gu) ?? [];
  const sent = controls.filter((control) => !/type="(?:radio|checkbox)"/u.test(control) || / checked\b/u.test(control));
  return sent.map((control) => {
    const tag = /<[^>]*>/u.exec(control)?.[0] ?? "";
    if (!tag.startsWith("<select")) {
      return [attribute(tag, "name"), attribute(tag, "value")];
    }
    const options = control.match(/<option\b[^>]*>/gu) ?? [];
    const chosen = options.find((option) => / selected\b/u.test(option)) ?? options[0] ?? "";
    return [attribute(tag, "name"), attribute(chosen, "value")];
  });
}

/** The choice of where to stop upgrading that each row offers. */
function radios(html: string): { readonly value: string; readonly checked: boolean }[] {
  return (html.match(/<input\b[^>]*type="radio"[^>]*name="cutoff"[^>]*>/gu) ?? []).map((tag) => ({
    value: attribute(tag, "value"),
    checked: / checked\b/u.test(tag),
  }));
}

/** The names in the ordered list of a page, best first. */
function listed(html: string): string[] {
  return formFields(html)
    .filter(([name]) => name === "quality")
    .map(([, value]) => value);
}

function chosenCutoff(html: string): string {
  return formFields(html).find(([name]) => name === "cutoff")?.[1] ?? "";
}

function withField(fields: Fields, name: string, value: string): [string, string][] {
  return fields.map(([key, old]) => [key, key === name ? value : old]);
}

function ladder(...qualities: readonly string[]): [string, string][] {
  return qualities.flatMap((quality): [string, string][] => [
    ["quality", quality],
    ["qualityDelay", "0"],
  ]);
}

interface App {
  readonly db: Database;
  readonly setGlobalDelay: (minutes: number) => void;
  readonly repository: ReturnType<typeof createReleasesRepository>;
  readonly send: (url: string, fields: Fields) => Promise<Response>;
  readonly profile: (name: string) => QualityProfile;
  readonly open: (id: number) => Promise<string>;
  readonly save: (id: number, fields: Fields) => Promise<Saved>;
  readonly stored: (id: number) => unknown;
}

function boot(): App {
  const database = createTestDatabase("cevarr-ladder-");
  databases.push(database);
  const { db } = database;
  runMigrations(db, loadCoreMigrations());
  const settings = createSettingsService(db, [
    { key: "app.name", default: "Cevarr" },
    { key: "downloads.delayMinutes", default: "0" },
  ]);
  const app = withSettingsRoutes(new Elysia(), {
    db,
    logger: createLogger({ level: "error", sink: discardLogLine }),
    settings,
    downloadsService: { silentClients: () => [] },
  });
  const repository = createReleasesRepository(db);
  const send = async (url: string, fields: Fields): Promise<Response> => {
    const body = new URLSearchParams(fields.map(([key, value]): [string, string] => [key, value]));
    return app.handle(new Request(url, { method: "POST", body }));
  };
  return {
    db,
    setGlobalDelay: (minutes: number): void => {
      settings.set("downloads.delayMinutes", String(minutes));
    },
    repository,
    send,
    profile: (name: string): QualityProfile => {
      const found = repository.listQualityProfiles().find((profile) => profile.name === name);
      if (found === undefined) {
        throw new Error(`No profile ${name}`);
      }
      return found;
    },
    open: async (id: number): Promise<string> => {
      const response = await app.handle(new Request(address(id)));
      return response.text();
    },
    save: async (id: number, fields: Fields): Promise<Saved> => {
      const response = await send(address(id), fields);
      return { status: response.status, text: await response.text() };
    },
    stored: (id: number): unknown => ({
      profile: db.query("SELECT * FROM quality_profiles WHERE id = ?").all(id),
      scores: db.query("SELECT * FROM quality_profile_formats WHERE profile_id = ? ORDER BY format_id").all(id),
    }),
  };
}

function names(profile: QualityProfile): string[] {
  return profile.qualities.map((quality) => qualityName(quality));
}

describe("saving a quality profile without a change", () => {
  test("keeps every default profile as stored", async () => {
    const app = boot();
    const profiles = app.repository.listQualityProfiles();
    expect(new Set(profiles.map((profile) => profile.mediaType)).size).toBe(6);
    const before = profiles.map(({ id }) => app.stored(id));
    const saves = await Promise.all(profiles.map(async ({ id }) => app.save(id, formFields(await app.open(id)))));
    expect(saves.map((saved) => saved.status)).toEqual(profiles.map(() => 303));
    expect(profiles.map(({ id }) => app.stored(id))).toEqual(before);
  });

  test("keeps an unknown quality, order, delays, languages, preferences and scores", async () => {
    const app = boot();
    const format = app.repository.createCustomFormat({ name: "Proper", conditions: [] });
    const { id } = app.repository.createQualityProfile({
      name: 'Own <b> "one"',
      mediaType: "movies",
      qualities: [
        { resolution: "720p", source: "HDTV" },
        { resolution: "4320p", source: 'Laser "Disc" <i>' },
        { resolution: "2160p", source: "REMUX" },
      ],
      codecPreference: ["av1", "x265"],
      hdrPreference: ["DV", "HDR10"],
      preferredGroups: ["D-Z0N3", 'A "b"'],
      preferDualAudio: true,
      languages: ["tr", "original"],
      cutoff: 1,
      qualityDelays: [0, 45, 1440],
    });
    app.repository.setProfileFormatScores(id, [{ formatId: format.id, score: -25 }]);
    const before = app.stored(id);
    const html = await app.open(id);
    expect(html).not.toContain("<b>");
    expect(html).not.toContain("<i>");
    expect(chosenCutoff(html)).toBe('4320p Laser "Disc" <i>');
    const saved = await app.save(id, formFields(html));
    expect(saved.status).toBe(303);
    expect(app.stored(id)).toEqual(before);
  });

  test("leaves the items that use it in place", async () => {
    const app = boot();
    const { id } = app.profile("MP3");
    app.db.run(
      "INSERT INTO items (id, module, type, title, provider, provider_id, quality_profile_id, created_at, updated_at) VALUES (9, 'music', 'album', 'A', 'musicbrainz', '1', ?, '', '')",
      [id],
    );
    await app.save(id, formFields(await app.open(id)));
    expect(app.repository.findItemQualityProfile(9)?.id).toBe(id);
  });
});

async function press(app: App, id: number, move: string): Promise<Saved> {
  return app.save(id, [...formFields(await app.open(id)), ["move", move]]);
}

describe("the list buttons of a quality profile", () => {
  test("Enter in a field saves, because the first button of the form does", async () => {
    const app = boot();
    const html = await app.open(app.profile("MP3").id);
    const form = /<form[^>]*data-order-form[\s\S]*?<\/form>/u.exec(html)?.[0] ?? "";
    const first = /<button\b[^>]*>/u.exec(form)?.[0] ?? "";
    expect(first).toContain('type="submit"');
    expect(first).not.toContain("name=");
    expect(first).not.toContain("formnovalidate");
  });

  test("moves a quality without saving and keeps what was typed and the cutoff", async () => {
    const app = boot();
    const profile = app.profile("Lossless");
    const before = app.stored(profile.id);
    const fields = withField(formFields(await app.open(profile.id)), "name", "Typed");
    const [first = "", second = ""] = names(profile);
    const typed = fields.map(([key, value], index): [string, string] =>
      key === "qualityDelay" && fields[index - 1]?.[1] === second ? [key, "90"] : [key, value],
    );
    const { status, text } = await app.save(profile.id, [
      ...withField(typed, "cutoff", first),
      ["move", `up:${second}`],
    ]);
    expect(status).toBe(200);
    expect(listed(text).slice(0, 2)).toEqual([second, first]);
    expect(chosenCutoff(text)).toBe(first);
    expect(formFields(text)).toContainEqual(["name", "Typed"]);
    const at = formFields(text).findIndex(([, value]) => value === second);
    expect(formFields(text)[at + 1]).toEqual(["qualityDelay", "90"]);
    expect(text).toContain(`${second} is now number 1 of ${String(names(profile).length)}.`);
    expect(text).toMatch(new RegExp(`<button[^>]*value="up:${second}"[^>]* autofocus[^>]*aria-disabled="true"`, "u"));
    expect(app.stored(profile.id)).toEqual(before);

    const down = await app.save(profile.id, [...formFields(text), ["move", `down:${second}`]]);
    expect(listed(down.text).slice(0, 2)).toEqual([first, second]);
  });

  test("the first quality cannot go up, nor the last down", async () => {
    const app = boot();
    const profile = app.profile("Lossless");
    const all = names(profile);
    const up = await press(app, profile.id, `up:${all[0] ?? ""}`);
    const down = await press(app, profile.id, `down:${all.at(-1) ?? ""}`);
    expect(listed(up.text)).toEqual(all);
    expect(listed(down.text)).toEqual(all);
  });

  test("adds a quality at the end", async () => {
    const app = boot();
    const profile = app.profile("Lossless");
    const { status, text } = await press(app, profile.id, "add:MP3 320");
    expect(status).toBe(200);
    expect(listed(text)).toEqual([...names(profile), "MP3 320"]);
    expect(text).not.toContain('value="add:MP3 320"');
    expect(names(app.profile("Lossless"))).toEqual(names(profile));
  });

  test("removing the cutoff quality asks for a new one", async () => {
    const app = boot();
    const profile = app.profile("Lossless");
    const cutoff = names(profile)[profile.cutoff] ?? "";
    const { status, text } = await press(app, profile.id, `remove:${cutoff}`);
    expect(status).toBe(200);
    expect(listed(text)).not.toContain(cutoff);
    expect(chosenCutoff(text)).toBe("");
    expect(text).toContain(`${cutoff} is no longer in the list. Choose where to stop upgrading.`);
    const refused = await app.save(profile.id, formFields(text));
    expect(refused.status).toBe(400);
    expect(refused.text).toContain("Choose where to stop upgrading.");
    expect(names(app.profile("Lossless"))).toEqual(names(profile));
  });

  test("removing another quality keeps the cutoff on the same one", async () => {
    const app = boot();
    const { id } = app.profile("Lossless");
    await app.save(id, [["name", "Lossless"], ...ladder("MP3 320", "FLAC 16bit", "AAC 256"), ["cutoff", "FLAC 16bit"]]);
    const { text } = await press(app, id, "remove:MP3 320");
    expect(chosenCutoff(text)).toBe("FLAC 16bit");
    const saved = await app.save(id, formFields(text));
    expect(saved.status).toBe(303);
    expect(app.profile("Lossless").cutoff).toBe(0);
  });
});

describe("saving an edited quality profile", () => {
  test("stores the order, the delays and the position of the cutoff", async () => {
    const app = boot();
    const { id } = app.profile("Lossless");
    const { status } = await app.save(id, [
      ["name", "Mine"],
      ["quality", "AAC 256"],
      ["qualityDelay", ""],
      ["quality", "FLAC 16bit"],
      ["qualityDelay", "30"],
      ["cutoff", "FLAC 16bit"],
    ]);
    expect(status).toBe(303);
    const saved = app.profile("Mine");
    expect(names(saved)).toEqual(["AAC 256", "FLAC 16bit"]);
    expect(saved.qualityDelays).toEqual([0, 30]);
    expect(saved.cutoff).toBe(1);
  });

  test.each([
    ["an empty list", [], "Add at least one quality."],
    ["a quality twice", ladder("MP3 320", "MP3 320"), "MP3 320 is in the list twice."],
    ["an unknown quality", ladder("MP3 320", "<Betamax>"), "&lt;Betamax&gt; is not a quality"],
    ["a quality of another library", ladder("1080p BluRay"), "1080p BluRay is not a quality"],
  ] as const)("refuses %s", async (_, qualities, message) => {
    const app = boot();
    const { id } = app.profile("Lossless");
    const before = app.stored(id);
    const { status, text } = await app.save(id, [["name", "Typed"], ...qualities, ["cutoff", "MP3 320"]]);
    expect(status).toBe(400);
    expect(text).toContain(message);
    expect(text).not.toContain("<Betamax>");
    expect(formFields(text)).toContainEqual(["name", "Typed"]);
    expect(app.stored(id)).toEqual(before);
  });

  test("refuses to add an unknown quality", async () => {
    const app = boot();
    const { id } = app.profile("Lossless");
    const fields = formFields(await app.open(id));
    const { status } = await app.save(id, [...fields, ["move", "add:1080p BluRay"]]);
    expect(status).toBe(400);
  });

  test("keeps the order and what was typed when the name is missing", async () => {
    const app = boot();
    const { id } = app.profile("Lossless");
    const { status, text } = await app.save(id, [["name", ""], ...ladder("AAC 256", "MP3 320"), ["cutoff", "MP3 320"]]);
    expect(status).toBe(400);
    expect(listed(text)).toEqual(["AAC 256", "MP3 320"]);
    expect(chosenCutoff(text)).toBe("MP3 320");
    expect(text).toContain("Enter a name.");
    expect(text).toMatch(/name="name"[^>]*aria-invalid="true"/u);
  });
});

/** What each row of the list says, and whether the cutoff line is under it. */
function rows(html: string): { readonly note: string; readonly line: boolean }[] {
  return (html.match(/<li class="order__row">[\s\S]*?<\/li>/gu) ?? []).map((row) => ({
    note: /<span class="order__note" data-below(?![^>]* hidden)[^>]*>(?<text>[^<]*)</u.exec(row)?.groups?.text ?? "",
    line: /<span class="order__line" data-line(?![^>]* hidden)[^>]*>\s*Quality cutoff/u.test(row),
  }));
}

const NOW = "Below the cutoff: grabbed on its own only when there is no file";

function waits(minutes: number): string {
  return `Below the cutoff: grabbed on its own only when there is no file, after ${String(minutes)} min`;
}

describe("the quality cutoff in the list", () => {
  const fields: Fields = [
    ["name", "Lossless"],
    ["quality", "FLAC 24bit"],
    ["qualityDelay", "0"],
    ["quality", "FLAC 16bit"],
    ["qualityDelay", "0"],
    ["quality", "MP3 320"],
    ["qualityDelay", "90"],
    ["quality", "AAC 256"],
    ["qualityDelay", "0"],
    ["cutoff", "FLAC 16bit"],
  ];

  test("draws a line after the saved cutoff and says what happens below it", async () => {
    const app = boot();
    const { id } = app.profile("Lossless");
    await app.save(id, fields);
    const html = await app.open(id);
    expect(html).not.toContain("Stop upgrading at");
    expect(radios(html).map(({ value, checked }) => [value, checked])).toEqual([
      ["FLAC 24bit", false],
      ["FLAC 16bit", true],
      ["MP3 320", false],
      ["AAC 256", false],
    ]);
    expect(rows(html)).toEqual([
      { note: "", line: false },
      { note: "", line: true },
      { note: waits(90), line: false },
      { note: NOW, line: false },
    ]);
  });

  test("counts the delay set under Download clients for a quality without its own", async () => {
    const app = boot();
    const { id } = app.profile("Lossless");
    app.setGlobalDelay(30);
    await app.save(id, fields);
    const html = await app.open(id);
    expect(rows(html).map(({ note }) => note)).toEqual(["", "", waits(90), waits(30)]);
    expect(html).toContain('data-global-delay="30"');

    const moved = await app.save(id, [...formFields(html), ["move", "up:AAC 256"]]);
    expect(rows(moved.text).map(({ note }) => note)).toEqual(["", "", waits(30), waits(90)]);
  });

  test("draws no line while no cutoff is chosen", async () => {
    const app = boot();
    const { id } = app.profile("Lossless");
    await app.save(id, fields);
    const fieldsNow = formFields(await app.open(id));
    const { text } = await app.save(id, [...fieldsNow, ["move", "remove:FLAC 16bit"]]);
    expect(rows(text)).toEqual([
      { note: "", line: false },
      { note: "", line: false },
      { note: "", line: false },
    ]);
  });
});

describe("choosing the cutoff on the list", () => {
  test("labels one required choice per quality, escaped, and keeps no second field", async () => {
    const app = boot();
    const { id } = app.repository.createQualityProfile({
      name: "Own",
      mediaType: "movies",
      qualities: [
        { resolution: "720p", source: "HDTV" },
        { resolution: "4320p", source: 'Laser "Disc" <i>' },
      ],
      codecPreference: [],
      hdrPreference: [],
      languages: [],
      cutoff: 0,
      qualityDelays: [0, 0],
    });
    const html = await app.open(id);
    expect(html).not.toContain('<select id="profile-cutoff"');
    expect(html).not.toContain("<i>");
    expect(radios(html)).toHaveLength(2);
    expect(html).toMatch(
      /<label class="order__cutoff">\s*<input[^>]*type="radio"[^>]*required[^>]*>\s*<span>\s*Stop upgrading here<span class="visually-hidden">\s*: 720p HDTV<\/span>/u,
    );
  });

  test("says next to the list that a cutoff is missing", async () => {
    const app = boot();
    const { id } = app.profile("Lossless");
    const fields = formFields(await app.open(id)).filter(([name]) => name !== "cutoff");
    const { status, text } = await app.save(id, fields);
    expect(status).toBe(400);
    expect(text).toMatch(/id="cutoff-error"[^>]*>\s*Choose where to stop upgrading\./u);
    expect(text).toMatch(/type="radio"[^>]*aria-describedby="cutoff-error cutoff-hint"[^>]*aria-invalid="true"/u);
  });
});

/** The names offered under each resolution in the closed part. */
function leftOut(html: string): [string, string[]][] {
  const groups = html.match(/<div class="order__group">[\s\S]*?<\/div>/gu) ?? [];
  return groups.map((group) => [
    /<h4[^>]*>\s*(?<title>[^<]*?)\s*<\/h4>/u.exec(group)?.groups?.title ?? "",
    [...group.matchAll(/value="add:(?<name>[^"]*)"/gu)].map((match) => match.groups?.name ?? ""),
  ]);
}

describe("the qualities that are not in the list", () => {
  test("are counted in a closed disclosure and grouped by resolution", async () => {
    const app = boot();
    const { id } = app.profile("Movie Standard");
    const html = await app.open(id);
    const groups = leftOut(html);
    const count = groups.reduce((sum, [, added]) => sum + added.length, 0);
    expect(count).toBeGreaterThan(0);
    expect(html).toMatch(
      new RegExp(`<details class="order__more">\\s*<summary>\\s*Not in the list \\(${String(count)}\\)`, "u"),
    );
    expect(new Set(groups.map(([resolution]) => resolution)).size).toBe(groups.length);
    for (const [resolution, added] of groups) {
      expect(added.every((name) => name.startsWith(`${resolution} `))).toBeTrue();
    }
  });

  test("open again when the focus goes to one of them", async () => {
    const app = boot();
    const { id } = app.profile("Lossless");
    await app.save(id, [["name", "Lossless"], ...ladder("MP3 320"), ["cutoff", "MP3 320"]]);
    const emptied = await press(app, id, "remove:MP3 320");
    expect(emptied.text).toContain('<details class="order__more" open>');
  });
});

describe("saving from anywhere in the editor", () => {
  test("keeps the buttons in a bar that stays in reach", async () => {
    const app = boot();
    const html = await app.open(app.profile("MP3").id);
    expect(html).toMatch(/<div class="form__actions form__actions--sticky">\s*<button[^>]*>\s*Save profile/u);
  });
});

describe("unsaved changes to a quality profile", () => {
  const marked = /<form[^>]*data-order-form[^>]*data-unsaved/u;

  test("are not marked on the saved profile", async () => {
    const app = boot();
    expect(await app.open(app.profile("Lossless").id)).not.toMatch(marked);
  });

  test("are marked when the form comes back without being saved", async () => {
    const app = boot();
    const { id } = app.profile("Lossless");
    const moved = await press(app, id, "add:AAC 256");
    expect(moved.text).toMatch(marked);
    const fields = formFields(await app.open(id));
    const unnamed = withField(fields, "name", "");
    const refused = await app.save(id, unnamed);
    expect(refused.text).toMatch(marked);
  });
});

describe("a new quality profile", () => {
  test("opens in the editor", async () => {
    const app = boot();
    const response = await app.send("http://localhost/settings/quality-profiles", [
      ["name", "Fresh"],
      ["mediaType", "tv"],
    ]);
    expect(response.headers.get("location")).toContain(`/settings/quality-profiles/${String(app.profile("Fresh").id)}`);
  });
});

describe("editing the audio languages of a quality profile", () => {
  test("are kept in order, once each and only when known", async () => {
    const app = boot();
    const { id, name } = app.profile("Movie Standard");
    const base = formFields(await app.open(id)).filter(([key]) => !key.startsWith("audioLanguage_"));
    await app.save(id, [
      ...base,
      ["audioLanguage_0", "fr"],
      ["audioLanguage_1", ""],
      ["audioLanguage_2", "original"],
      ["audioLanguage_3", "fr"],
      ["audioLanguage_4", "klingon"],
    ]);
    expect(app.profile(name).languages).toEqual(["fr", "original"]);
    expect(await app.open(id)).toMatch(/value="fr" selected/u);

    await app.save(id, base);
    expect(app.profile(name).languages).toEqual(["fr", "original"]);
    await app.save(id, [...base, ["audioLanguage_0", ""]]);
    expect(app.profile(name).languages).toEqual([]);
  });

  test("are not offered for music", async () => {
    const app = boot();
    expect(await app.open(app.profile("MP3").id)).not.toContain("audioLanguage_");
  });
});

describe("editing the HDR and codec preferences of a quality profile", () => {
  test("are kept in order, and can be emptied", async () => {
    const app = boot();
    const { id, name } = app.profile("Movie Standard");
    const fields = formFields(await app.open(id)).filter(([key]) => !key.includes("Preference_"));
    await app.save(id, [
      ...fields,
      ["hdrPreference_0", "HDR10"],
      ["hdrPreference_1", "Smell-O-Vision"],
      ["codecPreference_0", "AV1"],
      ["codecPreference_1", "HEVC"],
    ]);
    expect(app.profile(name)).toMatchObject({
      hdrPreference: ["HDR10"],
      codecPreference: ["AV1", "HEVC"],
    });
    await app.save(id, fields);
    expect(app.profile(name).codecPreference).toEqual(["AV1", "HEVC"]);
    await app.save(id, [...fields, ["hdrPreference_0", ""], ["codecPreference_0", ""]]);
    expect(app.profile(name)).toMatchObject({ hdrPreference: [], codecPreference: [] });
  });

  test("are not offered for music", async () => {
    const app = boot();
    expect(await app.open(app.profile("MP3").id)).not.toContain("Preference_");
  });
});

describe("editing the groups and dual audio a quality profile prefers", () => {
  test("are kept in order, each once, and can be emptied", async () => {
    const app = boot();
    const { id, name } = app.profile("Anime Standard");
    const fields = formFields(await app.open(id)).filter(([key]) => !key.startsWith("prefer"));
    await app.save(id, [
      ...fields,
      ["preferredGroups", " SubsPlease, , Erai-raws,subsplease"],
      ["preferDualAudio", "on"],
    ]);
    const chosen = { preferredGroups: ["SubsPlease", "Erai-raws"], preferDualAudio: true };
    expect(app.profile(name)).toMatchObject(chosen);
    const html = await app.open(id);
    expect(html).toContain('value="SubsPlease, Erai-raws"');
    expect(html).toMatch(/<input[^>]*name="preferDualAudio"[^>]*checked/u);
    await app.save(id, fields);
    expect(app.profile(name)).toMatchObject(chosen);
    await app.save(id, [...fields, ["preferredGroups", ""]]);
    expect(app.profile(name)).toMatchObject({ preferredGroups: [], preferDualAudio: false });
  });

  test("a name is shown as text", async () => {
    const app = boot();
    const { id } = app.profile("Movie Standard");
    app.repository.updateQualityProfile(id, { preferredGroups: ['"><i>'] });
    expect(await app.open(id)).not.toContain("<i>");
  });

  test("are not offered for music", async () => {
    const app = boot();
    expect(await app.open(app.profile("MP3").id)).not.toContain('name="prefer');
  });
});

describe("the quality profile editor page", () => {
  test("has one title, and keeps a focused control clear of both bars", async () => {
    const app = boot();

    const html = await app.open(app.repository.listQualityProfiles()[0]?.id ?? 0);

    expect(html).not.toMatch(/<h2[^>]*>\s*Edit quality profile\s*</u);
    expect(html).toMatch(/<h2 class="card__title"[^>]*>\s*Custom format scores\s*</u);
    expect(html).not.toContain("<h3");
    expect(html).toContain('<a class="page-head__help" href="/help#decides">');
    const styles = await Bun.file("public/css/app.css").text();
    const rule = /html:has\(\.form__actions--sticky\) \{(?<body>[^}]*)\}/u.exec(styles);
    expect(rule?.groups?.body).toContain("scroll-padding-top: calc(var(--topbar-height)");
  });
});

/** The form with the sizes of its first quality typed in. */
function sizes(fields: Fields, smallest: string, largest: string): Fields {
  const first = (name: string): number => fields.findIndex(([key]) => key === name);
  return fields
    .with(first("smallestSize"), ["smallestSize", smallest])
    .with(first("largestSize"), ["largestSize", largest]);
}

describe("the size limits of a quality profile", () => {
  test("are stored with their quality, move with it and can be emptied", async () => {
    const app = boot();
    const { id, name } = app.profile("TV Standard");
    const [first = "", second = ""] = names(app.profile(name));
    const opened = formFields(await app.open(id));
    await app.save(id, sizes(opened, "0.5", "4"));
    expect(app.profile(name).sizeLimits.slice(0, 2)).toEqual([
      { smallest: 0.5, largest: 4 },
      { smallest: null, largest: null },
    ]);

    const { text } = await press(app, id, `down:${first}`);
    await app.save(id, formFields(text));
    expect(names(app.profile(name)).slice(0, 2)).toEqual([second, first]);
    expect(app.profile(name).sizeLimits[1]).toEqual({ smallest: 0.5, largest: 4 });

    const back = await press(app, id, `up:${first}`);
    await app.save(id, sizes(formFields(back.text), "", "0"));
    expect(app.profile(name).sizeLimits[0]).toEqual({ smallest: null, largest: null });
  });

  test.each([
    ["5", "4", "is above its largest"],
    ["much", "", "as numbers"],
    ["-1", "", "as numbers"],
  ])("refuses from %p to %p", async (smallest, largest, message) => {
    const app = boot();
    const { id } = app.profile("TV Standard");
    const before = app.stored(id);
    const opened = formFields(await app.open(id));
    const { status, text } = await app.save(id, sizes(opened, smallest, largest));
    expect(status).toBe(400);
    expect(text).toContain(message);
    expect(app.stored(id)).toEqual(before);
  });

  test("are offered only where the length is known", async () => {
    const app = boot();
    expect(await app.open(app.profile("Lossless").id)).not.toContain("smallestSize");
  });
});
