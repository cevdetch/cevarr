/* eslint-disable import/max-dependencies -- album routes compose the module and the shared pages */
/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import { createMediaFilesRepository } from "../../core/import/repository";
import { libraryFilter, listLibrary } from "../../core/library/listing";
import { libraryFor } from "../../core/libraries";
import type { ItemRow } from "../../core/library/repository";
import type { CoverIds } from "../../core/metadata/cover-art";
import type { MusicDeps } from "../../core/modules";
import type { AlbumRow } from "../../core/music/repository";
import { createWanted } from "../../core/releases/wanted";
import { noClientReason } from "../../core/downloads/types";
import { CLIENT_SETTINGS } from "../../core/search-and-grab";
import { blockedImports } from "../../core/downloads/blocked-import";
import { lastSearches } from "../../core/search-outcomes";
import { buildReplacementNotices } from "../../ui/replacement-notice";
import { redirectWithFlash } from "../../ui/flash";
import { downloadClientNames, itemCrumb, itemNotFound, itemPages } from "../../ui/item-pages";
import { htmlPage, timezoneOf } from "../../ui/layout";
import type { ShellOptions } from "../../ui/layout";
import { libraryListPage } from "../../ui/library-views";
import { listView, rememberView } from "../../ui/list-view";
import { errorPage, formValue } from "../../ui/routes/responses";
import { wantedReturn } from "../../ui/wanted-return";
import type { MusicService } from "./service";
import { albumPage, editionsPage, musicTabs } from "./views";
import { waitFor } from "./wait";

