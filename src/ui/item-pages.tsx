/* eslint-disable import/max-dependencies -- the item pages compose the core services and the shared views */
/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import { Elysia, type AnyElysia } from "elysia";
import { AlreadyGrabbedError } from "../core/downloads/already-grabbed-error";
import { createMediaFilesRepository } from "../core/import/repository";
import type { Release } from "../core/indexers/types";
import { libraryFor, type LibraryModule } from "../core/libraries";
import { removeItem } from "../core/library/removal";
import type { ItemRow } from "../core/library/repository";
import type { ModuleContext } from "../core/modules";
import { audioFilter } from "../core/releases/audio-filter";
import { releaseAudioLabel } from "../core/releases/release-audio";
import { handOverFailure, searchAndGrab, type SearchAndGrabDeps } from "../core/search-and-grab";
import { registerSnapshot } from "../core/undo";
import { redirectWithFlash, undoAction } from "./flash";
import { asString, escapeHtml, formatBytes } from "./html";
import { chosenId, libraryChoices, type Choice, type Choices } from "./library-choices";
import {
  libraryImportFormPage,
  libraryManualSearchPage,
  librarySectionHead,
  type LibraryManualSearchPageOptions,
  type SearchScope,
} from "./library-views";
import { errorPage, formValue, page } from "./routes/responses";
import { timezoneOf } from "./layout";

type ItemPagesDeps = Pick<
  ModuleContext,
  | "db"
  | "logger"
  | "settings"
  | "library"
  | "indexers"
  | "releases"
  | "downloads"
  | "downloadsService"
  | "grabDecision"
  | "publish"
>;

interface ChosenRelease {
  readonly itemId: number;
  readonly releaseTitle: string;
  readonly link: string;
  readonly indexerId: number | null;
}

/**
 * The part of an item named by the address or the grab form: undefined for the
 * whole item, null when what it names is not part of the item.
 */
export type SearchScopeResolver = (
  item: ItemRow,
  field: (name: string) => string | null,
) => SearchScope | null | undefined;

interface ItemPageOptions {
  readonly grab?: (release: ChosenRelease) => Promise<void>;
  readonly scope?: SearchScopeResolver;
}

