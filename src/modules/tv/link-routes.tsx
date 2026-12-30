/* eslint-disable import/max-dependencies -- the route composes the core services */
import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import { createMediaFilesRepository } from "../../core/import/repository";
import type { TvDeps } from "../../core/modules";
import type { MediaFileRow } from "../../core/import/types";
import { itemPath, libraryFor } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import type { ItemRow } from "../../core/library/repository";
import { createVersionsRepository } from "../../core/library/versions";
import { createWanted, fileEpisodes, loadSeries } from "../../core/releases/wanted";
import { registerSnapshot } from "../../core/undo";
import { redirectWithFlash, undoAction } from "../../ui/flash";
import { episodeCode, episodeHref } from "../../ui/html";
import { itemCrumb, itemNotFound } from "../../ui/item-pages";
import { shellPage, timezoneOf } from "../../ui/layout";
import { suggestedEpisodes } from "./link-suggestion";
import { linkEpisodesPage } from "./link-views";
import type { LinkChoice } from "./link-views";

interface Params {
  readonly id: string;
  readonly fileId: string;
}

interface Found {
  readonly itemId: number;
  readonly title: string;
  readonly item: ItemRow;
  readonly file: MediaFileRow;
  /** The episodes the file is linked to. */
  readonly links: readonly number[];
  /** The episodes it holds now: as set by hand, or else by link or by name. */
  readonly current: readonly number[];
  /** Episodes that have another file in the same version. */
  readonly filled: ReadonlySet<number>;
}

function codesOf(all: readonly LinkChoice[], ids: readonly number[]): string {
  return all
    .filter((episode) => ids.includes(episode.id))
    .map((episode) => episodeCode(episode.seasonNumber, episode.episodeNumber))
    .join(", ");
}

/** Whether there is something to change rather than a first link to make. */
function hasChoice({ links, file }: Found): boolean {
  return links.length > 0 || file.episodesByHand;
}

/** How the history and the message name what the file held before; unset for nothing. */
function heldBefore(all: readonly LinkChoice[], { current, file }: Found): string | undefined {
  if (current.length > 0) {
    return codesOf(all, current);
  }
  return file.episodesByHand ? "no episode" : undefined;
}