/** Fills whole rows of the grid at most widths. */
const PAGE_SIZE = 24;
const COVER_AGE_SECONDS = 24 * 60 * 60;
const NO_COVER =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#888" stroke-width="0.6"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="2"/></svg>';

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function albumRoutes(context: MusicDeps, service: MusicService): AnyElysia {
  const { settings, logger, library, releases, downloads, grabDecision } = context;
  const { music } = service;
  const mediaFiles = createMediaFilesRepository(context.db);

  function show(body: string, title: string, crumb?: ShellOptions["crumb"]): Response {
    return htmlPage(body, {
      title,
      active: "/music",
      settings,
      ...(crumb === undefined ? {} : { crumb }),
    });
  }

  function find(id: string): { readonly item: ItemRow; readonly album: AlbumRow } | null {
    const album = music.findAlbum(Number(id));
    const item = album === null ? null : library.findItemById(album.itemId);
    return album === null || item === null ? null : { item, album };
  }

  async function coverResponse(ids: CoverIds | null): Promise<Response> {
    let file: string | null = null;
    try {
      file = ids === null ? null : ((await context.coverArt?.coverFor(ids)) ?? null);
    } catch (error) {
      logger.error("cover not read", { album: ids?.releaseGroupId, error: messageOf(error) });
    }
    return file === null
      ? new Response(NO_COVER, { headers: { "content-type": "image/svg+xml", "cache-control": "no-store" } })
      : new Response(Bun.file(file), {
          headers: { "cache-control": `private, max-age=${String(COVER_AGE_SECONDS)}` },
        });
  }

  const notFound = (): Response => itemNotFound(context, "music");

  function lookupFailed(error: unknown, itemId: number): Response {
    logger.error("MusicBrainz lookup failed", { itemId, error: messageOf(error) });
    return errorPage(
      { settings },
      "MusicBrainz did not answer",
      "Cevarr could not read this album from MusicBrainz. It is often busy for a moment; try again.",
      502,
      { href: `/music/${String(itemId)}`, label: "Back to album" },
      "/music",
    );
  }

  return (
    new Elysia()
      .get("/music", ({ request }): Response => {
        const { searchParams } = new URL(request.url);
        const filter = libraryFilter(searchParams.get("filter"));
        const query = searchParams.get("query");
        const start = Math.trunc(Number(searchParams.get("offset") ?? "0"));
        const offset = Math.max(0, start || 0);
        const { items, total, size } = listLibrary(context.db, context.settings, {
          module: "music",
          filter,
          limit: PAGE_SIZE,
          offset,
          query,
        });
        const body = libraryListPage({
          module: "music",
          title: "Music",
          itemLabel: "album",
          itemLabelPlural: "albums",
          addLabel: "Add music",
          tabs: musicTabs("albums"),
          view: listView(request),
          filter,
          query,
          items: items.map((item) => ({
            id: item.id,
            title: item.title,
            by: music.findAlbum(item.id)?.artistCredit ?? "Unknown artist",
            year: item.year,
            status: item.status,
            failed: item.failed,
            monitor: item.monitor,
            quality: item.quality,
            mediaFileId: item.mediaFileId,
            picture: `/music/${String(item.id)}/cover`,
          })),
          total,
          librarySize: size,
          limit: PAGE_SIZE,
          offset,
          error: null,
          clients: downloads.listDownloadClients(),
          selected: searchParams.getAll("selected"),
        });
        return rememberView(show(body, "Music"), request);
      })
      .get("/music/:id", ({ params }): Response => {
        const found = find(params.id);
        const artist = found === null ? null : music.findArtist(found.album.artistId);
        if (found === null || artist === null) {
          return notFound();
        }
        const { item, album } = found;
        const folder = library.findRootFolders("music").find((row) => row.id === item.rootFolderId);
        const body = albumPage({
          item,
          album,
          artist,
          status:
            createWanted({ db: context.db, settings: context.settings }).statuses([item.id]).get(item.id) ?? "missing",
          tracks: music.listTracks(item.id),
          files: mediaFiles.findMediaFilesByItem(item.id),
          history: downloads.listHistory({ itemId: item.id, limit: 50 }),
          clientNames: downloadClientNames(downloads, item.id),
          profileName: releases.findItemQualityProfile(item.id)?.name ?? null,
          folder: folder?.path ?? null,
          query: grabDecision.queries(item)[0] ?? item.title,
          waiting: downloads.listDownloads({ itemId: item.id, status: "completed" }),
          timezone: timezoneOf(settings),
          lastSearch: lastSearches(context.db, item.id).item,
          blocked: blockedImports(downloads, item.id),
          downloads:
            createWanted({ db: context.db, settings: context.settings }).downloads([item.id]).get(item.id) ?? [],
          clients: downloads.listDownloadClients(),
          silent: context.downloadsService.silentClients(),
          replacements: buildReplacementNotices(context, item.id),
        });
        return show(body, item.year === null ? item.title : `${item.title} (${String(item.year)})`, {
          href: libraryFor("music").basePath,
          label: libraryFor("music").longLabel,
        });
      })
      .get("/music/:id/cover", async ({ params, request, server }): Promise<Response> => {
        waitFor(server, request);
        const found = find(params.id);
        const response = await coverResponse(
          found === null ? null : { editionId: found.album.editionId, releaseGroupId: found.item.providerId },
        );
        return response;
      })
      // An album that is not in the library yet.
      .get("/music/covers/:groupId", async ({ params, request, server }): Promise<Response> => {
        waitFor(server, request);
        const response = await coverResponse({ editionId: null, releaseGroupId: params.groupId });
        return response;
      })
      .post("/music/:id/refresh", async ({ params, request, server }): Promise<Response> => {
        waitFor(server, request);
        const found = find(params.id);
        if (found === null) {
          return notFound();
        }
        const { id } = found.item;
        try {
          await service.refreshAlbum(id);
        } catch (error) {
          return lookupFailed(error, id);
        }
        return redirectWithFlash(`/music/${String(id)}`, {
          type: "success",
          message: "Metadata refreshed.",
        });
      })
      .get("/music/:id/editions", async ({ params, request, server }): Promise<Response> => {
        waitFor(server, request);
        const found = find(params.id);
        if (found === null) {
          return notFound();
        }
        try {
          const editions = await service.listEditions(found.item.id);
          return show(editionsPage({ ...found, editions }), "Editions", [
            { href: libraryFor("music").basePath, label: libraryFor("music").longLabel },
            itemCrumb("music", found.item),
          ]);
        } catch (error) {
          return lookupFailed(error, found.item.id);
        }
      })
      .post("/music/:id/editions", async ({ request, params, server }): Promise<Response> => {
        waitFor(server, request);
        const form = await request.formData();
        const found = find(params.id);
        if (found === null) {
          return notFound();
        }
        const { id } = found.item;
        const editionId = formValue(form, "editionId") ?? "";
        let known = true;
        try {
          if (editionId === "") {
            await service.unpinEdition(id);
          } else {
            known = await service.pinEdition(id, editionId);
          }
        } catch (error) {
          return lookupFailed(error, id);
        }
        return redirectWithFlash(`/music/${String(id)}`, {
          type: known ? "success" : "error",
          message: known ? "Edition changed." : "MusicBrainz no longer lists that edition.",
        });
      })
      .post("/music/:id/auto-search", async ({ params, request }): Promise<Response> => {
        // A form with no fields and no token sends no content type.
        const form = request.headers.has("content-type") ? await request.formData() : new FormData();
        const found = find(params.id);
        if (found === null) {
          return notFound();
        }
        const target = wantedReturn(formValue(form, "return")) ?? `/music/${String(found.item.id)}`;
        const unable = noClientReason(downloads.listDownloadClients());
        if (unable !== null) {
          return redirectWithFlash(target, {
            type: "error",
            message: unable,
            action: CLIENT_SETTINGS,
          });
        }
        const { grabbed, reason } = await service.searchAlbum(found.item.id, {
          record: true,
        });
        return redirectWithFlash(target, {
          type: grabbed === null ? "info" : "success",
          message: grabbed === null ? reason : `Grabbed ${grabbed}.`,
        });
      })
      .use(itemPages(context, "music"))
  );
}
