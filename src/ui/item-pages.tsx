/* eslint-disable import/max-dependencies -- the item pages compose the core services and the shared views */
/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import { AlreadyGrabbedError } from "../core/downloads/already-grabbed-error";
import { isAlreadyGrabbed } from "../core/downloads/service";
import { findUnusedEntryForImport, verifyImportSubpath } from "../core/downloads/unused-actions";
import { ConfirmableImportError } from "../core/import/audio/confirmable-import-error";
import { createMediaFilesRepository } from "../core/import/repository";
import type { MediaFileRow } from "../core/import/types";
import { betterFileOnDisk, BetterFilesError, leftOutSentence } from "../core/import/worse-files";
import { indexerOf, releaseProtocol } from "../core/indexers/release-protocol";
import type { Release } from "../core/indexers/types";
import { holdsSeries, itemPath, LIBRARY_MODULES, libraryFor, owningModule } from "../core/libraries";
import type { LibraryModule } from "../core/libraries";
import { removeItem } from "../core/library/removal";
import type { ItemRow } from "../core/library/repository";
import type { ItemVersion } from "../core/library/versions";
import type { ModuleContext } from "../core/modules";
import { handOverProblem } from "../core/downloads/hand-over";
import { audioFilter } from "../core/releases/audio-filter";
import { releaseAudioLabel } from "../core/releases/release-audio";
import type { QualityProfile, RankedRelease } from "../core/releases/types";
import { CLIENT_SETTINGS, handOverFailure, searchAndGrab, searchSelected } from "../core/search-and-grab";
import type { SearchAndGrabDeps } from "../core/search-and-grab";
import { noClientReason } from "../core/downloads/types";
import { registerSnapshot } from "../core/undo";
import { confirmImportPage } from "./confirm-import";
import { putBackAction, redirectWithFlash, undoAction } from "./flash";
import { deletedFilesNote, notRecycled, waitingNote } from "./recycle-words";
import { asString, escapeHtml, formatBytes, STALE_SELECTION } from "./html";
import { bulkRoutes } from "./bulk-routes";
import { partRemovalRoutes } from "./part-removal-routes";
import { renameRoutes } from "./rename-routes";
import { chosenId, libraryChoices } from "./library-choices";
import type { Choice, Choices } from "./library-choices";
import { listHref, selectedItems } from "./library-selection";
import {
  libraryImportFormPage,
  libraryManualSearchPage,
  librarySectionHead,
  partFields,
  partLines,
  releaseFields,
  returnField,
} from "./library-views";
import type { LibraryManualSearchPageOptions, SearchScope } from "./library-views";
import { readReleaseFacts, releaseFactList } from "./release-facts";
import type { ReleaseFacts } from "./release-facts";
import { replaceBetterPage } from "./replace-better";
import { searchPart } from "./search-part";
import type { SearchPart, SearchScopeResolver } from "./search-part";
import { createSearchMemory } from "./search-memory";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { RememberedSearch, SearchMemory } from "./search-memory";
import { errorPage, formValue, page } from "./routes/responses";
import { hasModulePage, timezoneOf } from "./layout";
import type { Crumb } from "./layout";
import { wantedReturn } from "./wanted-return";

/** Most indexers answer within this; the page does not wait for the slow ones. */
const MANUAL_SEARCH_WAIT_MS = 3000;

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
  /** The reason the profile turned the release down, when it is grabbed anyway. */
  readonly against?: string;
  /** Confirmed although a file on disk may be better. */
  readonly replaceBetter?: boolean;
  /** The further version it is for; absent for the item's own. */
  readonly versionId?: number;
}

/** What only the search itself says about a release; a grab form is not believed on it. */
type ReleaseSize = Pick<Release, "size" | "category" | "categories" | "infohash">;

/**
 * The size and categories of the release the form names, from the remembered
 * search: the same words, title, link and indexer. Null when it is not there.
 */
function rememberedSize(
  search: RememberedSearch | null,
  { releaseTitle, link, indexerId }: ChosenRelease,
  indexers: ItemPagesDeps["indexers"],
): ReleaseSize | null {
  const rows = indexers.list();
  const known = search?.found.find(
    (release) =>
      release.title === releaseTitle && release.link === link && (indexerOf(rows, release)?.id ?? null) === indexerId,
  );
  if (known === undefined) {
    return null;
  }
  const { size, category, categories, infohash } = known;
  return { size, category, infohash, ...(categories === undefined ? {} : { categories }) };
}

interface ItemPageOptions {
  readonly grab?: (release: ChosenRelease) => Promise<void>;
  readonly scope?: SearchScopeResolver;
  /** Where a deletion leads, asked while the item is there; the library by default. */
  readonly deletedHref?: (itemId: number) => string;
  /** The pages above a page of an item, for an item that has a page elsewhere. */
  readonly trail?: (item: ItemRow) => Crumb[] | null;
}

const SERIES_DELETE_NOTE = "Removes this series from Cevarr, with its seasons and episodes.";

