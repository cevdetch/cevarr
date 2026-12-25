/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
/* eslint-disable import/max-dependencies -- the import routes compose the import service and the shared views */
import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import type { DownloadRow } from "../../core/downloads/types";
import { libraryFor } from "../../core/libraries";
import { BetterFilesError } from "../../core/import/worse-files";
import type { MusicDeps } from "../../core/modules";
import { redirectWithFlash } from "../../ui/flash";
import { itemCrumb } from "../../ui/item-pages";
import { htmlPage } from "../../ui/layout";
import type { Crumb } from "../../ui/layout";
import { replaceBetterPage } from "../../ui/replace-better";
import { errorPage, formValue } from "../../ui/routes/responses";
import { albumImportPage, nothingToImportPage } from "./import-views";
import type { MusicService } from "./service";
import { waitFor } from "./wait";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The finished downloads of an album by hand: which edition, and which file is which track. */
export function importRoutes(context: MusicDeps, service: MusicService): AnyElysia {
  const { settings, logger, library, downloads, downloadsService, importPipeline } = context;

  function finished(itemId: number): readonly DownloadRow[] {
    return downloads.listDownloads({ itemId, status: "completed" });
  }

  /** The library, then the album the import is for. */
  function trail(itemId: number): readonly Crumb[] {
    const { basePath, longLabel } = libraryFor("music");
    const item = library.findItemById(itemId);
    return [
      { href: basePath, label: longLabel },
      ...(item === null ? [] : [itemCrumb("music", item)]),
    ];
  }

  function failed(error: unknown, itemId: number): Response {
    logger.error("album import failed", { itemId, error: messageOf(error) });
    return errorPage(
      { settings },
      "Import not possible",
      messageOf(error),
      502,
      { href: `/music/${String(itemId)}`, label: "Back to album" },
      "/music",
    );
  }

  /** The files on disk are better than the chosen ones: nothing is replaced without a tick. */
  function askToReplace(
    download: DownloadRow,
    error: BetterFilesError,
    fields: readonly (readonly [string, string])[],
  ): Response {
    const itemId = download.itemId ?? 0;
    const title = library.findItemById(itemId)?.title ?? "";
    const base = `/music/${String(itemId)}`;
    const body = replaceBetterPage({
      heading: `Import — ${title}`,
      releaseTitle: download.releaseTitle,
      reason: error.message,
      action: `${base}/import`,
      fields,
      required: true,
      backHref: base,
      backLabel: "Back to album",
    });
    const crumb = trail(itemId);
    return htmlPage(body, { title: "Import album", active: "/music", settings, crumb });
  }

  function notFound(): Response {
    return errorPage(
      { settings },
      "Album not found",
      "This album is not in the library.",
      404,
      { href: "/music", label: "Back to music" },
      "/music",
    );
  }

  return new Elysia()
    .get("/music/:id/import", async ({ request, params, server }): Promise<Response> => {
      waitFor(server, request);
      const itemId = service.music.findAlbum(Number(params.id))?.itemId ?? 0;
      const item = library.findItemById(itemId);
      if (item === null) {
        return notFound();
      }
      const { searchParams } = new URL(request.url);
      const waiting = finished(itemId);
      const asked = Number(searchParams.get("download") ?? "");
      const download = waiting.find((row) => row.id === asked) ?? waiting[0];
      const page = { title: "Import album", active: "/music", settings, crumb: trail(itemId) };
      if (download === undefined || importPipeline.albums === undefined) {
        return htmlPage(nothingToImportPage(item), page);
      }
      try {
        const editions = await service.listEditions(itemId);
        // Only editions of this album; anything else in the address is ignored.
        const edition = editions.find((entry) => entry.id === searchParams.get("edition"));
        const inspection = await importPipeline.albums.inspect(
          itemId,
          download.savePath,
          edition?.id,
        );
        const others = waiting.filter((row) => row !== download);
        return htmlPage(albumImportPage({ item, download, others, editions, inspection }), page);
      } catch (error) {
        return failed(error, itemId);
      }
    })
    .post("/music/:id/import", async ({ request, params, server }): Promise<Response> => {
      waitFor(server, request);
      const form = await request.formData();
      const itemId = service.music.findAlbum(Number(params.id))?.itemId ?? 0;
      if (itemId === 0) {
        return notFound();
      }
      const downloadId = Number(formValue(form, "download") ?? "");
      const download = finished(itemId).find((row) => row.id === downloadId);
      if (download === undefined) {
        return redirectWithFlash(`/music/${String(itemId)}`, {
          type: "error",
          message: "That download is no longer waiting for an import.",
        });
      }
      const asked = formValue(form, "asked") === "1";
      const given = form.getAll("track").map(String);
      const files = form.getAll("file").map(String);
      const tracks = new Map(files.map((file, index) => [file, given[index] ?? ""]));
      try {
        const editions = await service.listEditions(itemId);
        const edition = editions.find((entry) => entry.id === formValue(form, "edition"));
        if (edition === undefined) {
          throw new Error("MusicBrainz no longer lists that edition.");
        }
        const { files: placed } = await downloadsService.importDownload(download.id, {
          sourcePath: download.savePath,
          choice: { editionId: edition.id, tracks },
          replaceBetter: formValue(form, "replaceBetter") === "on",
          askFirst: !asked,
        });
        return redirectWithFlash(`/music/${String(itemId)}`, {
          type: "success",
          message: `Imported ${String(placed.length)} ${placed.length === 1 ? "file" : "files"}.`,
        });
      } catch (error) {
        if (error instanceof BetterFilesError && !asked) {
          return askToReplace(download, error, [
            ["download", String(download.id)],
            ["edition", formValue(form, "edition") ?? ""],
            ...files.flatMap((file, index): [string, string][] => [
              ["file", file],
              ["track", given[index] ?? ""],
            ]),
          ]);
        }
        return failed(error, itemId);
      }
    });
}