/** What is lost besides the item itself, on the page that asks before deleting. */
const DELETE_NOTES: Readonly<Record<LibraryModule, string>> = {
  movies: "Deleting removes the database rows for this movie.",
  tv: "Deleting removes the database rows for this series, its seasons, and its episodes.",
  music: "The album leaves the library and stays in the catalogue of its artist.",
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function capitalized(word: string): string {
  return `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
}

function itemPath(module: LibraryModule, itemId: number): string {
  return `${libraryFor(module).basePath}/${String(itemId)}`;
}

export function itemNotFound(
  deps: Pick<ItemPagesDeps, "settings">,
  module: LibraryModule,
): Response {
  const { noun, longLabel, basePath } = libraryFor(module);
  return errorPage(
    deps,
    `${capitalized(noun)} not found`,
    `This ${noun} is not in the library.`,
    404,
    { href: basePath, label: `Back to ${longLabel}` },
    basePath,
  );
}

/** The names of the clients that hold downloads of an item, by torrent hash. */
export function downloadClientNames(
  downloads: ItemPagesDeps["downloads"],
  itemId: number,
): Record<string, string> {
  const names: Record<string, string> = {};
  for (const download of downloads.listDownloads({ itemId })) {
    const client = downloads.findDownloadClient(download.downloadClientId);
    if (client !== null) {
      names[download.clientId] = client.name;
    }
  }
  return names;
}

function choiceField(options: {
  readonly name: string;
  readonly label: string;
  readonly choices: readonly Choice[];
  readonly selected: number | null;
}): string {
  const { name, label, choices, selected } = options;
  return asString(
    <div class="form__field">
      <label class="form__label" for={name}>
        {label}
      </label>
      <select id={name} name={name} class="form__control">
        <option value="">None</option>
        {choices.map((choice) =>
          asString(
            <option value={String(choice.id)} selected={choice.id === selected ? true : undefined}>
              {escapeHtml(choice.name)}
            </option>,
          ),
        )}
      </select>
    </div>,
  );
}

function editPage(
  module: LibraryModule,
  item: ItemRow,
  options: { readonly choices: Choices; readonly profileId: number | null },
): string {
  const { choices, profileId } = options;
  const { longLabel } = libraryFor(module);
  const back = itemPath(module, item.id);
  return asString(
    <article class="card">
      {librarySectionHead(item.title, `Library / ${longLabel}`)}
      <form method="post" action={`${back}/edit`} class="form form--wide mt-4">
        <div class="form__field">
          <label class="form__label" for="monitor">
            Monitoring
          </label>
          <select id="monitor" name="monitor" class="form__control">
            <option value="true" selected={item.monitor ? true : undefined}>
              Monitor for downloads
            </option>
            <option value="false" selected={item.monitor ? undefined : true}>
              Do not monitor
            </option>
          </select>
        </div>
        {choiceField({
          name: "rootFolderId",
          label: "Root folder",
          choices: choices.folders,
          selected: item.rootFolderId,
        })}
        {choiceField({
          name: "qualityProfileId",
          label: "Quality profile",
          choices: choices.profiles,
          selected: profileId,
        })}
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Save changes
          </button>
          <a href={back} class="button button--ghost">
            Cancel
          </a>
        </div>
      </form>
    </article>,
  );
}

function deletePage(module: LibraryModule, item: ItemRow): string {
  const { noun, longLabel } = libraryFor(module);
  const back = itemPath(module, item.id);
  return asString(
    <article class="card">
      {librarySectionHead(item.title, `Library / ${longLabel}`)}
      <p class="text-muted">
        {DELETE_NOTES[module]} Files on disk are kept unless you tick the box below. Deleted files
        cannot be restored.
      </p>
      <form method="post" action={`${back}/delete`} class="form mt-4">
        <label class="checkbox">
          <input name="deleteFiles" type="checkbox" />
          <span>Delete files on disk</span>
        </label>
        <div class="form__actions">
          <button type="submit" class="button button--danger">
            Delete {noun}
          </button>
          <a href={back} class="button button--ghost">
            Cancel
          </a>
        </div>
      </form>
    </article>,
  );
}

function onDiskSentence(db: ItemPagesDeps["db"], { id, module }: ItemRow): string {
  const files = createMediaFilesRepository(db).findMediaFilesByItem(id);
  if (files.length === 0) {
    return "Nothing on disk yet.";
  }
  if (module === "tv") {
    return `${String(files.length)} episode ${files.length === 1 ? "file" : "files"} on disk.`;
  }
  if (module === "music") {
    let total = 0;
    for (const { size } of files) {
      total += size;
    }
    const qualities = [...new Set(files.map((entry) => entry.quality ?? "unknown quality"))];
    return `On disk: ${String(files.length)} ${files.length === 1 ? "file" : "files"}, ${qualities.join(" and ")}, ${formatBytes(total)}.`;
  }
  const described = files.map(
    (entry) => `${entry.quality ?? "unknown quality"}, ${formatBytes(entry.size)}`,
  );
  return `On disk: ${described.join("; ")}.`;
}

function rankedResults(
  { indexers, grabDecision, releases }: ItemPagesDeps,
  { id, module, originalLanguage }: ItemRow,
  found: readonly Release[],
): Pick<LibraryManualSearchPageOptions, "results" | "languages"> {
  const ids = new Map(indexers.enabled().map((row) => [row.name, row.id]));
  const ranked = grabDecision.rank(id, found);
  const filter = audioFilter(
    {
      languages: releases.findItemQualityProfile(id)?.languages ?? [],
      original: originalLanguage,
    },
    ranked.map(({ parsed }) => parsed.audio),
  );
  const results = ranked.map(({ release, parsed, ...verdict }, index) => ({
    title: release.title,
    resolution: parsed.resolution,
    source: parsed.source,
    codec: parsed.codec,
    hdr: parsed.hdr,
    language: releaseAudioLabel(parsed.audio) ?? parsed.language,
    languageKeys: filter.releases[index]?.keys ?? [],
    maybeLanguages: filter.releases[index]?.maybe ?? [],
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
    indexerId: ids.get(release.indexer) ?? null,
    link: release.link ?? null,
  }));
  // Nobody speaks on an album.
  return { results, languages: module === "music" ? [] : filter.groups };
}

function grabFailed(
  deps: ItemPagesDeps,
  {
    error,
    title,
    searchHref,
  }: { readonly error: unknown; readonly title: string; readonly searchHref: string },
): Response {
  if (error instanceof AlreadyGrabbedError) {
    return errorPage(
      deps,
      "Release already grabbed",
      `"${title}" is already in the queue. Nothing was sent twice.`,
      409,
      { href: "/queue", label: "Open queue" },
    );
  }
  if (!deps.downloads.listDownloadClients().some((client) => client.enabled)) {
    return errorPage(
      deps,
      "No download client ready",
      "Cevarr has no download client to send releases to. Add one in Settings → Download clients, then grab the release again.",
      400,
      { href: "/settings?section=download-clients", label: "Configure download clients" },
    );
  }
  return errorPage(deps, "Could not send to download client", handOverFailure(title), 502, {
    href: searchHref,
    label: "Back to manual search",
  });
}

function finder(
  { library }: Pick<ItemPagesDeps, "library">,
  module: LibraryModule,
): (id: string | null) => ItemRow | null {
  return (id) => {
    const item = library.findItemById(Number(id ?? ""));
    return item?.module === module ? item : null;
  };
}

/** Monitoring, editing, deleting, manual search and grabbing, the same for every library. */
export function itemPages(
  context: ItemPagesDeps,
  module: LibraryModule,
  { grab = context.downloadsService.grab, scope: scopeOf }: ItemPageOptions = {},
): AnyElysia {
  const { settings, logger, library, releases } = context;
  const { basePath, noun, pluralNoun, wantedAs } = libraryFor(module);
  const find = finder(context, module);
  const show = (body: string, title: string): Response => page({ settings }, body, title, basePath);
  const notFound = (): Response => itemNotFound(context, module);

  return new Elysia()
    .post(`${basePath}/:id/monitor`, async ({ request, params }): Promise<Response> => {
      const form = await request.formData();
      const monitor = form.get("monitor") === "true";
      const selected = form.getAll("ids").map(String);
      const previous = new Map<number, boolean>();
      for (const id of selected.length === 0 ? [params.id] : selected) {
        const item = find(id);
        if (item !== null) {
          previous.set(item.id, item.monitor);
          library.updateItemMonitor(item.id, monitor);
        }
      }
      const count = previous.size;
      const token = registerSnapshot({ kind: "monitor", module, previous });
      return redirectWithFlash(basePath, {
        type: "success",
        message: `Monitoring ${monitor ? "enabled" : "disabled"} for ${String(count)} ${count === 1 ? noun : pluralNoun}.`,
        ...undoAction(token),
      });
    })
    .get(`${basePath}/:id/edit`, ({ params }): Response => {
      const item = find(params.id);
      if (item === null) {
        return notFound();
      }
      const body = editPage(module, item, {
        choices: libraryChoices(context, module),
        profileId: releases.findItemQualityProfile(item.id)?.id ?? null,
      });
      return show(body, `Edit ${noun}`);
    })
    .post(`${basePath}/:id/edit`, async ({ request, params }): Promise<Response> => {
      const form = await request.formData();
      const item = find(params.id);
      if (item === null) {
        return notFound();
      }
      const { id, title } = item;
      const { folders, profiles } = libraryChoices(context, module);
      const monitor = formValue(form, "monitor") ?? String(item.monitor);
      library.updateItemMonitor(id, monitor === "true");
      library.updateItemRootFolder(id, chosenId(formValue(form, "rootFolderId"), folders));
      releases.setItemQualityProfile(id, chosenId(formValue(form, "qualityProfileId"), profiles));
      return redirectWithFlash(itemPath(module, id), {
        type: "success",
        message: `Updated "${title}".`,
      });
    })
    .get(`${basePath}/:id/delete`, ({ params }): Response => {
      const item = find(params.id);
      return item === null ? notFound() : show(deletePage(module, item), `Delete ${noun}`);
    })
    .post(`${basePath}/:id/delete`, async ({ request, params }): Promise<Response> => {
      const form = await request.formData();
      const removed = await removeItem(context, {
        module,
        itemId: Number(params.id),
        deleteFiles: form.get("deleteFiles") === "on",
      });
      return removed === null
        ? notFound()
        : redirectWithFlash(basePath, {
            type: "success",
            message: `Deleted "${removed.title}".`,
            ...undoAction(removed.undoToken),
          });
    })
    .get(`${basePath}/:id/search`, async ({ request, params }): Promise<Response> => {
      const item = find(params.id);
      if (item === null) {
        return notFound();
      }
      const { id, title } = item;
      const { searchParams } = new URL(request.url);
      const scope = scopeOf?.(item, (name) => searchParams.get(name));
      if (scope === null) {
        return notFound();
      }
      const query = searchParams.get("query")?.trim() ?? "";
      let ranked: ReturnType<typeof rankedResults> = { results: [], languages: [] };
      let error: string | null = null;
      if (query !== "") {
        try {
          const found = await context.indexers.search({ query, mediaType: module });
          ranked = rankedResults(context, item, found);
        } catch (searchError) {
          logger.error("manual search failed", {
            module,
            itemId: id,
            query,
            error: messageOf(searchError),
          });
          error = "Search failed. Check your indexers in Settings → Indexers, then try again.";
        }
      }
      const body = libraryManualSearchPage({
        module,
        itemId: id,
        itemTitle: title,
        query: query === "" ? null : query,
        // The words an automatic search starts with, so that one press is enough.
        suggestion:
          context.grabDecision.queries(
            item,
            scope?.about ?? (wantedAs === "item" ? undefined : ""),
          )[0] ?? title,
        ...ranked,
        error,
        onDisk: scope?.onDisk ?? onDiskSentence(context.db, item),
        scope,
        profile: releases.findItemQualityProfile(id),
        timezone: timezoneOf(context.settings),
      });
      return show(body, "Manual search");
    })
    .post(`${basePath}/grab`, async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const item = find(formValue(form, "itemId"));
      if (item === null) {
        return notFound();
      }
      const scope = scopeOf?.(item, (name) => formValue(form, name));
      if (scope === null) {
        return notFound();
      }
      const searchPath = `${itemPath(module, item.id)}/search`;
      const searchHref =
        scope === undefined ? searchPath : `${searchPath}?${scope.field}=${String(scope.id)}`;
      const title = formValue(form, "title") ?? "";
      const link = formValue(form, "link") ?? "";
      if (title === "" || link === "") {
        return redirectWithFlash(searchHref, {
          type: "error",
          message: "That release has no link.",
        });
      }
      const indexerId = Number(formValue(form, "indexerId") ?? "");
      try {
        await grab({
          itemId: item.id,
          releaseTitle: title,
          link,
          indexerId: indexerId > 0 ? indexerId : null,
        });
      } catch (error) {
        logger.error("grab failed", { module, itemId: item.id, title, error: messageOf(error) });
        return grabFailed(context, { error, title, searchHref });
      }
      return redirectWithFlash(searchHref, {
        type: "success",
        message: `Grabbed "${title}".`,
      });
    });
}

/** The series episodes a season or episode scope holds. */
function scopedEpisodes(
  { library }: Pick<ItemPagesDeps, "library">,
  itemId: number,
  { field, id }: SearchScope,
): ReadonlySet<number> {
  const episodes = library.findEpisodesBySeries(itemId);
  return new Set(
    episodes
      .filter((episode) => (field === "season" ? episode.seasonId : episode.id) === id)
      .map((episode) => episode.id),
  );
}

/** "Search and grab" for one item, or for the season or episode the form names. */
export function searchAndGrabPages(
  context: SearchAndGrabDeps & Pick<ItemPagesDeps, "settings">,
  module: LibraryModule,
  { scope: scopeOf }: Pick<ItemPageOptions, "scope"> = {},
): AnyElysia {
  const { basePath } = libraryFor(module);
  const find = finder(context, module);

  return new Elysia().post(
    `${basePath}/:id/auto-search`,
    async ({ request, params, server }): Promise<Response> => {
      // A press without a scope has no body.
      const form = request.headers.has("content-type") ? await request.formData() : new FormData();
      const item = find(params.id);
      const scope = item === null ? null : scopeOf?.(item, (name) => formValue(form, name));
      if (item === null || scope === null) {
        return itemNotFound(context, module);
      }
      // Several searches can take longer than the server keeps a silent request open.
      server?.timeout(request, 0);
      const { type, message, action, grabbed } = await searchAndGrab(context, {
        module,
        item,
        episodeIds: scope === undefined ? undefined : scopedEpisodes(context, item.id, scope),
      });
      if (!grabbed) {
        context.logger.info("search and grab grabbed nothing", {
          module,
          itemId: item.id,
          reason: message,
        });
      }
      return redirectWithFlash(scope?.backHref ?? itemPath(module, item.id), {
        type,
        message,
        action,
      });
    },
  );
}

/** Imports a finished download by hand, for libraries whose files are videos. */
export function importPages(context: ItemPagesDeps, module: LibraryModule): AnyElysia {
  const { settings, logger, downloads } = context;
  const { basePath } = libraryFor(module);
  const find = finder(context, module);

  function show(item: ItemRow, error: string | null, status = 200): Response {
    const body = libraryImportFormPage({
      itemId: item.id,
      itemTitle: item.title,
      module,
      downloads: downloads.listDownloads({ itemId: item.id, status: "completed" }),
      error,
    });
    return page({ settings }, body, "Import", basePath, status);
  }

  return new Elysia()
    .get(`${basePath}/:id/import`, ({ params }): Response => {
      const item = find(params.id);
      return item === null ? itemNotFound(context, module) : show(item, null);
    })
    .post(`${basePath}/:id/import`, async ({ request, params, server }): Promise<Response> => {
      const form = await request.formData();
      const item = find(params.id);
      if (item === null) {
        return itemNotFound(context, module);
      }
      const download = downloads.findDownload(Number(formValue(form, "downloadId") ?? ""));
      const sourcePath = formValue(form, "sourcePath")?.trim() ?? "";
      if (download === null || download.itemId !== item.id) {
        return show(item, "That download is no longer in the queue.", 404);
      }
      if (sourcePath === "") {
        return show(item, "Enter the path of the downloaded files.", 400);
      }
      try {
        // A copy can take longer than the server keeps a silent request open.
        server?.timeout(request, 0);
        await context.downloadsService.importDownload(download.id, { sourcePath });
      } catch (error) {
        logger.error("import failed", { module, itemId: item.id, error: messageOf(error) });
        return show(item, `Import failed: ${messageOf(error)}`);
      }
      return redirectWithFlash(itemPath(module, item.id), {
        type: "success",
        message: `Imported "${item.title}".`,
      });
    });
}