/** What is lost besides the item itself, on the page that asks before deleting. */
const DELETE_NOTES: Readonly<Record<LibraryModule, string>> = {
  movies: "Removes this movie from Cevarr.",
  tv: SERIES_DELETE_NOTE,
  anime: SERIES_DELETE_NOTE,
  music: "The album leaves the library and stays in the catalogue of its artist.",
  ebooks: "Removes this ebook from Cevarr. The audiobook of the same book is kept.",
  audiobooks: "Removes this audiobook from Cevarr. The ebook of the same book is kept.",
};

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function capitalized(word: string): string {
  return `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
}

/** An item as a breadcrumb names it: title and year. */
export function itemCrumb(module: LibraryModule, item: Pick<ItemRow, "id" | "title" | "year">): Crumb {
  const { id, title, year } = item;
  return {
    href: itemPath(module, id),
    label: year === null ? title : `${title} (${String(year)})`,
  };
}

/** The pages above a page of one item: the library, the item and, if asked for, its season. */
function itemTrail(module: LibraryModule, item: ItemRow, scope?: SearchScope): Crumb[] {
  const { basePath, longLabel } = libraryFor(module);
  const above = [{ href: basePath, label: longLabel }, itemCrumb(module, item)];
  return scope?.season === undefined ? above : [...above, scope.season];
}

export function itemNotFound(deps: Pick<ItemPagesDeps, "settings">, module: LibraryModule): Response {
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
export function downloadClientNames(downloads: ItemPagesDeps["downloads"], itemId: number): Record<string, string> {
  const names: Record<string, string> = {};
  for (const download of downloads.listDownloads({ itemId })) {
    const client = downloads.findDownloadClient(download.downloadClientId);
    if (client !== null) {
      names[download.clientId] = client.name;
    }
  }
  return names;
}

export function choiceField(options: {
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
  const back = itemPath(module, item.id);
  return asString(
    <article class="card">
      {librarySectionHead(item.title, undefined, { repeatsPageTitle: true })}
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

function deletePage(module: LibraryModule, item: ItemRow, filesNote: string): string {
  const { noun } = libraryFor(module);
  const back = itemPath(module, item.id);
  return asString(
    <article class="card">
      {librarySectionHead(item.title, undefined, { repeatsPageTitle: true })}
      <p class="text-muted">
        {DELETE_NOTES[module]} Files on disk are kept unless you tick the box below. {filesNote}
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

/** The files of one version of an item. */
function filesOf(db: ItemPagesDeps["db"], itemId: number, version: ItemVersion | null): readonly MediaFileRow[] {
  return createMediaFilesRepository(db)
    .findMediaFilesByItem(itemId)
    .filter(({ versionId }) => versionId === (version?.id ?? null));
}

function onDiskSentence(db: ItemPagesDeps["db"], { id, module }: ItemRow, version: ItemVersion | null): string {
  const files = filesOf(db, id, version);
  if (files.length === 0) {
    return "Nothing on disk yet.";
  }
  if (holdsSeries(module)) {
    return `${String(files.length)} episode ${files.length === 1 ? "file" : "files"} on disk.`;
  }
  if (module === "music" || module === "audiobooks") {
    let total = 0;
    for (const { size } of files) {
      total += size;
    }
    const qualities = [...new Set(files.map((entry) => entry.quality ?? "quality unknown"))];
    return `On disk: ${String(files.length)} ${files.length === 1 ? "file" : "files"}, ${qualities.join(" and ")}, ${formatBytes(total)}.`;
  }
  const described = files.map((entry) => `${entry.quality ?? "Quality unknown"}, ${formatBytes(entry.size)}`);
  return `On disk: ${described.join("; ")}.`;
}

/** The profile a version is judged by, or null when the library's default one is used. */
function profileOf(
  { releases }: Pick<ItemPagesDeps, "releases">,
  itemId: number,
  version: ItemVersion | null,
): QualityProfile | null {
  if (version === null) {
    return releases.findItemQualityProfile(itemId);
  }
  return version.qualityProfileId === null ? null : releases.findQualityProfile(version.qualityProfileId);
}

/** Whether the admin may grab a release all the same that was turned down for this. */
function canOverride(refusal: RankedRelease["refusal"] | undefined): boolean {
  return refusal === "profile" || refusal === "unsureTitle";
}

/** Whether a release is grabbed already or, turned down for this, can be grabbed anyway. */
function overrideOf(
  { downloads }: Pick<ItemPagesDeps, "downloads">,
  itemId: number,
  { release, accepted, refusal, worse }: RankedRelease & { readonly worse: boolean },
): "offer" | "queued" | null {
  const link = release.link ?? "";
  const confirmable = canOverride(refusal) || worse;
  if ((!accepted && !confirmable) || link === "") {
    return null;
  }
  if (isAlreadyGrabbed(downloads, { itemId, releaseTitle: release.title, link })) {
    return "queued";
  }
  return confirmable ? "offer" : null;
}

/** Why a release the profile accepts still has to be confirmed, or null. */
function worseThanOnDisk(
  deps: ItemPagesDeps,
  { item, version }: { readonly item: ItemRow; readonly version: ItemVersion | null },
  releaseTitle: string,
): string | null {
  const file = betterFileOnDisk(deps, item, { title: releaseTitle, versionId: version?.id ?? null });
  if (file === null) {
    return null;
  }
  const quality = file.quality === null ? "" : ` (${file.quality})`;
  return `Worse than the file on disk: ${file.relativePath}${quality}`;
}

function rankedResults(
  deps: ItemPagesDeps,
  item: ItemRow,
  { found, scope, version }: SearchPart & { readonly found: readonly Release[] },
): Pick<LibraryManualSearchPageOptions, "results" | "languages"> {
  const { id, module, originalLanguage } = item;
  const { indexers, grabDecision } = deps;
  // Disabled ones too: the results can be from before that.
  const rows = indexers.list();
  const ranked = grabDecision.rank(id, found, { part: scope, versionId: version?.id ?? null });
  const filter = audioFilter(
    {
      languages: profileOf(deps, id, version)?.languages ?? [],
      original: originalLanguage,
    },
    ranked.map(({ parsed }) => parsed.audio),
  );
  const results = ranked.map((entry, index) => {
    const { release, parsed } = entry;
    const worse = entry.accepted ? worseThanOnDisk(deps, { item, version }, release.title) : null;
    return {
      override: overrideOf(deps, id, { ...entry, worse: worse !== null }),
      title: release.title,
      resolution: parsed.resolution,
      source: parsed.source,
      codec: parsed.codec,
      hdr: parsed.hdr,
      language: releaseAudioLabel(parsed.audio) ?? parsed.language,
      languageKeys: filter.releases[index]?.keys ?? [],
      maybeLanguages: filter.releases[index]?.maybe ?? [],
      releaseGroup: parsed.releaseGroup,
      accepted: entry.accepted,
      reason: worse ?? entry.reason,
      customFormatScore: entry.customFormatScore,
      matchedFormats: entry.matchedFormats,
      seeders: release.seeders,
      peers: release.peers,
      size: release.size,
      publishDate: release.publishDate,
      indexer: release.indexer,
      indexerId: indexerOf(rows, release)?.id ?? null,
      protocol: releaseProtocol(release),
      link: release.link ?? null,
    };
  });
  // Nobody speaks on an album.
  return {
    results,
    languages: ["music", "ebooks", "audiobooks"].includes(module) ? [] : filter.groups,
  };
}

/**
 * The verdict on a posted release. It is worked out again here and nothing the
 * form says about it is used: it follows from the title and, where one is
 * remembered, the size and categories the indexer gave.
 */
function verdictOn(
  { grabDecision }: Pick<ItemPagesDeps, "grabDecision">,
  { release: { itemId, releaseTitle, link }, scope, version, known }: GrabForm,
): RankedRelease | undefined {
  const posted: Release = {
    title: releaseTitle,
    link,
    size: 0,
    seeders: 0,
    leechers: 0,
    peers: 0,
    infohash: null,
    guid: null,
    indexer: "",
    category: null,
    publishDate: null,
    ...known,
  };
  return grabDecision.rank(itemId, [posted], { part: scope, versionId: version?.id ?? null })[0];
}

const SERIES_REPLACE_NOTE =
  "Importing it replaces and deletes an episode file only when this release brings all of that file's episodes, even if the file on disk is better. Other files are kept.";

/**
 * What importing does to the files the item already has. A release grabbed after
 * this was shown may replace a better file.
 */
const REPLACE_NOTES: Readonly<Record<LibraryModule, string>> = {
  movies: "Importing it replaces the file on disk, even if that file is better. The old file is deleted.",
  tv: SERIES_REPLACE_NOTE,
  anime: SERIES_REPLACE_NOTE,
  music: "Importing it replaces the album's files on disk, even if they are better. The old files are deleted.",
  ebooks: "Importing it replaces the book's file on disk, even if that file is better. The old file is deleted.",
  audiobooks:
    "Importing it replaces the audiobook's files on disk, even if they are better. The old files are deleted.",
};

interface Confirmation extends SearchPart {
  readonly module: LibraryModule;
  readonly item: ItemRow;
  readonly release: ChosenRelease;
  readonly reason: string;
  /** Whether the profile turns it down; otherwise it is only worse than the file on disk. */
  readonly rejected: boolean;
  readonly backHref: string;
  readonly query: string;
  readonly replaces: boolean;
  /** The list of what is known about the release. */
  readonly facts: string;
  /** The wanted list the search was opened from. */
  readonly wantedBack: string | null;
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

/** Whether this version of the item, or of the season or episode of the scope, has a file on disk. */
function hasFile(
  { db, library }: Pick<ItemPagesDeps, "db" | "library">,
  itemId: number,
  { scope, version }: SearchPart,
): boolean {
  const mediaFiles = createMediaFilesRepository(db);
  const files = filesOf(db, itemId, version);
  if (scope === undefined) {
    return files.length > 0;
  }
  const episodes = scopedEpisodes({ library }, itemId, scope);
  return files.some((file) => mediaFiles.findEpisodeIds(file.id).some((id) => episodes.has(id)));
}

/** Asks before grabbing a release the profile turns down. */
function grabAnywayPage(confirmation: Confirmation): string {
  const { module, item, release, scope, version, reason, backHref, query } = confirmation;
  return asString(
    <article class="card">
      {librarySectionHead(item.title, undefined, { repeatsPageTitle: true })}
      {partLines(confirmation)}
      <p class="release-name mt-4">{escapeHtml(release.releaseTitle)}</p>
      <p class="confirm__text mt-4">
        {confirmation.rejected ? "Rejected: " : ""}
        {escapeHtml(reason)}
        {confirmation.rejected ? "" : "."}
      </p>
      {confirmation.facts}
      {confirmation.replaces ? <p class="mt-4">{escapeHtml(REPLACE_NOTES[module])}</p> : undefined}
      <form method="post" action={`${libraryFor(module).basePath}/grab`} class="form mt-4">
        {releaseFields({
          itemId: item.id,
          title: release.releaseTitle,
          link: release.link,
          indexerId: release.indexerId,
          scope,
          version,
        })}
        <input name="query" value={escapeHtml(query)} type="hidden" />
        <input name="override" value="1" type="hidden" />
        {returnField(confirmation.wantedBack)}
        <div class="form__actions">
          <a href={escapeHtml(backHref)} class="button button--ghost">
            Back to results
          </a>
          <button type="submit" class="button button--primary">
            Grab anyway
          </button>
        </div>
      </form>
    </article>,
  );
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

interface GrabForm extends SearchPart {
  readonly item: ItemRow;
  readonly release: ChosenRelease;
  readonly query: string;
  readonly override: boolean;
  readonly facts: ReleaseFacts;
  /** Size and categories of the release, when its search is still remembered. */
  readonly known: ReleaseSize | null;
  /** The wanted list the search was opened from. */
  readonly wantedBack: string | null;
  /** The search page of the item or its part, searching for the words again. */
  readonly resultsHref: string;
  /** The search page with the words filled in and nothing searched. */
  readonly wordsHref: string;
  /** Where a link back leads: the results again, searching if no words were sent. */
  readonly backHref: string;
  /**
   * The search page showing the remembered results, noting how the grab of this
   * release went; null when they are no longer remembered.
   */
  readonly remembered: (outcome?: "failed" | "grabbed") => string | null;
}

const OPEN_QUEUE = { href: "/queue", label: "Open queue" };

function memoryKey(itemId: number, part: SearchPart, query: string): string {
  return JSON.stringify([itemId, partFields(part), query]);
}

/** The words an automatic search starts with. */
function suggestedQuery(
  { grabDecision }: Pick<ItemPagesDeps, "grabDecision">,
  item: ItemRow,
  { module, scope }: { readonly module: LibraryModule; readonly scope: SearchScope | undefined },
): string {
  const { wantedAs } = libraryFor(module);
  const about = scope?.about ?? (wantedAs === "item" ? undefined : "");
  return grabDecision.queries(item, about)[0] ?? item.title;
}

/** Leads back to the remembered results of a search, noting how the grab of one release went. */
function rememberedResults(
  findSearch: () => ReturnType<SearchMemory["get"]>,
  { title, link }: { readonly title: string; readonly link: string },
  resultsHref: string,
): GrabForm["remembered"] {
  return (outcome) => {
    const search = findSearch();
    if (search === null) {
      return null;
    }
    const failed = search.failed?.title === title && search.failed.link === link;
    if (outcome === "failed") {
      search.failed = { title, link };
    } else if (outcome === "grabbed" && failed) {
      search.failed = null;
    }
    return outcome === "failed" ? `${resultsHref}#failed-release` : resultsHref;
  };
}

