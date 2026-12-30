/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { AnyElysia, Elysia } from "elysia";
import type { Database } from "bun:sqlite";
import { nameRefusal, tidyName } from "../version-name";
import { parseBaseUrl } from "../../core/base-url";
import type { LibraryModule } from "../../core/libraries";
import { createLibraryImport } from "../../core/library/migrate/service";
import type { ImportChoices, LibraryImport, LibraryImportDeps } from "../../core/library/migrate/service";
import type { OldApp } from "../../core/library/migrate/types";
import { createLibraryRepository } from "../../core/library/repository";
import type { Logger } from "../../core/logging";
import type { MetadataProvider } from "../../core/metadata/types";
import type { ModuleManifest } from "../../core/modules";
import { createReleasesRepository } from "../../core/releases/repository";
import type { SettingsService } from "../../core/settings";
import { redirectWithFlash } from "../flash";
import { appNames, importFailure, importPage } from "./import";
import type { ImportPageOptions } from "./import";
import { formValue, page } from "./responses";

export interface ImportRoutesDeps {
  readonly db: Database;
  readonly logger: Logger;
  readonly metadata: MetadataProvider;
  readonly settings: SettingsService;
  readonly modules?: readonly ModuleManifest[];
  readonly refreshItem?: LibraryImportDeps["refreshItem"];
  readonly scanners?: LibraryImportDeps["scanners"];
}

const IMPORT_PATH = "/import";

/** The apps the active modules stand in for. */
export function oldApps(modules: readonly ModuleManifest[] = []): readonly OldApp[] {
  return [...new Set(modules.flatMap(({ oldApp }) => oldApp ?? []))];
}

function activeLibraries(modules: readonly ModuleManifest[] = []): ReadonlySet<LibraryModule> {
  return new Set(modules.flatMap(({ libraries = [] }) => libraries.map(({ id }) => id)));
}

/** One for the app, because it holds the import at work. */
function importsFor({ db, logger, metadata, refreshItem, scanners, modules }: ImportRoutesDeps): LibraryImport {
  return createLibraryImport({
    db,
    logger,
    metadata,
    refreshItem,
    scanners,
    active: activeLibraries(modules),
    library: createLibraryRepository(db),
    releases: createReleasesRepository(db),
  });
}

/** The choices of a sent preview, where a folder can be left out, or what is wrong with them. */
function choicesIn(form: Parameters<typeof formValue>[0], imports: LibraryImport): ImportChoices | string {
  const state = imports.state();
  if (state.phase !== "preview") {
    return "This preview is gone. Connect again to get a new one.";
  }
  const version = tidyName(formValue(form, "version"));
  const refusal = version === "" ? null : nameRefusal(version, []);
  if (refusal !== null) {
    return refusal;
  }
  const { roots, profiles } = state.preview;
  const numbers = (name: string, count: number): (number | null)[] =>
    Array.from({ length: count }, (_, index) => Number(formValue(form, `${name}${String(index)}`) ?? "") || null);
  return {
    roots: numbers("root", roots.length),
    profiles: numbers("profile", profiles.length),
    version: version === "" ? null : version,
  };
}

/** Importing the library of another app; there are no such pages when no active module stands in for one. */
export function withImportRoutes(app: AnyElysia, deps: ImportRoutesDeps): AnyElysia {
  const apps = oldApps(deps.modules);
  if (apps.length === 0) {
    return app;
  }
  const { db, logger } = deps;
  const imports = importsFor(deps);

  function show(status = 200, tried?: ImportPageOptions["tried"]): Response {
    const crumb = { href: "/scan", label: "Library scan" };
    return page(
      deps,
      importPage({ db, apps, state: imports.state(), tried }),
      "Import a library",
      "/scan",
      status,
      `Take over what ${appNames(apps)} has`,
      crumb,
      "importing",
    );
  }

  async function withChoices(request: Request, act: (choices: ImportChoices) => void): Promise<Response> {
    const choices = choicesIn(await request.formData(), imports);
    if (typeof choices === "string") {
      return redirectWithFlash(IMPORT_PATH, { type: "error", message: choices });
    }
    act(choices);
    return Response.redirect(IMPORT_PATH, 303);
  }

  const routes = app as Elysia;
  return routes
    .get(IMPORT_PATH, (): Response => show())
    .post("/import/connect", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const asked = apps.find(({ id }) => id === formValue(form, "app"));
      const address = formValue(form, "address")?.trim() ?? "";
      const apiKey = formValue(form, "apiKey")?.trim() ?? "";
      if (asked === undefined) {
        return show(400);
      }
      const again = (error: string): Response => show(400, { app: asked.id, address, error });
      const baseUrl = parseBaseUrl(address);
      if (baseUrl === null) {
        return again(`Enter the address like ${asked.exampleAddress}.`);
      }
      // A key is one word; anything else cannot be sent.
      if (!/^[\w.-]+$/u.test(apiKey)) {
        return again("Enter the API key as the app shows it.");
      }
      try {
        const started = await imports.start(asked, { baseUrl, apiKey });
        return started
          ? Response.redirect(IMPORT_PATH, 303)
          : redirectWithFlash(IMPORT_PATH, { type: "error", message: "Another import is still at work." });
      } catch (error) {
        logger.warn("import not started", { app: asked.id, error });
        return again(importFailure(error, asked));
      }
    })
    .post("/import/check", async ({ request }): Promise<Response> => {
      const answer = await withChoices(request, imports.check);
      return answer;
    })
    .post("/import/run", async ({ request }): Promise<Response> => {
      const answer = await withChoices(request, imports.run);
      return answer;
    })
    .post("/import/clear", (): Response => {
      imports.clear();
      return Response.redirect(IMPORT_PATH, 303);
    });
}
