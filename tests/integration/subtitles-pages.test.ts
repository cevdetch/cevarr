/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createAuthService } from "../../src/core/auth/auth";
import { parseTrustedProxies } from "../../src/core/auth/client-address";
import type { ModuleContext } from "../../src/core/modules";
import { createCevarrApp } from "../../src/create-app";
import { subtitlesRoutes } from "../../src/modules/subtitles/routes";
import { createSubtitleService } from "../../src/modules/subtitles/service";
import type { SubtitleService } from "../../src/modules/subtitles/service";
import { breadcrumbs } from "../fixtures/breadcrumbs";
import {
  candidate,
  createFakeProvider,
  createSubtitleLibrary,
  providerIdFor,
  sidecar,
  subtitleBody,
  videoOf,
} from "../fixtures/subtitles";
import type { FakeProvider, SubtitleLibrary } from "../fixtures/subtitles";

const publicDir = path.join(import.meta.dir, "../../public");
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    // eslint-disable-next-line eslint/no-await-in-loop -- work stops before its database closes
    await cleanup();
  }
});

type Send = (url: string, form?: Record<string, string>) => Promise<Response>;

function request(url: string, form?: Record<string, string>, cookie?: string): Request {
  return new Request(`http://localhost${url}`, {
    headers: cookie === undefined ? {} : { cookie },
    ...(form === undefined ? {} : { method: "POST", body: new URLSearchParams(form) }),
  });
}

function createLibrary(): SubtitleLibrary {
  const library = createSubtitleLibrary();
  cleanups.push(library.close);
  return library;
}

/** The module's pages alone, with a provider that answers. */
interface Pages extends SubtitleLibrary {
  readonly provider: FakeProvider;
  readonly service: SubtitleService;
  readonly send: Send;
}

function bootPages(): Pages {
  const library = createLibrary();
  const provider = createFakeProvider();
  const service = createSubtitleService({
    db: library.db,
    settings: library.settings,
    logger: library.logger,
    provider,
  });
  cleanups.push(service.stop);
  const app = subtitlesRoutes(
    { db: library.db, settings: library.settings } as unknown as ModuleContext,
    service,
  );
  const send: Send = async (url, form) => app.handle(request(url, form));
  return { ...library, provider, service, send };
}

async function text(response: Promise<Response>): Promise<string> {
  const settled = await response;
  return settled.text();
}