/** Reads a grab form; a response when it names no release of an item of this library. */
async function readGrabForm(
  request: Request,
  {
    deps,
    module,
    scopeOf,
    memory,
  }: {
    readonly deps: ItemPagesDeps;
    readonly module: LibraryModule;
    readonly scopeOf: SearchScopeResolver | undefined;
    readonly memory: SearchMemory;
  },
): Promise<GrabForm | Response> {
  const form = await request.formData();
  const item = finder(deps, module)(formValue(form, "itemId"));
  if (item === null) {
    return itemNotFound(deps, module);
  }
  const chosen = searchPart({ db: deps.db, scopeOf }, item, (name) => formValue(form, name));
  if (chosen === null) {
    return itemNotFound(deps, module);
  }
  const { scope, version } = chosen;
  const searchPath = `${itemPath(module, item.id)}/search`;
  const wantedBack = wantedReturn(formValue(form, "return"));
  // Every way back to the search page keeps the part and the list it came from.
  const part = partFields(chosen);
  if (wantedBack !== null) {
    part.push(["return", wantedBack]);
  }
  const query = formValue(form, "query") ?? "";
  const hrefWith = (params: [string, string][]): string =>
    params.length === 0 ? searchPath : `${searchPath}?${new URLSearchParams(params).toString()}`;
  const searchHref = hrefWith(part);
  const releaseTitle = formValue(form, "title") ?? "";
  const link = formValue(form, "link") ?? "";
  const remembered = rememberedResults(
    () => memory.get(memoryKey(item.id, chosen, query)),
    { title: releaseTitle, link },
    hrefWith([...part, ["results", query]]),
  );
  if (releaseTitle === "" || link === "") {
    return redirectWithFlash(remembered("failed") ?? searchHref, {
      type: "error",
      message: "That release has no link.",
    });
  }
  const indexerId = Number(formValue(form, "indexerId") ?? "");
  const release: ChosenRelease = {
    itemId: item.id,
    releaseTitle,
    link,
    indexerId: indexerId > 0 ? indexerId : null,
    ...(version === null ? {} : { versionId: version.id }),
  };
  return {
    item,
    scope,
    version,
    release,
    known: rememberedSize(memory.get(memoryKey(item.id, chosen, query)), release, deps.indexers),
    query,
    override: formValue(form, "override") === "1",
    facts: readReleaseFacts(form),
    wantedBack,
    remembered,
    resultsHref: hrefWith(query === "" ? part : [...part, ["query", query]]),
    wordsHref: hrefWith(query === "" ? part : [...part, ["words", query]]),
    backHref: hrefWith([...part, ["query", query || suggestedQuery(deps, item, { module, scope })]]),
  };
}