/** The pages that set which episodes a file of a series holds. */
export function linkRoutes(context: TvDeps, module: LibraryModule): AnyElysia {
  const { basePath, longLabel } = libraryFor(module);
  const { db, library } = context;
  const mediaFiles = createMediaFilesRepository(db);
  const wanted = createWanted({ db, settings: context.settings });
  const versions = createVersionsRepository(db);

  /** The file of the series, or the answer to give instead. */
  function find(params: Params): Found | Response {
    const item = library.findItemById(Number(params.id));
    if (item?.module !== module || item.type !== "series") {
      return itemNotFound(context, module);
    }
    const files = mediaFiles.findMediaFilesByItem(item.id);
    const file = files.find((row) => row.id === Number(params.fileId));
    if (file === undefined) {
      return itemNotFound(context, module);
    }
    const series = loadSeries(library, item.id);
    const episodesOf = (row: (typeof files)[number]): readonly number[] =>
      fileEpisodes({ ...row, episodeIds: mediaFiles.findEpisodeIds(row.id) }, series);
    const links = mediaFiles.findEpisodeIds(file.id);
    const current = episodesOf(file);
    const unplaced = wanted.seriesFiles(item.id, file.versionId).unplaced.some(({ id }) => id === file.id);
    if (current.length === 0 && !unplaced && !file.episodesByHand) {
      return redirectWithFlash(itemPath(module, item.id), {
        type: "info",
        message: `${file.relativePath} does not need to be linked.`,
      });
    }
    const others = files.filter((row) => row.id !== file.id && row.versionId === file.versionId);
    const filled = new Set(others.flatMap((row) => episodesOf(row)));
    return { itemId: item.id, title: item.title, item, file, links, current, filled };
  }

  /** The episodes of the series with their season numbers, in season order, specials last. */
  function choices(found: Found, ticks?: ReadonlySet<number>): readonly LinkChoice[] {
    // A refused save shows the boxes as they were sent, not as they are stored.
    const ticked = ticks ?? new Set(found.current);
    const numbers = new Map(
      library.findSeasonsBySeries(found.itemId).map((season) => [season.id, season.seasonNumber]),
    );
    return library
      .findEpisodesBySeries(found.itemId)
      .map((episode) => ({
        id: episode.id,
        seasonNumber: numbers.get(episode.seasonId) ?? 0,
        episodeNumber: episode.episodeNumber,
        title: episode.title,
        airDate: episode.airDate,
        hasFile: found.filled.has(episode.id),
        checked: ticked.has(episode.id),
      }))
      .toSorted(
        (a, b) =>
          Number(a.seasonNumber === 0) - Number(b.seasonNumber === 0) ||
          a.seasonNumber - b.seasonNumber ||
          a.episodeNumber - b.episodeNumber,
      );
  }

  function page(found: Found, error: string | null, ticks?: ReadonlySet<number>): Response {
    const all = choices(found, ticks);
    const likely = new Set(
      suggestedEpisodes({
        relativePath: found.file.relativePath,
        seriesTitle: found.title,
        seasons: library.findSeasonsBySeries(found.itemId),
        episodes: library.findEpisodesBySeries(found.itemId),
      }),
    );
    const others = all.filter((episode) => !likely.has(episode.id));
    const seasons = [...new Set(others.map((episode) => episode.seasonNumber))].map((seasonNumber) => ({
      seasonNumber,
      episodes: others.filter((episode) => episode.seasonNumber === seasonNumber),
    }));
    const body = linkEpisodesPage({
      seriesHref: itemPath(module, found.itemId),
      file: found.file,
      version: found.file.versionId === null ? null : (versions.byId(found.file.versionId)?.name ?? null),
      suggested: all.filter((episode) => likely.has(episode.id)),
      seasons,
      linked: hasChoice(found),
      error,
      timezone: timezoneOf(context.settings),
    });
    return new Response(
      shellPage(body, {
        title: hasChoice(found) ? "Change episodes" : "Link to episodes",
        active: basePath,
        crumb: [{ href: basePath, label: longLabel }, itemCrumb(module, found.item)],
        settings: context.settings,
      }),
      {
        status: error === null ? 200 : 400,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          vary: "Cookie",
        },
      },
    );
  }

  /** Sets the file to hold exactly these episodes, which may be none. */
  function link(found: Found, ticked: ReadonlySet<number>): Response {
    const all = choices(found);
    const picked = all.filter((episode) => ticked.has(episode.id)).map((episode) => episode.id);
    const { itemId, file, links, current } = found;
    if (picked.length !== ticked.size) {
      return page(found, "Pick episodes of this series.");
    }
    const holds = (ids: readonly number[]): boolean =>
      ids.length === picked.length && ids.every((id) => ticked.has(id));
    if (holds(links) && holds(current) && (picked.length > 0 || file.episodesByHand)) {
      mediaFiles.setEpisodesByHand(file.id, true);
      return redirectWithFlash(itemPath(module, itemId), {
        type: "info",
        message: "Nothing changed.",
      });
    }
    const codes = codesOf(all, picked);
    const previous = heldBefore(all, found);
    const [first, ...rest] = picked;
    db.transaction(() => {
      for (const episodeId of links) {
        mediaFiles.unlinkEpisode({ mediaFileId: file.id, episodeId });
      }
      for (const episodeId of picked) {
        mediaFiles.linkEpisode({ mediaFileId: file.id, episodeId });
      }
      mediaFiles.setEpisodesByHand(file.id, true);
      context.downloads.createHistory({
        itemId,
        episodeId: rest.length === 0 ? (first ?? null) : null,
        eventType: picked.length === 0 && previous !== undefined ? "file_unlinked" : "file_linked",
        data: {
          fileName: file.relativePath,
          episodes: codes,
          ...(previous === undefined ? {} : { previous }),
        },
      });
    })();
    const token = registerSnapshot({
      kind: "fileLink",
      title: file.relativePath,
      itemId,
      mediaFileId: file.id,
      path: file.path,
      size: file.size,
      importedAt: file.importedAt,
      before: links,
      after: picked,
      beforeByHand: file.episodesByHand,
    });
    const seasonId = first === undefined ? null : library.findSeasonOfEpisode(itemId, first);
    const seriesHref = itemPath(module, itemId);
    const done = previous === undefined ? "Linked" : "Changed";
    return redirectWithFlash(
      first === undefined || seasonId === null ? seriesHref : episodeHref(seriesHref, seasonId, first),
      {
        type: "success",
        message:
          first === undefined ? `${file.relativePath} holds no episode.` : `${done} ${file.relativePath} to ${codes}.`,
        ...undoAction(token),
      },
    );
  }

  return new Elysia()
    .get(`${basePath}/:id/files/:fileId/episodes`, ({ params }): Response => {
      const found = find(params);
      return found instanceof Response ? found : page(found, null);
    })
    .post(`${basePath}/:id/files/:fileId/episodes`, async ({ request, params }): Promise<Response> => {
      // A form with nothing ticked and no token sends no content type.
      const form = request.headers.has("content-type") ? await request.formData() : new FormData();
      const found = find(params);
      if (found instanceof Response) {
        return found;
      }
      const ticked = new Set(form.getAll("episode").map(Number));
      if (form.has("none") && ticked.size > 0) {
        return page(found, "Untick every episode first, or save the ticked ones.", ticked);
      }
      return link(found, ticked);
    });
}
