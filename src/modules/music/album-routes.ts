/* eslint-disable import/max-dependencies -- album routes compose the module and the shared pages */
/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import { Elysia, type AnyElysia } from "elysia";
import { createMediaFilesRepository } from "../../core/import/repository";
import type { Release } from "../../core/indexers/types";
import { libraryFor } from "../../core/libraries";
import type { FindItemsOptions, ItemRow } from "../../core/library/repository";
import type { MusicDeps } from "../../core/modules";
import type { AlbumRow } from "../../core/music/repository";
import { registerSnapshot } from "../../core/undo";
import { redirectWithFlash } from "../../ui/flash";
import { htmlPage } from "../../ui/layout";
import {
  libraryListPage,
  libraryManualSearchPage,
  type LibraryManualSearchPageOptions,
} from "../../ui/library-views";
import { errorPage, formValue } from "../../ui/routes/responses";
import { chosenId, musicChoices } from "./choices";
import type { MusicService } from "./service";
import { albumDeletePage, albumEditPage, albumPage, editionsPage, musicTabs } from "./views";
import { waitFor } from "./wait";

const PAGE_SIZE = 25;
const COVER_AGE_SECONDS = 24 * 60 * 60;
const FILTERS: Readonly<Record<string, Pick<FindItemsOptions, "monitor" | "status">>> = {
  all: {},
  monitored: { monitor: true },
  missing: { status: "missing" },
  downloading: { status: "downloading" },
};
const NO_COVER =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#888" stroke-width="0.6"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="2"/></svg>';

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function albumRoutes(context: MusicDeps, service: MusicService): AnyElysia {
  const { settings, logger, library, releases, downloads, grabDecision } = context;
  const { music } = service;
  const mediaFiles = createMediaFilesRepository(context.db);
  const { itemType } = libraryFor("music");

  function show(body: string, title: string): Response {
    return htmlPage(body, { title, active: "/music", settings });
  }

  function find(id: string): { readonly item: ItemRow; readonly album: AlbumRow } | null {
    const album = music.findAlbum(Number(id));
    const item = album === null ? null : library.findItemById(album.itemId);
    return album === null || item === null ? null : { item, album };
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

  function clientNames(itemId: number): Record<string, string> {
    const names: Record<string, string> = {};
    for (const download of downloads.listDownloads({ itemId })) {
      const client = downloads.findDownloadClient(download.downloadClientId);
      if (client !== null) {
        names[download.clientId] = client.name;
      }
    }
    return names;
  }

  function rankedResults(
    itemId: number,
    found: readonly Release[],
  ): LibraryManualSearchPageOptions["results"] {
    const rows = context.indexers.enabled();
    const indexers = new Map(rows.map((row) => [row.name, row.id]));
    return grabDecision.rank(itemId, found).map(({ release, parsed, ...verdict }) => ({
      title: release.title,
      resolution: parsed.resolution,
      source: parsed.source,
      codec: parsed.codec,
      hdr: parsed.hdr,
      language: parsed.language,
      releaseGroup: parsed.releaseGroup,
      accepted: verdict.accepted,
      reason: verdict.reason,
      customFormatScore: verdict.customFormatScore,
      matchedFormats: verdict.matchedFormats,
      seeders: release.seeders,
      peers: release.peers,
      size: release.size,
      publishDate: release.publishDate,
      indexer: release.indexer,
      indexerId: indexers.get(release.indexer) ?? null,
      link: release.link ?? null,
    }));
  }

  return new Elysia()
    .get("/music", ({ request }): Response => {
      const { searchParams } = new URL(request.url);
      const asked = searchParams.get("filter") ?? "all";
      const filter = Object.hasOwn(FILTERS, asked) ? asked : "all";
      const query = searchParams.get("query");
      const start = Math.trunc(Number(searchParams.get("offset") ?? "0"));
      const offset = Math.max(0, start || 0);
      const { items, total } = library.findItems({
        ...FILTERS[filter],
        module: "music",
        type: itemType,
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
        filter,
        query,
        items: items.map((item) => ({
          id: item.id,
          title: item.title,
          by: music.findAlbum(item.id)?.artistCredit ?? "Unknown artist",
          year: item.year,
          status: library.deriveItemStatus(item.id, "music", itemType),
          monitor: item.monitor,
          quality: item.quality,
          mediaFileId: item.mediaFileId,
        })),
        total,
        limit: PAGE_SIZE,
        offset,
        error: null,
      });
      return show(body, "Music");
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
        status: library.deriveItemStatus(item.id, "music", itemType),
        tracks: music.listTracks(item.id),
        files: mediaFiles.findMediaFilesByItem(item.id),
        history: downloads.listHistory({ itemId: item.id, limit: 50 }),
        clientNames: clientNames(item.id),
        profileName: releases.findItemQualityProfile(item.id)?.name ?? null,
        folder: folder?.path ?? null,
        query: grabDecision.queries(item)[0] ?? item.title,
        waiting: downloads.listDownloads({ itemId: item.id, status: "completed" }),
      });
      return show(body, item.title);
    })
    .get("/music/:id/cover", async ({ params, request, server }): Promise<Response> => {
      waitFor(server, request);
      const found = find(params.id);
      let file: string | null = null;
      if (found !== null && context.coverArt !== undefined) {
        try {
          file = await context.coverArt.coverFor({
            editionId: found.album.editionId,
            releaseGroupId: found.item.providerId,
          });
        } catch (error) {
          logger.error("cover not read", { itemId: found.item.id, error: messageOf(error) });
        }
      }
      return file === null
        ? new Response(NO_COVER, {
            headers: { "content-type": "image/svg+xml", "cache-control": "no-store" },
          })
        : new Response(Bun.file(file), {
            headers: { "cache-control": `private, max-age=${String(COVER_AGE_SECONDS)}` },
          });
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
    .post("/music/:id/monitor", async ({ request, params }): Promise<Response> => {
      const form = await request.formData();
      const monitor = form.get("monitor") === "true";
      const selected = form.getAll("ids").map(String);
      const previous = new Map<number, boolean>();
      for (const id of selected.length === 0 ? [params.id] : selected) {
        const item = find(id)?.item;
        if (item !== undefined) {
          previous.set(item.id, item.monitor);
          library.updateItemMonitor(item.id, monitor);
        }
      }
      const count = previous.size;
      const token = registerSnapshot({ kind: "monitor", module: "music", previous });
      return redirectWithFlash("/music", {
        type: "success",
        message: `Monitoring ${monitor ? "enabled" : "disabled"} for ${String(count)} ${count === 1 ? "album" : "albums"}.`,
        action: { href: `/undo/${token}`, label: "Undo", method: "post" },
      });
    })
    .get("/music/:id/edit", ({ params }): Response => {
      const found = find(params.id);
      if (found === null) {
        return notFound();
      }
      const body = albumEditPage({
        item: found.item,
        qualityProfileId: releases.findItemQualityProfile(found.item.id)?.id ?? null,
        choices: musicChoices(context),
      });
      return show(body, "Edit album");
    })
    .post("/music/:id/edit", async ({ request, params }): Promise<Response> => {
      const form = await request.formData();
      const found = find(params.id);
      if (found === null) {
        return notFound();
      }
      const { id, title } = found.item;
      const choices = musicChoices(context);
      library.updateItemMonitor(id, formValue(form, "monitor") === "true");
      library.updateItemRootFolder(id, chosenId(formValue(form, "rootFolderId"), choices.folders));
      releases.setItemQualityProfile(
        id,
        chosenId(formValue(form, "qualityProfileId"), choices.profiles),
      );
      return redirectWithFlash(`/music/${String(id)}`, {
        type: "success",
        message: `Updated "${title}".`,
      });
    })
    .get("/music/:id/delete", ({ params }): Response => {
      const found = find(params.id);
      return found === null ? notFound() : show(albumDeletePage(found.item), "Delete album");
    })
    .post("/music/:id/delete", async ({ request, params }): Promise<Response> => {
      const form = await request.formData();
      const found = find(params.id);
      if (found === null) {
        return notFound();
      }
      const { item, album } = found;
      const deleteFiles = form.get("deleteFiles") === "on";
      const snapshot = {
        kind: "item",
        module: "music",
        item,
        movie: null,
        series: null,
        seasons: [],
        album: {
          ...album,
          tracks: music.listTracks(item.id),
          qualityProfileId: releases.findItemQualityProfile(item.id)?.id ?? null,
        },
      } as const;
      await service.deleteAlbum(item.id, deleteFiles);
      return redirectWithFlash("/music", {
        type: "success",
        message: `Deleted "${item.title}".`,
        ...(deleteFiles
          ? {}
          : {
              action: {
                href: `/undo/${registerSnapshot(snapshot)}`,
                label: "Undo",
                method: "post" as const,
              },
            }),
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
        return show(editionsPage({ ...found, editions }), "Editions");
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
    .get("/music/:id/search", async ({ request, params }): Promise<Response> => {
      const found = find(params.id);
      if (found === null) {
        return notFound();
      }
      const { id, title } = found.item;
      const query = new URL(request.url).searchParams.get("query")?.trim() ?? "";
      let results: LibraryManualSearchPageOptions["results"] = [];
      let error: string | null = null;
      if (query !== "") {
        try {
          results = rankedResults(id, await context.indexers.search({ query, mediaType: "music" }));
        } catch (searchError) {
          logger.error("album manual search failed", { itemId: id, error: messageOf(searchError) });
          error = "Search failed. Check your indexers in Settings → Indexers, then try again.";
        }
      }
      const body = libraryManualSearchPage({
        module: "music",
        itemId: id,
        itemTitle: title,
        query: query === "" ? null : query,
        results,
        error,
        profile: releases.findItemQualityProfile(id),
      });
      return show(body, "Manual search");
    })
    .post("/music/:id/auto-search", async ({ params }): Promise<Response> => {
      const found = find(params.id);
      if (found === null) {
        return notFound();
      }
      const { grabbed, reason } = await service.searchAlbum(found.item.id);
      return redirectWithFlash(`/music/${String(found.item.id)}`, {
        type: grabbed === null ? "info" : "success",
        message: grabbed === null ? reason : `Grabbed ${grabbed}.`,
      });
    })
    .post("/music/grab", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const found = find(formValue(form, "itemId") ?? "");
      const releaseTitle = formValue(form, "title") ?? "";
      const link = formValue(form, "link") ?? "";
      if (found === null) {
        return notFound();
      }
      const back = `/music/${String(found.item.id)}`;
      if (releaseTitle === "" || link === "") {
        return redirectWithFlash(back, { type: "error", message: "That release has no link." });
      }
      const indexerId = Number(formValue(form, "indexerId") ?? "");
      try {
        await context.downloadsService.grab({
          itemId: found.item.id,
          releaseTitle,
          link,
          indexerId: indexerId > 0 ? indexerId : null,
        });
      } catch (error) {
        logger.error("album grab failed", { itemId: found.item.id, error: messageOf(error) });
        return error instanceof Error && error.message === "Release already grabbed."
          ? errorPage(
              { settings },
              "Release already grabbed",
              `"${releaseTitle}" is already in the queue. Nothing was sent twice.`,
              409,
              { href: "/queue", label: "Open queue" },
            )
          : errorPage(
              { settings },
              "Could not send to download client",
              `Cevarr could not hand "${releaseTitle}" to your download client. Check that the client is reachable in Settings → Download clients, then try the grab again.`,
              502,
              { href: `${back}/search`, label: "Back to manual search" },
            );
      }
      return redirectWithFlash(back, { type: "success", message: `Grabbed "${releaseTitle}".` });
    });
}