describe("subtitle pages", () => {
  test("settings are saved and shown without secrets", async () => {
    const pages = bootPages();

    const saved = await pages.send("/subtitles/settings", {
      language_1: "pt-br",
      variant_1: "forced",
      language_2: "en",
      variant_2: "normal",
      minimumMatch: "hash",
      onlyFirst: "true",
      username: "someone",
      password: "hunter2",
    });
    const html = await text(pages.send("/subtitles/settings"));

    expect(saved.status).toBe(303);
    expect(pages.service.settings().languages).toEqual([
      { language: "pt-br", variant: "forced" },
      { language: "en", variant: "normal" },
    ]);
    expect(html).toContain("someone");
    expect(html).not.toContain("hunter2");
    expect(html).not.toContain("API key");
  });

  test("a language and variant listed twice is refused", async () => {
    const pages = bootPages();

    const response = await pages.send("/subtitles/settings", {
      language_1: "en",
      variant_1: "normal",
      language_2: "en",
      variant_2: "normal",
      minimumMatch: "source",
    });

    expect(response.status).toBe(400);
    expect(await response.text()).toContain("Each language and variant can be listed once.");
    expect(pages.service.settings().languages).toEqual([]);
  });

  test("unknown values are refused", async () => {
    const pages = bootPages();

    const language = await pages.send("/subtitles/settings", {
      language_1: "xx",
      minimumMatch: "source",
    });
    const match = await pages.send("/subtitles/settings", { minimumMatch: "perfect" });

    expect(language.status).toBe(400);
    expect(match.status).toBe(400);
  });

  test("lists what is missing and what was done", async () => {
    const pages = bootPages();
    pages.wishLanguages("en", "de");
    await pages.importVideo(pages.addMovie("Arrival"));
    await pages.service.runSearch();

    const missing = await text(pages.send("/subtitles"));
    const history = await text(pages.send("/subtitles/history"));

    expect(missing).toContain("Arrival");
    expect(missing).toContain("German");
    expect(history).toContain("Arrival");
  });

  test("OpenSubtitles is credited where it is searched, once an account is set", async () => {
    const pages = bootPages();
    pages.wishLanguages("en");
    const itemId = pages.addMovie("Arrival");
    await pages.importVideo(itemId);
    const urls = ["/subtitles", `/subtitles/files/${String(videoOf(pages.db, itemId).id)}`];
    const read = async (): Promise<string[]> =>
      Promise.all(urls.map(async (url) => text(pages.send(url))));
    const credit = 'href="https://opensubtitles.com"';

    const signedIn = await read();
    pages.provider.status = { status: "notConfigured", remaining: null };
    const signedOut = await read();

    expect(signedIn.map((html) => html.includes(credit))).toEqual([true, true]);
    expect(signedOut.map((html) => html.includes(credit))).toEqual([false, false]);
  });

  test("escapes titles and what the provider sends", async () => {
    const pages = bootPages();
    pages.wishLanguages("en");
    const itemId = pages.addMovie("<b>Arrival</b>");
    await pages.importVideo(itemId);
    const { id } = videoOf(pages.db, itemId);
    pages.provider.results = [candidate({ releaseName: "<script>alert(1)</script>" })];
    await pages.service.manualSearch(id);

    const html = await text(pages.send(`/subtitles/files/${String(id)}`));

    expect(html).toContain("&lt;script&gt;");
    expect(html).not.toContain("<script>alert(1)");
    expect(html).not.toContain("<b>Arrival");
  });

  test("a blocked result of a manual search can be allowed again", async () => {
    const pages = bootPages();
    const itemId = pages.addMovie("Arrival");
    await pages.importVideo(itemId);
    pages.wishLanguages("en");
    const { id } = videoOf(pages.db, itemId);
    const base = `/subtitles/files/${String(id)}`;
    pages.provider.onDownload = (): string => "not a subtitle";
    await pages.service.runSearch();
    await pages.send(`${base}/search`, {});

    const blocked = await text(pages.send(base));
    await pages.send(`${base}/search`, {});
    const allow = await pages.send(`${base}/allow`, { key: "opensubtitles:1" });
    const allowed = await text(pages.send(base));

    expect(blocked).toContain("Allow again");
    expect(allow.status).toBe(303);
    expect(allowed).not.toContain("Allow again");
    expect(pages.db.query("SELECT 1 FROM subtitle_blocklist").all()).toEqual([]);
  });

  test("the results open on a missing language, with the others one click away", async () => {
    const pages = bootPages();
    const itemId = pages.addMovie("Arrival");
    const video = await pages.importVideo(itemId);
    pages.wishLanguages("en", "tr");
    writeFileSync(sidecar(video, "en"), "subtitle");
    const base = `/subtitles/files/${String(videoOf(pages.db, itemId).id)}`;
    pages.provider.results = [
      candidate({ fileId: "1", releaseName: "English.Release" }),
      candidate({ fileId: "2", language: "tr", releaseName: "Turkish.Release" }),
    ];
    await pages.send(`${base}/search`, {});

    const missing = await text(pages.send(base));
    const english = await text(pages.send(`${base}?language=en`));
    const all = await text(pages.send(`${base}?language=all`));
    const unknown = await text(pages.send(`${base}?language=%3Cb%3E`));

    expect(missing).toContain("Turkish.Release");
    expect(missing).not.toContain("English.Release");
    expect(missing).toContain("?language=en#results");
    expect(english).toContain("English.Release");
    expect(english).not.toContain("Turkish.Release");
    expect(all).toContain("English.Release");
    expect(all).toContain("Turkish.Release");
    expect(unknown).toContain("Turkish.Release");
    expect(unknown).not.toContain("English.Release");
  });

  test("a result for a saved language is offered as its replacement", async () => {
    const pages = bootPages();
    pages.wishLanguages("en");
    const itemId = pages.addMovie("Arrival");
    const video = await pages.importVideo(itemId);
    await pages.service.runSearch();
    const base = `/subtitles/files/${String(videoOf(pages.db, itemId).id)}`;
    pages.provider.results = [candidate(), candidate({ fileId: "2" })];
    pages.provider.onDownload = (): string => subtitleBody("Better");
    await pages.send(`${base}/search`, {});

    const html = await text(pages.send(`${base}?language=en`));
    await pages.send(`${base}/download`, { key: "opensubtitles:2", replace: "true" });

    expect(html).toContain("Saved");
    expect(html).toMatch(/name="replace" value="true"[^]*?Replace/u);
    expect(readFileSync(sidecar(video, "en"), "utf8")).toBe(subtitleBody("Better"));
  });

  test("a missing language without results says so", async () => {
    const pages = bootPages();
    const itemId = pages.addMovie("Arrival");
    const video = await pages.importVideo(itemId);
    pages.wishLanguages("en", "tr");
    writeFileSync(sidecar(video, "en"), "subtitle");
    const base = `/subtitles/files/${String(videoOf(pages.db, itemId).id)}`;
    await pages.send(`${base}/search`, {});

    const html = await text(pages.send(base));

    expect(html).toContain("No Turkish subtitles were found.");
    expect(html).toContain("?language=en#results");
  });

  test("forced results are listed apart and the best match is marked", async () => {
    const pages = bootPages();
    const itemId = pages.addMovie("Arrival");
    await pages.importVideo(itemId);
    pages.wishLanguages("en");
    const base = `/subtitles/files/${String(videoOf(pages.db, itemId).id)}`;
    pages.provider.results = [
      candidate({ fileId: "1", forced: true, releaseName: "Forced.Release" }),
      candidate({ fileId: "2" }),
      candidate({ fileId: "3" }),
    ];
    await pages.send(`${base}/search`, {});

    const html = await text(pages.send(base));

    expect(html.match(/>Best match</gu)).toHaveLength(1);
    expect(html.indexOf("Forced.Release")).toBeGreaterThan(html.indexOf("<details"));
    expect(html).toContain('data-sort-key="release"');
  });

  test("a download keeps the language shown and marks the saved result", async () => {
    const pages = bootPages();
    const itemId = pages.addMovie("Arrival");
    await pages.importVideo(itemId);
    pages.wishLanguages("en", "tr");
    const base = `/subtitles/files/${String(videoOf(pages.db, itemId).id)}`;
    pages.provider.results = [candidate({ fileId: "2", language: "tr" })];
    await pages.send(`${base}/search`, {});

    const response = await pages.send(`${base}/download`, {
      key: "opensubtitles:2",
      shown: "tr",
    });
    const location = response.headers.get("location") ?? "";
    const html = await text(pages.send(location));

    expect(location).toBe(`${base}?language=tr`);
    expect(html).toContain(">Saved<");
    expect(html).not.toContain(">Download<");
  });

  test("the file page says until when a file is left alone", async () => {
    const pages = bootPages();
    const itemId = pages.addMovie("Arrival");
    await pages.importVideo(itemId);
    pages.wishLanguages("en");
    const { id } = videoOf(pages.db, itemId);
    pages.provider.onDownload = (): string => "not a subtitle";
    await pages.service.runSearch();

    const html = await text(pages.send(`/subtitles/files/${String(id)}`));

    expect(html).toContain("automatic searches skip this file until");
  });

  test("searches, downloads, blocks and excludes one file", async () => {
    const pages = bootPages();
    const itemId = pages.addMovie("Arrival");
    const video = await pages.importVideo(itemId);
    pages.wishLanguages("en");
    const { id } = videoOf(pages.db, itemId);
    const base = `/subtitles/files/${String(id)}`;

    const search = await pages.send(`${base}/search`, {});
    const download = await pages.send(`${base}/download`, { key: "opensubtitles:1" });

    expect([search.status, download.status]).toEqual([303, 303]);
    expect(existsSync(sidecar(video, "en"))).toBe(true);

    const [own] = pages.service.repository.findSubtitleFiles(video);
    const remove = await pages.send(`${base}/remove`, { id: String(own?.id) });
    const exclude = await pages.send(`${base}/exclude`, { excluded: "true" });

    expect([remove.status, exclude.status]).toEqual([303, 303]);
    expect(existsSync(sidecar(video, "en"))).toBe(false);
    const after = await pages.service.view(id);
    expect(after?.video.excluded).toBe(true);
  });

  test("a file that is not in the library is not found", async () => {
    const pages = bootPages();

    const view = await pages.send("/subtitles/files/99");
    const search = await pages.send("/subtitles/files/99/search", {});

    expect([view.status, search.status]).toEqual([404, 404]);
    expect(await view.text()).toContain("That file is not in the library.");
  });
});

