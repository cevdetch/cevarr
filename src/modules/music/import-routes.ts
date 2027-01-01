/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
/* eslint-disable import/max-dependencies -- the import routes compose the import service and the shared views */
import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import type { DownloadRow } from "../../core/downloads/types";
import { findUnusedEntryForImport } from "../../core/downloads/unused-actions";
import { LIBRARY_MODULES, libraryFor, owningModule } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import { BetterFilesError } from "../../core/import/worse-files";
import type { MusicDeps } from "../../core/modules";
import { redirectWithFlash } from "../../ui/flash";
import { itemCrumb } from "../../ui/item-pages";
import { hasModulePage, htmlPage } from "../../ui/layout";
import type { Crumb } from "../../ui/layout";
import { replaceBetterPage } from "../../ui/replace-better";
import { errorPage, formValue } from "../../ui/routes/responses";
import { albumImportPage, nothingToImportPage } from "./import-views";
import type { MusicService } from "./service";
import { waitFor } from "./wait";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface MusicImportHelpers {
  readonly activeModules: () => readonly LibraryModule[];
  readonly finished: (itemId: number) => readonly DownloadRow[];
  readonly trail: (itemId: number) => readonly Crumb[];
  readonly failed: (error: unknown, itemId: number) => Response;
  readonly askToReplace: (
    subject: { readonly itemId: number; readonly releaseTitle: string },
    error: BetterFilesError,
    fields: readonly (readonly [string, string])[],
  ) => Response;
  readonly notFound: () => Response;
}

interface MusicRouteContext {
  readonly context: MusicDeps;
  readonly service: MusicService;
  readonly helpers: MusicImportHelpers;
}

function createHelpers(context: MusicDeps): MusicImportHelpers {
  const { settings, logger, library, downloads } = context;
  const trail = (itemId: number): readonly Crumb[] => {
    const { basePath, longLabel } = libraryFor("music");
    const item = library.findItemById(itemId);
    return [{ href: basePath, label: longLabel }, ...(item === null ? [] : [itemCrumb("music", item)])];
  };
  return {
    activeModules: () =>
      LIBRARY_MODULES.filter((entry) => entry === "music" || hasModulePage(settings, `/${owningModule(entry)}`)),
    finished: (itemId) => downloads.listDownloads({ itemId, status: "completed" }),
    trail,
    failed: (error, itemId) => {
      logger.error("album import failed", { itemId, error: messageOf(error) });
      return errorPage(
        { settings },
        "Import not possible",
        messageOf(error),
        502,
        { href: `/music/${String(itemId)}`, label: "Back to album" },
        "/music",
      );
    },
    askToReplace: ({ itemId, releaseTitle }, error, fields) => {
      const title = library.findItemById(itemId)?.title ?? "";
      const base = `/music/${String(itemId)}`;
      const body = replaceBetterPage({
        heading: `Import — ${title}`,
        releaseTitle,
        reason: error.message,
        action: `${base}/import`,
        fields,
        required: true,
        backHref: base,
        backLabel: "Back to album",
      });
      return htmlPage(body, { title: "Import album", active: "/music", settings, crumb: trail(itemId) });
    },
    notFound: () =>
      errorPage(
        { settings },
        "Album not found",
        "This album is not in the library.",
        404,
        { href: "/music", label: "Back to music" },
        "/music",
      ),
  };
}

async function renderAlbumImport(deps: MusicRouteContext, request: Request, rawId: string): Promise<Response> {
  const { context, service, helpers } = deps;
  const { db, settings, library, downloads, importPipeline } = context;
  const itemId = service.music.findAlbum(Number(rawId))?.itemId ?? 0;
  const item = library.findItemById(itemId);
  if (item === null) {
    return helpers.notFound();
  }
  const pageMeta = { title: "Import album", active: "/music", settings, crumb: helpers.trail(itemId) };
  if (importPipeline.albums === undefined) {
    return htmlPage(nothingToImportPage(item), pageMeta);
  }
  const { searchParams } = new URL(request.url);
  const unusedKey = searchParams.get("unused")?.trim() ?? "";
  let target: {
    readonly download: { readonly id: number; readonly releaseTitle: string; readonly savePath: string };
    readonly unusedKey?: string;
    readonly others: readonly DownloadRow[];
  };
  if (unusedKey === "") {
    const waiting = helpers.finished(itemId);
    const asked = Number(searchParams.get("download") ?? "");
    const download = waiting.find((row) => row.id === asked) ?? waiting[0];
    if (download === undefined) {
      return htmlPage(nothingToImportPage(item), pageMeta);
    }
    target = { download, others: waiting.filter((row) => row !== download) };
  } else {
    const { entry } = await findUnusedEntryForImport(
      { db, library, downloads, activeModules: helpers.activeModules() },
      unusedKey,
    );
    if (entry === null) {
      return htmlPage(nothingToImportPage(item), pageMeta);
    }
    target = {
      download: { id: 0, releaseTitle: entry.name, savePath: entry.path },
      unusedKey: entry.key,
      others: [],
    };
  }
  try {
    const editions = await service.listEditions(itemId);
    // Only editions of this album; anything else in the address is ignored.
    const edition = editions.find((entry) => entry.id === searchParams.get("edition"));
    const inspection = await importPipeline.albums.inspect(itemId, target.download.savePath, edition?.id);
    return htmlPage(
      albumImportPage({
        item,
        download: target.download,
        ...(target.unusedKey === undefined ? {} : { unusedKey: target.unusedKey }),
        others: target.others,
        editions,
        inspection,
      }),
      pageMeta,
    );
  } catch (error) {
    return helpers.failed(error, itemId);
  }
}