/** A rejected release is not grabbed: something else than the profile refuses it, or no override. */
function notGrabbed(
  deps: ItemPagesDeps,
  { title, reason, backHref }: { title: string; reason: string | null; backHref: string },
): Response {
  return errorPage(
    deps,
    "Release not grabbed",
    `"${title}" was rejected: ${reason ?? "it is not for this item"}.`,
    409,
    { href: backHref, label: "Back to manual search" },
  );
}

/**
 * Back to the remembered results. Without them, back to the search page with the
 * words filled in: searching again would ask every indexer, which is left to the reader.
 */
function grabFailed(
  { downloads }: Pick<ItemPagesDeps, "downloads">,
  {
    error,
    title,
    searchHref,
    remembered,
  }: {
    readonly error: unknown;
    readonly title: string;
    readonly searchHref: string;
    readonly remembered: string | null;
  },
): Response {
  const clientSettings = { ...CLIENT_SETTINGS, label: "Open download clients" };
  const queued = error instanceof AlreadyGrabbedError;
  const noClient = queued ? null : noClientReason(downloads.listDownloadClients());
  let message: string;
  let action: { href: string; label: string } | undefined;
  if (queued) {
    message = `"${title}" is already in the queue. Nothing was sent twice.`;
    action = OPEN_QUEUE;
  } else if (noClient === null) {
    message = handOverFailure(title, error);
    action = handOverProblem(error, title).kind === "noLink" ? undefined : clientSettings;
  } else {
    message = `"${title}" was not grabbed. ${noClient}`;
    action = clientSettings;
  }
  return redirectWithFlash(remembered ?? searchHref, {
    type: "error",
    message: remembered === null ? `${message} Press Search indexers to see the results again.` : message,
    action,
  });
}