interface Admin {
  readonly library: SubtitleLibrary;
  readonly token: string;
  readonly send: Send;
  readonly anonymous: Send;
}

/** The whole application with a signed-in administrator. */
async function bootApp(modules = ["tv", "movies", "subtitles"]): Promise<Admin> {
  const library = createLibrary();
  const { db, databasePath, directory, logger } = library;
  const app = createCevarrApp({
    config: {
      dataDir: directory,
      databasePath,
      configPath: path.join(directory, "cevarr.config.json"),
      host: "127.0.0.1",
      port: 0,
      logLevel: "error",
      trustedProxies: parseTrustedProxies(""),
      modules,
      modulesSetBy: null,
      composeProfiles: null,
      savedModules: [],
    },
    logger,
    db,
    version: "0.1.0",
    publicDir,
  });
  cleanups.push(async () => app.scheduler.stop());
  const passphrase = "correct-horse";
  await createAuthService().createAdmin(db, "cevdet", passphrase);

  const login = await app.app.handle(
    request("/login", { username: "cevdet", password: passphrase }),
  );
  const cookie = login.headers
    .getSetCookie()
    .map((value) => value.split(";")[0] ?? "")
    .join("; ");
  const send: Send = async (url, form) => app.app.handle(request(url, form, cookie));
  const settingsPage = await text(send("/settings"));
  const token = /name="csrf_token" value="(?<token>[^"]+)"/u.exec(settingsPage)?.groups?.token;
  if (token === undefined) {
    throw new Error("expected a form token");
  }
  return {
    library,
    token,
    send,
    anonymous: async (url, form) => app.app.handle(request(url, form)),
  };
}

