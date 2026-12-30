/* eslint-disable import/max-dependencies -- integration test composes a full app */
import { afterEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import {
  createApp,
  createDownloadRepository,
  createDownloadService,
  createImportPipeline,
  createIndexerRegistry,
  createLogger,
  createModuleRegistry,
  createReleasesRepository,
  createSeenReleases,
  createSettingsService,
  loadConfig,
  runMigrations,
} from "../../src/core";
import type { Logger, Release } from "../../src/core";
import { createLibraryRepository } from "../../src/core/library/repository";
import { createTmdbClient } from "../../src/core/metadata/tmdb";
import { ALL_MODULES } from "../../src/modules";
import { withShellRoutes } from "../../src/ui/routes";
import { createTestDatabase } from "../fixtures/database";
import type { TestDatabase } from "../fixtures/database";
import { testGrabDecision } from "../fixtures/grab-decision";
import { loadCoreMigrations } from "../fixtures/migrations";
import { discardLogLine } from "../fixtures/logs";
import { addSeries } from "../fixtures/series";

const databases: TestDatabase[] = [];

afterEach(() => {
  for (const database of databases.splice(0)) {
    database.close();
  }
});

function quietLogger(): Logger {
  return createLogger({ level: "error", sink: discardLogLine });
}

function bootModule(
  module: "tv" | "movies",
  indexersStub?: {
    enabled: () => readonly { readonly id: number; readonly name: string }[];
    list: () => readonly { readonly id: number; readonly name: string }[];
    search: () => Promise<readonly Release[]>;
  },
): { app: ReturnType<typeof createApp>; db: Database } {
  const database = createTestDatabase(`cevarr-library-table-${module}-`);
  databases.push(database);
  const { db } = database;
  const logger = quietLogger();
  const settings = createSettingsService(db, [
    { key: "app.name", default: "Cevarr" },
    { key: "general.timezone", default: "UTC" },
    { key: "metadata.tmdbApiKey", default: "", secret: true },
  ]);
  runMigrations(db, loadCoreMigrations());
  const registry = createModuleRegistry({
    manifests: ALL_MODULES,
    activeIds: [module],
  });
  const config = loadConfig({ cwd: database.directory, env: { CEVARR_DATA_DIR: "." } });
  const metadata = createTmdbClient({ db, settings, logger });
  const library = createLibraryRepository(db);
  const indexers = (indexersStub ?? createIndexerRegistry(db, logger, settings)) as unknown as ReturnType<
    typeof createIndexerRegistry
  >;
  const releases = createReleasesRepository(db);
  const downloads = createDownloadRepository(db);
  const downloadsService = createDownloadService({
    db,
    downloads,
    library,
    releases,
    settings,
    logger,
  });
  const importPipeline = createImportPipeline({ db, downloads, library, settings });
  const app = createApp({ db, logger, version: "0.1.0" });
  app.use(
    withShellRoutes(app, {
      db,
      logger,
      settings,
      downloadsService,
      metadata,
      nav: registry.nav,
      modules: registry.modules,
    }),
  );
  for (const manifest of registry.modules) {
    app.use(
      manifest.routes({
        db,
        grabDecision: testGrabDecision(db),
        config,
        logger,
        settings,
        metadata,
        library,
        indexers,
        releases,
        downloads,
        downloadsService,
        importPipeline,
        seenReleases: createSeenReleases(db),
      }),
    );
  }

  return { app, db };
}

function seedItem(db: Database, module: "tv" | "movies"): number {
  const library = createLibraryRepository(db);
  return library.upsertItem({
    module,
    type: module === "tv" ? "series" : "movie",
    title: module === "tv" ? "Breaking Bad" : "The Matrix",
    sortTitle: module === "tv" ? "Breaking Bad" : "Matrix, The",
    year: 2008,
    overview: "",
    posterPath: "",
    provider: "tmdb",
    providerId: "1",
    monitor: true,
    rootFolderId: null,
    folderPath: "",
  }).id;
}

/* Tiny table-shape helpers over raw HTML (Bun ships no DOMParser). */

function splitOuterTags(html: string, tag: string): string[] {
  const openTag = new RegExp(`<${tag}[\\s>]`, "iu");
  const closeTag = new RegExp(`</${tag}>`, "iu");
  const parts: string[] = [];
  let rest = html;
  let openMatch: RegExpExecArray | null;
  while ((openMatch = openTag.exec(rest)) !== null) {
    const start: number = openMatch.index ?? 0;
    const openText: string = openMatch[0];
    const afterOpen = rest.slice(start + openText.length);
    const closeMatch = closeTag.exec(afterOpen);
    if (closeMatch === null) break;
    const end = start + openText.length + closeMatch.index + closeMatch[0].length;
    parts.push(rest.slice(start, end));
    rest = rest.slice(end);
    openTag.lastIndex = 0;
    closeTag.lastIndex = 0;
  }
  return parts;
}

function extractTagContent(html: string, tag: string): string | null {
  const openTag = new RegExp(`<${tag}[\\s>]`, "iu");
  const closeTag = new RegExp(`</${tag}>`, "iu");
  const openMatch: RegExpExecArray | null = openTag.exec(html);
  if (openMatch === null) return null;
  const index: number = openMatch.index ?? 0;
  const openText: string = openMatch[0];
  const afterOpen = html.slice(index + openText.length);
  const closeMatch = closeTag.exec(afterOpen);
  if (closeMatch === null) return null;
  return afterOpen.slice(0, closeMatch.index);
}

function countOpenTags(html: string, tag: string): number {
  const re = new RegExp(`<${tag}[\\s>]`, "giu");
  return (html.match(re) ?? []).length;
}

function stripTags(html: string): string {
  return html.replaceAll(/<[^>]*>/gu, "");
}

/** Assert header/body cell counts line up (Bun ships no DOMParser). */
function tableShape(html: string): { headerCells: number; bodyCellMismatches: number }[] {
  const shapes: { headerCells: number; bodyCellMismatches: number }[] = [];
  const tables = splitOuterTags(html, "table");
  for (const table of tables) {
    if (!table.includes('class="table"')) continue;
    const thead = extractTagContent(table, "thead");
    const headerCells = thead === null ? 0 : countOpenTags(thead, "th");
    let bodyCellMismatches = 0;
    const tbody = extractTagContent(table, "tbody");
    if (tbody !== null) {
      const rows = splitOuterTags(tbody, "tr");
      for (const row of rows) {
        if (row.includes("<th")) continue;
        const bodyCells = countOpenTags(row, "td");
        if (bodyCells !== headerCells) bodyCellMismatches += 1;
      }
    }
    shapes.push({ headerCells, bodyCellMismatches });
  }
  return shapes;
}

function headerLabels(html: string): string[] {
  const labels: string[] = [];
  const tables = splitOuterTags(html, "table");
  for (const table of tables) {
    if (!table.includes('class="table"')) continue;
    const thead = extractTagContent(table, "thead");
    if (thead === null) continue;
    const headerRow = extractTagContent(thead, "tr");
    if (headerRow === null) continue;
    for (const cell of splitOuterTags(headerRow, "th")) {
      labels.push(stripTags(cell).trim());
    }
  }
  return labels;
}

describe("library table header/body alignment", () => {
  test.each([
    ["/tv", "tv"],
    ["/movies", "movies"],
  ])("%s header/body cell counts match", async (path, module) => {
    const { app, db } = bootModule(module as "tv" | "movies");
    seedItem(db, module as "tv" | "movies");

    const response = await app.handle(new Request(`http://localhost${path}?view=list`));
    expect(response.status).toBe(200);
    const html = await response.text();

    const shapes = tableShape(html);
    // Each page renders exactly one library table.
    expect(shapes.length).toBe(1);
    expect(shapes[0]?.headerCells).toBe(5);
    expect(shapes[0]?.bodyCellMismatches).toBe(0);
  });

  test.each([
    ["/tv", "tv"],
    ["/movies", "movies"],
  ])("%s renders table labels including Select", async (path, module) => {
    const { app, db } = bootModule(module as "tv" | "movies");
    seedItem(db, module as "tv" | "movies");

    const response = await app.handle(new Request(`http://localhost${path}?view=list`));
    expect(response.status).toBe(200);
    const html = await response.text();

    const labels = headerLabels(html);
    expect(labels).toContain("Select");
    expect(labels).not.toContain("ID");
    expect(labels).toContain("Status");
    expect(labels).toContain("Quality");
    expect(labels).toContain("Detail");
  });

  test.each([
    ["/tv", "tv"],
    ["/movies", "movies"],
  ])("%s manual search table exposes Quality and Decision sort keys", async (path, module) => {
    const named = module === "tv" ? "Breaking Bad.S01E01" : "The.Matrix.2008";
    const { app, db } = bootModule(module as "tv" | "movies", {
      enabled: () => [{ id: 1, name: "Fake Indexer" }],
      list: () => [{ id: 1, name: "Fake Indexer" }],
      search: async () =>
        [
          {
            title: `${named}.1080p.BluRay`,
            size: 1_000_000_000,
            seeders: 10,
            leechers: 0,
            peers: 5,
            infohash: null,
            guid: "fake-1",
            indexer: "Fake Indexer",
            category: null,
            publishDate: null,
            link: "http://fake/link",
          },
          {
            title: `${named}.720p.WEB-DL`,
            size: 700_000_000,
            seeders: 20,
            leechers: 0,
            peers: 15,
            infohash: null,
            guid: "fake-2",
            indexer: "Fake Indexer",
            category: null,
            publishDate: null,
            link: "http://fake/link",
          },
        ] satisfies readonly Release[],
    });
    const itemId = seedItem(db, module as "tv" | "movies");

    const response = await app.handle(new Request(`http://localhost${path}/${itemId}/search?query=test`));
    expect(response.status).toBe(200);
    const html = await response.text();

    expect(html).toContain('data-sort-key="quality"');
    expect(html).toContain('data-sort-key="decision"');
    expect(html).toContain('data-sort-value="1"');
    expect(html).toContain('data-sort-value="0"');
    expect(html.match(/aria-sort="none"/gu)?.length ?? 0).toBe(7);
    expect(html).not.toContain("data-sort-direction");
    expect(/<button[^>]*data-sort-key[^>]*aria-sort/u.test(html)).toBe(false);
    expect(html.match(/>↕<\/span>/gu)?.length ?? 0).toBe(7);
  });
});

describe("unmonitoring what is wanted", () => {
  test.each(["movies", "tv"] as const)("is offered on the wanted list of %s only", async (module) => {
    const { app, db } = bootModule(module);
    if (module === "tv") {
      addSeries(createLibraryRepository(db), "Breaking Bad", ["2020-01-01"]);
    } else {
      seedItem(db, module);
    }
    const path = module === "tv" ? "/tv" : "/movies";
    const page = async (address: string): Promise<string> => {
      const response = await app.handle(new Request(`http://localhost${address}`));
      return response.text();
    };

    const wanted = await page(`${path}?filter=wanted`);

    expect(await page(path)).not.toContain("unmonitor-wanted");
    expect(wanted).toContain('action="/settings/library/unmonitor-wanted"');
    expect(wanted).toContain(`name="from" value="${module}" type="hidden"`);
    expect(wanted).toContain(`<option value="${module}" selected data-confirm-name=`);
    expect(wanted).toContain('data-confirm="Stop monitoring everything wanted in {module}?"');
    expect(wanted).toContain(
      'data-confirm-detail="They are no longer searched for or grabbed automatically.\nYou can undo this for up to 15 minutes, until Cevarr restarts."',
    );
    expect(wanted).toContain('data-confirm-name="all libraries"');
  });
});