/** Monitoring, editing, deleting, manual search and grabbing, the same for every library. */
export function itemPages(
  context: ItemPagesDeps,
  module: LibraryModule,
  { grab = context.downloadsService.grab, scope: scopeOf, deletedHref, trail }: ItemPageOptions = {},
): AnyElysia {
  const { settings, logger, library, releases } = context;
  const { basePath, noun, pluralNoun } = libraryFor(module);
  const find = finder(context, module);
  const memory = createSearchMemory();
  const show = (body: string, title: string, crumb: Crumb[]): Response =>
    page({ settings }, body, title, basePath, 200, undefined, crumb);
  const notFound = (): Response => itemNotFound(context, module);
  const trailOf = (item: ItemRow, scope?: SearchScope): Crumb[] => trail?.(item) ?? itemTrail(module, item, scope);
  const askBeforeGrab = (form: GrabForm, { reason, rejected }: Pick<Confirmation, "reason" | "rejected">): Response => {
    const { item, scope, version, release, query, resultsHref, facts, wantedBack } = form;
    const backHref = form.remembered() ?? resultsHref;
    const body = grabAnywayPage({
      module,
      item,
      release,
      scope,
      version,
      reason,
      rejected,
      backHref,
      query,
      wantedBack,
      replaces: hasFile(context, item.id, form),
      facts: releaseFactList({
        facts,
        parsed: verdictOn(context, form)?.parsed,
        profile: profileOf(context, item.id, version),
        timezone: timezoneOf(settings),
        module,
        onDisk: scope?.onDisk ?? onDiskSentence(context.db, item, version),
      }),
    });
    return show(body, "Grab anyway", [...trailOf(item, scope), { href: backHref, label: "Manual search" }]);
  };

  return new Elysia()
    .post(`${basePath}/:id/monitor`, async ({ request, params }): Promise<Response> => {
      const form = await request.formData();
      const monitor = form.get("monitor") === "true";
      const named = form.get("match") !== "all" && !form.has("ids");
      const targets = named ? [params.id].flatMap((id) => find(id) ?? []) : selectedItems(context, module, form);
      if (targets === null) {
        return redirectWithFlash(basePath, { type: "error", message: STALE_SELECTION });
      }
      if (targets.length === 0) {
        return redirectWithFlash(listHref(module, form), { type: "info", message: "Nothing was selected." });
      }
      const previous = new Map<number, boolean>();
      context.db.transaction(() => {
        for (const item of targets) {
          previous.set(item.id, item.monitor);
          library.updateItemMonitor(item.id, monitor);
        }
      })();
      const count = previous.size;
      const token = registerSnapshot({ kind: "monitor", module, previous });
      return redirectWithFlash(listHref(module, form), {
        type: "success",
        message: `Monitoring ${monitor ? "enabled" : "disabled"} for ${String(count)} ${count === 1 ? noun : pluralNoun}.`,
        ...undoAction(token),
      });
    })
    .post(`${basePath}/search-selected`, async ({ request, server }): Promise<Response> => {
      // The searches and grabs can outlast the server's idle timeout.
      server?.timeout(request, 0);
      const form = await request.formData();
      const all = form.get("match") === "all";
      const items = selectedItems(context, module, form);
      if (items === null) {
        return redirectWithFlash(basePath, { type: "error", message: STALE_SELECTION });
      }
      if (items.length === 0) {
        return redirectWithFlash(listHref(module, form), { type: "info", message: "Nothing was selected." });
      }
      const { type, message, action, unreached } = await searchSelected(
        context,
        items.map((item) => ({ module, item })),
        { keptSelected: !all },
      );
      logger.info("library items searched", { selected: items.length, message });
      // Rows nobody ticked are not handed back ticked.
      const ticked = all ? [] : unreached.map(({ item }) => item.id);
      return redirectWithFlash(listHref(module, form, ticked), { type, message, action });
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
      return show(body, `Edit ${noun}`, trailOf(item));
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
      return item === null
        ? notFound()
        : show(deletePage(module, item, deletedFilesNote(context.settings)), `Delete ${noun}`, trailOf(item));
    })
    .post(`${basePath}/:id/delete`, async ({ request, params }): Promise<Response> => {
      const form = await request.formData();
      // Asked before the item is gone.
      const after = deletedHref?.(Number(params.id)) ?? basePath;
      try {
        const removed = await removeItem(context, {
          module,
          itemId: Number(params.id),
          deleteFiles: form.get("deleteFiles") === "on",
        });
        return removed === null
          ? notFound()
          : redirectWithFlash(after, {
              type: "success",
              message: `Deleted "${removed.title}".${waitingNote(context.settings, removed.recycledId)}`,
              ...undoAction(removed.undoToken),
              ...putBackAction(removed.recycledId),
            });
      } catch (error) {
        return notRecycled(error, `${itemPath(module, Number(params.id))}/delete`);
      }
    })
    .get(`${basePath}/:id/search`, async ({ request, params }): Promise<Response> => {
      const item = find(params.id);
      if (item === null) {
        return notFound();
      }
      const { id, title } = item;
      const { searchParams } = new URL(request.url);
      const part = searchPart({ db: context.db, scopeOf }, item, (name) => searchParams.get(name));
      if (part === null) {
        return notFound();
      }
      const { scope, version } = part;
      const asked = searchParams.get("query")?.trim() ?? "";
      // `results` names a search to show again; unlike `query` it never asks the indexers.
      const shown = asked === "" ? (searchParams.get("results") ?? "") : "";
      const kept = shown === "" ? null : memory.get(memoryKey(id, part, shown));
      const query = kept === null ? asked : shown;
      let ranked: ReturnType<typeof rankedResults> = { results: [], languages: [] };
      let error: string | null = null;
      const failedIndexers: string[] = [...(kept?.failedIndexers ?? [])];
      const pendingIndexers: string[] = [...(kept?.pendingIndexers ?? [])];
      if (kept !== null) {
        ranked = rankedResults(context, item, { ...part, found: kept.found });
      } else if (query !== "") {
        try {
          const found = await context.indexers.search({
            query,
            mediaType: module,
            onFailure: ({ name }) => {
              failedIndexers.push(name);
            },
            answerWithinMs: MANUAL_SEARCH_WAIT_MS,
            onPending: ({ name }) => {
              pendingIndexers.push(name);
            },
          });
          ranked = rankedResults(context, item, { ...part, found });
          memory.keep(memoryKey(id, part, query), { found, failedIndexers, pendingIndexers });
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
        // Filled in so that one press is enough.
        suggestion: searchParams.get("words") ?? (shown || suggestedQuery(context, item, { module, scope })),
        ...ranked,
        searchedAt: kept?.searchedAt,
        failed: kept?.failed ?? null,
        error,
        failedIndexers,
        pendingIndexers,
        // A search that threw got no answer from any of them.
        unanswered:
          error !== null ||
          (failedIndexers.length > 0 && failedIndexers.length >= context.indexers.select(module).length),
        onDisk: scope?.onDisk ?? onDiskSentence(context.db, item, version),
        scope,
        version,
        profile: profileOf(context, id, version),
        clients: context.downloads.listDownloadClients(),
        timezone: timezoneOf(context.settings),
        wantedBack: wantedReturn(searchParams.get("return")),
      });
      return show(body, "Manual search", trailOf(item, scope));
    })
    .post(`${basePath}/grab/anyway`, async ({ request }): Promise<Response> => {
      const form = await readGrabForm(request, { deps: context, module, scopeOf, memory });
      if (form instanceof Response) {
        return form;
      }
      const { release, resultsHref, wordsHref } = form;
      const { releaseTitle: title } = release;
      const verdict = verdictOn(context, form);
      const accepted = verdict?.accepted === true;
      const worse = accepted ? worseThanOnDisk(context, form, title) : null;
      if (accepted && worse === null) {
        return redirectWithFlash(form.remembered() ?? wordsHref, {
          type: "success",
          message: `"${title}" is accepted now. Grab it from the results.`,
        });
      }
      const reason = worse ?? (canOverride(verdict?.refusal) ? (verdict?.reason ?? null) : null);
      if (reason === null) {
        return notGrabbed(context, {
          title,
          reason: verdict?.reason ?? null,
          backHref: form.remembered("failed") ?? resultsHref,
        });
      }
      if (isAlreadyGrabbed(context.downloads, release)) {
        return grabFailed(context, {
          error: new AlreadyGrabbedError(),
          title,
          searchHref: wordsHref,
          remembered: form.remembered("failed"),
        });
      }
      return askBeforeGrab(form, { reason, rejected: !accepted });
    })
    .post(`${basePath}/grab`, async ({ request }): Promise<Response> => {
      const form = await readGrabForm(request, { deps: context, module, scopeOf, memory });
      if (form instanceof Response) {
        return form;
      }
      const { item, release, override, backHref, wordsHref } = form;
      const { releaseTitle: title } = release;
      const verdict = verdictOn(context, form);
      const rejected = verdict?.accepted !== true;
      if (rejected && !(override && canOverride(verdict?.refusal))) {
        return notGrabbed(context, {
          title,
          reason: verdict?.reason ?? null,
          backHref: form.remembered("failed") ?? backHref,
        });
      }
      // The import would refuse a worse file, so the choice is made before the download.
      const worse = rejected || override ? null : worseThanOnDisk(context, form, title);
      if (worse !== null) {
        return askBeforeGrab(form, { reason: worse, rejected: false });
      }
      try {
        await grab({
          ...release,
          ...(rejected && typeof verdict?.reason === "string" ? { against: verdict.reason } : {}),
          ...(override && hasFile(context, item.id, form) ? { replaceBetter: true } : {}),
        });
      } catch (error) {
        logger.error("grab failed", { module, itemId: item.id, title, error: messageOf(error) });
        const remembered = form.remembered("failed");
        return grabFailed(context, { error, title, searchHref: wordsHref, remembered });
      }
      // Back among the results, shown again without a new search.
      return redirectWithFlash(form.remembered("grabbed") ?? wordsHref, {
        type: "success",
        message: `Grabbed "${title}".`,
        action: OPEN_QUEUE,
      });
    })
    .use(bulkRoutes(context, module))
    .use(partRemovalRoutes(context, module, { trail }))
    .use(renameRoutes(context, module));
}