describe("page wording and layout", () => {
  test("states, counts, order and hints read as intended", async () => {
    const pages = bootPages();
    pages.provider.status = { status: "notConfigured", remaining: null };
    pages.wishLanguages("de", "en", "fr");
    const itemId = pages.addMovie("Arrival");
    await pages.importVideo(itemId);
    pages.provider.status = { status: "ready", remaining: null };
    await pages.service.runSearch();
    pages.db.query("DELETE FROM subtitle_searches WHERE language = 'de'").run();
    pages.db
      .query(
        "INSERT INTO subtitle_searches (media_file_id, language, variant) VALUES (?, 'de', 'normal')",
      )
      .run(videoOf(pages.db, itemId).id);
    const ready = await text(pages.send("/subtitles"));
    pages.provider.status = { status: "notConfigured", remaining: null };

    const overview = await text(pages.send("/subtitles"));
    const history = await text(pages.send("/subtitles/history"));
    const settings = await text(pages.send("/subtitles/settings"));

    expect(ready).toContain(">Ready<");
    expect(ready).toContain("German, French");
    expect(overview).toContain(">Not set up<");
    expect(overview).toContain("Set up account");
    expect(overview).not.toContain("Search now");
    expect(overview).toContain('class="form__actions mt-3"');
    expect(history).toContain("1 event<");
    expect(settings).toContain("Language 5");
    expect(settings).not.toContain("Language 6");
    expect(settings).toContain('class="form__pair"');
    expect(settings).toContain("hard of hearing");
    expect(settings).toContain("only the parts in another language");
  });
});