type PostTarget =
  | { readonly error: Response }
  | {
      readonly releaseTitle: string;
      readonly idField: readonly [string, string];
      readonly runImport: (editionId: string) => Promise<{ readonly files: readonly unknown[] }>;
    };

async function resolveAlbumPostTarget(
  deps: MusicRouteContext,
  input: {
    readonly itemId: number;
    readonly form: Parameters<typeof formValue>[0];
    readonly tracks: ReadonlyMap<string, string>;
    readonly replaceBetter: boolean;
    readonly asked: boolean;
  },
): Promise<PostTarget> {
  const { context, helpers } = deps;
  const { db, library, downloads, downloadsService } = context;
  const { itemId, form, tracks, replaceBetter, asked } = input;
  const unusedKey = formValue(form, "unused")?.trim() ?? "";
  if (unusedKey === "") {
    const downloadId = Number(formValue(form, "download") ?? "");
    const download = helpers.finished(itemId).find((row) => row.id === downloadId);
    if (download === undefined) {
      return {
        error: redirectWithFlash(`/music/${String(itemId)}`, {
          type: "error",
          message: "That download is no longer waiting for an import.",
        }),
      };
    }
    const { releaseTitle } = download;
    return {
      releaseTitle,
      idField: ["download", String(download.id)],
      runImport: async (editionId: string): Promise<{ readonly files: readonly unknown[] }> => {
        const result = await downloadsService.importDownload(download.id, {
          sourcePath: download.savePath,
          choice: { editionId, tracks },
          replaceBetter,
          askFirst: !asked,
        });
        return result;
      },
    };
  }
  const { entry } = await findUnusedEntryForImport(
    { db, library, downloads, activeModules: helpers.activeModules() },
    unusedKey,
  );
  if (entry === null) {
    return {
      error: redirectWithFlash(`/music/${String(itemId)}`, {
        type: "error",
        message: "That unused download is no longer available to import.",
      }),
    };
  }
  return {
    releaseTitle: entry.name,
    idField: ["unused", entry.key],
    runImport: async (editionId: string): Promise<{ readonly files: readonly unknown[] }> => {
      const result = await downloadsService.importPath({
        itemId,
        sourcePath: entry.path,
        releaseTitle: entry.name,
        choice: { editionId, tracks },
        replaceBetter,
        askFirst: !asked,
      });
      return result;
    },
  };
}

async function submitAlbumImport(deps: MusicRouteContext, request: Request, rawId: string): Promise<Response> {
  const { service, helpers } = deps;
  const form = await request.formData();
  const itemId = service.music.findAlbum(Number(rawId))?.itemId ?? 0;
  if (itemId === 0) {
    return helpers.notFound();
  }
  const asked = formValue(form, "asked") === "1";
  const given = form.getAll("track").map(String);
  const files = form.getAll("file").map(String);
  const tracks = new Map(files.map((file, index) => [file, given[index] ?? ""]));
  const target = await resolveAlbumPostTarget(deps, {
    itemId,
    form,
    tracks,
    replaceBetter: formValue(form, "replaceBetter") === "on",
    asked,
  });
  if ("error" in target) {
    return target.error;
  }
  try {
    const editions = await service.listEditions(itemId);
    const edition = editions.find((entry) => entry.id === formValue(form, "edition"));
    if (edition === undefined) {
      throw new Error("MusicBrainz no longer lists that edition.");
    }
    const { files: placed } = await target.runImport(edition.id);
    return redirectWithFlash(`/music/${String(itemId)}`, {
      type: "success",
      message: `Imported ${String(placed.length)} ${placed.length === 1 ? "file" : "files"}.`,
    });
  } catch (error) {
    if (error instanceof BetterFilesError && !asked) {
      return helpers.askToReplace({ itemId, releaseTitle: target.releaseTitle }, error, [
        target.idField,
        ["edition", formValue(form, "edition") ?? ""],
        ...files.flatMap((file, index): [string, string][] => [
          ["file", file],
          ["track", given[index] ?? ""],
        ]),
      ]);
    }
    return helpers.failed(error, itemId);
  }
}

/** The finished downloads of an album by hand: which edition, and which file is which track. */
export function importRoutes(context: MusicDeps, service: MusicService): AnyElysia {
  const helpers = createHelpers(context);
  return new Elysia()
    .get("/music/:id/import", async ({ request, params, server }): Promise<Response> => {
      waitFor(server, request);
      const response = await renderAlbumImport({ context, service, helpers }, request, params.id);
      return response;
    })
    .post("/music/:id/import", async ({ request, params, server }): Promise<Response> => {
      waitFor(server, request);
      const response = await submitAlbumImport({ context, service, helpers }, request, params.id);
      return response;
    });
}