/** "Search and grab" for one item, or for the season, episode or version the form names. */
export function searchAndGrabPages(
  context: SearchAndGrabDeps & Pick<ItemPagesDeps, "settings">,
  module: LibraryModule,
  { scope: scopeOf }: Pick<ItemPageOptions, "scope"> = {},
): AnyElysia {
  const { basePath } = libraryFor(module);
  const find = finder(context, module);

  return new Elysia().post(`${basePath}/:id/auto-search`, async ({ request, params, server }): Promise<Response> => {
    // A press without a scope has no body.
    const form = request.headers.has("content-type") ? await request.formData() : new FormData();
    const item = find(params.id);
    const field = (name: string): string | null => formValue(form, name);
    const part = item === null ? null : searchPart({ db: context.db, scopeOf }, item, field);
    if (item === null || part === null) {
      return itemNotFound(context, module);
    }
    const { scope, version } = part;
    // Several searches can take longer than the server keeps a silent request open.
    server?.timeout(request, 0);
    const { type, message, action, grabbed } = await searchAndGrab(context, {
      module,
      item,
      episodeIds: scope === undefined ? undefined : scopedEpisodes(context, item.id, scope),
      versionIds: field("version") === null ? undefined : new Set([version?.id ?? null]),
    });
    if (!grabbed) {
      context.logger.info("search and grab grabbed nothing", {
        module,
        itemId: item.id,
        reason: message,
      });
    }
    const back = wantedReturn(formValue(form, "return"));
    return redirectWithFlash(back ?? scope?.backHref ?? itemPath(module, item.id), {
      type,
      message,
      action,
    });
  });
}