describe("subtitle pages in the application", () => {
  test("need a session", async () => {
    const { anonymous } = await bootApp();

    for (const url of ["/subtitles", "/subtitles/history", "/subtitles/settings"]) {
      // eslint-disable-next-line eslint/no-await-in-loop -- one request at a time
      const response = await anonymous(url);
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toContain("/login");
    }
  });

  test("need the form token to change anything", async () => {
    const { send, token, library } = await bootApp();
    const form = { language_1: "en", variant_1: "normal", minimumMatch: "source" };

    const forged = await send("/subtitles/settings", form);
    expect(forged.status).toBe(403);
    expect(library.settings.get("subtitles.languages")).not.toContain("en");

    const saved = await send("/subtitles/settings", { ...form, csrf_token: token });
    expect(saved.status).toBe(303);
    expect(library.settings.get("subtitles.languages")).toContain("en");
    for (const url of ["/subtitles/search", "/subtitles/settings/test"]) {
      // eslint-disable-next-line eslint/no-await-in-loop -- one request at a time
      const refused = await send(url, {});
      expect(refused.status).toBe(403);
    }
  });

  test("a title's page links the subtitles of its files", async () => {
    const { send, library } = await bootApp();
    const itemId = library.addMovie("Arrival");
    await library.importVideo(itemId);

    const html = await text(send(`/movies/${String(itemId)}`));

    const { id } = videoOf(library.db, itemId);
    expect(html).toContain(`href="/subtitles/files/${String(id)}"`);
  });

  test("a title's page has no such link without the module", async () => {
    const { send, library } = await bootApp(["tv", "movies"]);
    const itemId = library.addMovie("Arrival");
    await library.importVideo(itemId);

    const html = await text(send(`/movies/${String(itemId)}`));

    expect(html).not.toContain("/subtitles/files/");
  });

  test("deleting and undoing an item keeps the files on disk", async () => {
    const { send, token, library } = await bootApp();
    const itemId = library.addMovie("Arrival");
    const video = await library.importVideo(itemId);
    const { id } = videoOf(library.db, itemId);
    writeFileSync(sidecar(video, "en"), "subtitle");
    library.db
      .query(
        `INSERT INTO subtitle_history (item_id, media_file_id, event, language, variant, release_name, provider_file_id, created_at)
         VALUES (?, ?, 'downloaded', 'en', 'normal', '', '1', ?)`,
      )
      .run(itemId, id, new Date().toISOString());
    library.db.query("INSERT INTO subtitle_exclusions (item_id) VALUES (?)").run(itemId);

    const deleted = await send(`/movies/${String(itemId)}/delete`, { csrf_token: token });
    expect(deleted.status).toBe(303);
    const flash = deleted.headers.getSetCookie().join(";");
    const undo = /%2Fundo%2F(?<id>[\w-]+)|\/undo\/(?<plain>[\w-]+)/u.exec(flash)?.groups;
    const undone = await send(`/undo/${undo?.id ?? undo?.plain ?? ""}`, {
      csrf_token: token,
    });

    expect(undone.status).toBe(303);
    expect(library.library.findItemByProvider("tmdb", providerIdFor("Arrival"))).not.toBeNull();
    expect(readFileSync(sidecar(video, "en"), "utf8")).toBe("subtitle");
    for (const url of ["/subtitles", "/subtitles/history"]) {
      // eslint-disable-next-line eslint/no-await-in-loop -- one request at a time
      const response = await send(url);
      expect(response.status).toBe(200);
    }
  });
});

describe("the trail above the pages below subtitles", () => {
  test("stands on history, settings and a file, and not on the overview", async () => {
    const pages = bootPages();
    const itemId = pages.addMovie("Arrival");
    await pages.importVideo(itemId);
    const { id } = videoOf(pages.db, itemId);

    const below = await Promise.all(
      ["/subtitles/history", "/subtitles/settings", `/subtitles/files/${String(id)}`].map(
        async (address) => text(pages.send(address)),
      ),
    );
    const overview = await text(pages.send("/subtitles"));

    for (const html of below) {
      expect(breadcrumbs(html)).toEqual([["/subtitles", "Subtitles"]]);
      expect(html).not.toContain("Back to subtitles");
    }
    expect(breadcrumbs(overview)).toEqual([]);
  });
});