interface ImportAnswers {
  readonly replaceBetter: boolean;
  /** The question about better files was answered. */
  readonly asked: boolean;
  readonly confirmed: boolean;
}

/** The page that asks about a refused import; null when no answer could change it. */
function importQuestion(
  error: unknown,
  { replaceBetter, asked, confirmed }: ImportAnswers,
  question: Omit<Parameters<typeof confirmImportPage>[0], "reason">,
): string | null {
  const { fields } = question;
  if (error instanceof ConfirmableImportError && !confirmed) {
    const kept: typeof fields = replaceBetter ? [["replaceBetter", "on"]] : [];
    return confirmImportPage({
      ...question,
      reason: error.message,
      fields: [...fields, ...kept],
    });
  }
  if (error instanceof BetterFilesError && !asked) {
    const kept: typeof fields = confirmed ? [["confirmed", "on"]] : [];
    return replaceBetterPage({
      ...question,
      reason: error.message,
      fields: [...fields, ...kept],
      required: error.leftOut === error.total,
    });
  }
  return null;
}

interface ImportPageContext {
  readonly context: ItemPagesDeps;
  readonly module: LibraryModule;
  readonly basePath: string;
  readonly trailOf: (item: ItemRow) => Crumb[];
}

function activeModulesFor(settings: ItemPagesDeps["settings"], module: LibraryModule): readonly LibraryModule[] {
  return LIBRARY_MODULES.filter((entry) => entry === module || hasModulePage(settings, `/${owningModule(entry)}`));
}

function renderImportFormPage(
  cfg: ImportPageContext,
  item: ItemRow,
  options: {
    readonly error: string | null;
    readonly status?: number;
    readonly unusedEntry?: { readonly key: string; readonly name: string; readonly path: string } | null;
  },
): Response {
  const body = libraryImportFormPage({
    itemId: item.id,
    itemTitle: item.title,
    module: cfg.module,
    downloads: cfg.context.downloads.listDownloads({ itemId: item.id, status: "completed" }),
    unusedEntry: options.unusedEntry ?? null,
    error: options.error,
  });
  return page(
    { settings: cfg.context.settings },
    body,
    "Import",
    cfg.basePath,
    options.status ?? 200,
    undefined,
    cfg.trailOf(item),
  );
}

async function runManualImport(
  cfg: ImportPageContext,
  item: ItemRow,
  input: {
    readonly releaseTitle: string;
    readonly sourcePath: string;
    readonly fields: readonly (readonly [string, string])[];
    readonly answers: ImportAnswers;
    readonly unusedEntry?: { readonly key: string; readonly name: string; readonly path: string } | null;
    readonly execute: () => Promise<{ readonly leftOut: number }>;
  },
): Promise<Response> {
  const { context, module, basePath, trailOf } = cfg;
  try {
    const { leftOut } = await input.execute();
    return redirectWithFlash(itemPath(module, item.id), {
      type: "success",
      message: `Imported "${item.title}".${leftOutSentence(leftOut, input.sourcePath)}`,
    });
  } catch (error) {
    const base = itemPath(module, item.id);
    const question = importQuestion(error, input.answers, {
      heading: `Manual import — ${item.title}`,
      releaseTitle: input.releaseTitle,
      action: `${base}/import`,
      fields: input.fields,
      backHref: base,
      backLabel: `Back to ${libraryFor(module).noun}`,
    });
    if (question !== null) {
      return page({ settings: context.settings }, question, "Import", basePath, 200, undefined, trailOf(item));
    }
    context.logger.error("import failed", { module, itemId: item.id, error: messageOf(error) });
    return renderImportFormPage(cfg, item, {
      error: `Import failed: ${messageOf(error)}`,
      unusedEntry: input.unusedEntry ?? null,
    });
  }
}

async function handleUnusedImportPost(
  cfg: ImportPageContext,
  item: ItemRow,
  input: {
    readonly unusedKey: string;
    readonly sourcePath: string;
    readonly answers: ImportAnswers;
    readonly request: Request;
    readonly server?: { readonly timeout: (request: Request, seconds: number) => void } | null;
  },
): Promise<Response> {
  const { context, module } = cfg;
  const { entry } = await findUnusedEntryForImport(
    {
      db: context.db,
      library: context.library,
      downloads: context.downloads,
      activeModules: activeModulesFor(context.settings, module),
    },
    input.unusedKey,
  );
  if (entry === null) {
    return renderImportFormPage(cfg, item, {
      error: "That unused download is no longer available to import.",
      status: 404,
    });
  }
  const verifiedPath = await verifyImportSubpath(entry, input.sourcePath);
  if (verifiedPath === null) {
    return renderImportFormPage(cfg, item, {
      error: "The import path must stay inside the download folder without symbolic links.",
      status: 400,
      unusedEntry: { key: entry.key, name: entry.name, path: entry.path },
    });
  }
  input.server?.timeout(input.request, 0);
  return runManualImport(cfg, item, {
    releaseTitle: entry.name,
    sourcePath: verifiedPath,
    fields: [
      ["unusedKey", entry.key],
      ["sourcePath", verifiedPath],
    ],
    answers: input.answers,
    unusedEntry: { key: entry.key, name: entry.name, path: verifiedPath },
    execute: async () => {
      const result = await context.downloadsService.importPath({
        itemId: item.id,
        sourcePath: verifiedPath,
        releaseTitle: entry.name,
        replaceBetter: input.answers.replaceBetter,
        askFirst: !input.answers.asked,
        confirmed: input.answers.confirmed,
      });
      return result;
    },
  });
}

async function handleImportPost(
  cfg: ImportPageContext,
  item: ItemRow,
  req: {
    readonly request: Request;
    readonly server?: { readonly timeout: (request: Request, seconds: number) => void } | null;
  },
): Promise<Response> {
  const { context } = cfg;
  const form = await req.request.formData();
  const answers: ImportAnswers = {
    asked: formValue(form, "asked") === "1",
    replaceBetter: formValue(form, "replaceBetter") === "on",
    confirmed: formValue(form, "confirmed") === "on",
  };
  const sourcePath = formValue(form, "sourcePath")?.trim() ?? "";
  const unusedKey = formValue(form, "unusedKey")?.trim() ?? "";
  if (unusedKey !== "") {
    return handleUnusedImportPost(cfg, item, { unusedKey, sourcePath, answers, ...req });
  }
  const download = context.downloads.findDownload(Number(formValue(form, "downloadId") ?? ""));
  if (download === null || download.itemId !== item.id) {
    return renderImportFormPage(cfg, item, { error: "That download is no longer in the queue.", status: 404 });
  }
  if (sourcePath === "") {
    return renderImportFormPage(cfg, item, { error: "Enter the path of the downloaded files.", status: 400 });
  }
  req.server?.timeout(req.request, 0);
  return runManualImport(cfg, item, {
    releaseTitle: download.releaseTitle,
    sourcePath,
    fields: [
      ["downloadId", String(download.id)],
      ["sourcePath", sourcePath],
    ],
    answers,
    execute: async () => {
      const result = await context.downloadsService.importDownload(download.id, {
        sourcePath,
        replaceBetter: answers.replaceBetter,
        askFirst: !answers.asked,
        confirmed: answers.confirmed,
      });
      return result;
    },
  });
}

/** Imports a finished download (or an unused download handed over from `/queue/unused`) by hand. */
export function importPages(
  context: ItemPagesDeps,
  module: LibraryModule,
  { trail }: Pick<ItemPageOptions, "trail"> = {},
): AnyElysia {
  const { basePath } = libraryFor(module);
  const find = finder(context, module);
  const cfg: ImportPageContext = {
    context,
    module,
    basePath,
    trailOf: (item) => trail?.(item) ?? itemTrail(module, item),
  };

  return new Elysia()
    .get(`${basePath}/:id/import`, async ({ params, request }): Promise<Response> => {
      const item = find(params.id);
      if (item === null) {
        return itemNotFound(context, module);
      }
      const unusedKey = new URL(request.url).searchParams.get("unused")?.trim() ?? "";
      if (unusedKey === "") {
        return renderImportFormPage(cfg, item, { error: null });
      }
      const { entry } = await findUnusedEntryForImport(
        {
          db: context.db,
          library: context.library,
          downloads: context.downloads,
          activeModules: activeModulesFor(context.settings, module),
        },
        unusedKey,
      );
      return entry === null
        ? renderImportFormPage(cfg, item, {
            error: "That unused download is no longer available to import.",
            status: 404,
          })
        : renderImportFormPage(cfg, item, {
            error: null,
            unusedEntry: { key: entry.key, name: entry.name, path: entry.path },
          });
    })
    .post(`${basePath}/:id/import`, async ({ request, params, server }): Promise<Response> => {
      const item = find(params.id);
      if (item === null) {
        return itemNotFound(context, module);
      }
      const response = await handleImportPost(cfg, item, { request, server });
      return response;
    });
}
