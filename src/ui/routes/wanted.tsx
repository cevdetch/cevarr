/* eslint-disable import/max-dependencies -- the page draws on jobs, indexers, clients and the library */
import { createWanted } from "../../core/releases/wanted";
import type { StoppedSeries } from "../../core/releases/wanted";
import { stoppedNotice } from "../stopped-series";
import type { AnyElysia } from "elysia";
import { readCoreSettings } from "../../core/core-settings";
import { createDownloadRepository } from "../../core/downloads/repository";
import { noClientReason } from "../../core/downloads/types";
import { createIndexerRegistry } from "../../core/indexers/registry";
import { activeLibraries, libraryFor } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import { searchSelected } from "../../core/search-and-grab";
import type { Press, SearchAndGrabDeps } from "../../core/search-and-grab";
import { lastSearchesFor } from "../../core/search-outcomes";
import { hasItems, wantedEntries } from "../../core/wanted-list";
import type { WantedEntry } from "../../core/wanted-list";
import { NO_CLIENT_ID, noDownloadClientNotice, noIndexerNotice } from "../client-notice";
import { redirectWithFlash, undoAction } from "../flash";
import { asString, emptyState, escapeHtml, formatDateTime, STALE_SELECTION } from "../html";
import type { ShellRoutesDeps } from "../routes";
import { unmonitorTargets } from "../unmonitor-wanted";
import { wantedReturn } from "../wanted-return";
import { formValue, page } from "./responses";
import { entryKey, entryName, WANTED_PAGE_SIZE, wantedList } from "./wanted-views";
import type { WantedView } from "./wanted-views";

const PAGE_ORDER: readonly LibraryModule[] = ["movies", "tv", "anime", "music", "ebooks", "audiobooks"];

function enabledModules({ modules }: ShellRoutesDeps): readonly LibraryModule[] {
  const active = new Set(activeLibraries(modules ?? []));
  return PAGE_ORDER.filter((module) => active.has(module));
}

function readView(params: URLSearchParams, modules: readonly LibraryModule[]): WantedView {
  const offset = Number(params.get("offset") ?? 0);
  return {
    kind: modules.find((module) => module === params.get("kind")) ?? null,
    query: params.get("query")?.trim() ?? "",
    sort: params.get("sort") === "title" ? "title" : "date",
    offset: Number.isSafeInteger(offset) && offset > 0 ? offset : 0,
  };
}

function byEpisode({ episode: left }: WantedEntry, { episode: right }: WantedEntry): number {
  return (
    (left?.seasonNumber ?? 0) - (right?.seasonNumber ?? 0) || (left?.episodeNumber ?? 0) - (right?.episodeNumber ?? 0)
  );
}

function byTitle(left: WantedEntry, right: WantedEntry): number {
  return (
    left.sortTitle.localeCompare(right.sortTitle) ||
    left.itemId - right.itemId ||
    byEpisode(left, right) ||
    (left.version?.id ?? 0) - (right.version?.id ?? 0)
  );
}

/** Newest first; entries without a date come last. */
function byDate(left: WantedEntry, right: WantedEntry): number {
  return right.date.localeCompare(left.date) || byTitle(left, right);
}

function matching(entries: readonly WantedEntry[], view: WantedView): readonly WantedEntry[] {
  const query = view.query.toLowerCase();
  return entries
    .filter((entry) => view.kind === null || entry.module === view.kind)
    .filter(
      (entry) => query === "" || `${entryName(entry)} ${entry.episode?.title ?? ""}`.toLowerCase().includes(query),
    )
    .toSorted(view.sort === "title" ? byTitle : byDate);
}

/** When the scheduled search of these libraries runs next. */
function scheduleLine(deps: ShellRoutesDeps, modules: readonly LibraryModule[]): string {
  const { jobs, settings } = deps;
  if (jobs === undefined) {
    return "";
  }
  // A job is named after its module, which may own several libraries.
  const owners = (deps.modules ?? []).filter((manifest) =>
    activeLibraries([manifest]).some((library) => modules.includes(library)),
  );
  const names = new Set(owners.map(({ id }) => `${id}.backlog-search`));
  const searches = jobs.list().filter((job) => names.has(job.name));
  const [next] = searches.flatMap((job) => job.nextRunAt ?? []).toSorted();
  let text = "Scheduled search is off.";
  if (searches.some((job) => jobs.isRunning(job.name))) {
    text = "Scheduled search is running now.";
  } else if (next !== undefined) {
    const { timezone } = readCoreSettings(settings);
    text = `Scheduled search runs next ${formatDateTime(next, timezone)}.`;
  }
  return asString(
    <ul class="attention__list">
      <li class="attention__item">
        <span class="attention__message">{escapeHtml(text)}</span>
        <a href="/settings?section=jobs">Jobs</a>
      </li>
    </ul>,
  );
}

function notices(deps: ShellRoutesDeps, stopped: readonly StoppedSeries[]): string {
  const { db, logger, settings } = deps;
  const clients = createDownloadRepository(db).listDownloadClients();
  const indexers = createIndexerRegistry(db, logger, settings).enabled();
  return [
    noDownloadClientNotice(clients, NO_CLIENT_ID),
    indexers.length > 0 ? "" : noIndexerNotice(),
    stoppedNotice(stopped),
  ].join("");
}

function nothing(deps: ShellRoutesDeps, modules: readonly LibraryModule[], stopped: readonly StoppedSeries[]): string {
  const [first] = modules;
  if (first !== undefined && !hasItems(deps.db, modules)) {
    const { basePath, addLabel } = libraryFor(first);
    return emptyState({
      title: "Nothing in the library yet",
      description: "Add something and whatever is missing is listed here.",
      action: { href: `${basePath}/add`, label: addLabel },
    });
  }
  return emptyState({
    title: "Nothing is wanted",
    description:
      stopped.length === 0
        ? "Everything monitored and released is on disk or on its way."
        : "Series with a file that is not linked are not counted until it is.",
  });
}

/** How many of these episodes each series has. */
function episodeTotals(entries: readonly WantedEntry[]): ReadonlyMap<number, number> {
  const episodes = entries.filter((entry) => entry.episode !== null);
  const series = [...Map.groupBy(episodes, (entry) => entry.itemId)];
  return new Map(series.map(([itemId, group]) => [itemId, group.length]));
}

function wantedBody(deps: ShellRoutesDeps, params: URLSearchParams): string {
  const modules = enabledModules(deps);
  const wanted = createWanted({ db: deps.db, settings: deps.settings });
  const { missing, stopped } = wanted.overview(modules);
  const entries = wantedEntries(deps, modules, missing);
  const head = `${notices(deps, stopped)}${scheduleLine(deps, modules)}`;
  if (entries.length === 0) {
    return `${head}<article class="card">${nothing(deps, modules, stopped)}</article>`;
  }
  const view = readView(params, modules);
  const found = matching(entries, view);
  const lastPage = Math.max(0, Math.ceil(found.length / WANTED_PAGE_SIZE) - 1);
  const offset = Math.min(view.offset, lastPage * WANTED_PAGE_SIZE);
  const rows = found.slice(offset, offset + WANTED_PAGE_SIZE);
  const clients = createDownloadRepository(deps.db).listDownloadClients();
  const list = wantedList({
    view: { ...view, offset },
    counts: new Map(modules.map((module) => [module, entries.filter((entry) => entry.module === module).length])),
    entries: rows,
    total: found.length,
    episodeTotals: episodeTotals(found),
    searches: lastSearchesFor(
      deps.db,
      rows.map((entry) => entry.itemId),
    ),
    timeZone: readCoreSettings(deps.settings).timezone,
    selected: new Set(params.getAll("selected")),
    searchable: deps.search !== undefined,
    noClient: noClientReason(clients) !== null,
  });
  return `${head}${list}`;
}

interface ServerTimeouts {
  readonly timeout: (request: Request, seconds: number) => void;
}

type PostedForm = Awaited<ReturnType<Request["formData"]>>;

/**
 * Every row the list's address matches now. Null when the address or its library
 * cannot be read, which must not widen to everything.
 */
function matchedEntries(deps: ShellRoutesDeps, form: PostedForm): readonly WantedEntry[] | null {
  const address = wantedReturn(formValue(form, "return"));
  if (address === null) {
    return null;
  }
  const { searchParams } = new URL(address, "http://localhost");
  const modules = enabledModules(deps);
  const view = readView(searchParams, modules);
  if (searchParams.has("kind") && view.kind === null) {
    return null;
  }
  return matching(wantedEntries(deps, modules), view);
}

/**
 * The wanted rows the form stands for, in the order they were listed: the posted
 * ones, or all that match, when the posted ids are not read.
 */
function selectedEntries(deps: ShellRoutesDeps, form: PostedForm): readonly WantedEntry[] | null {
  if (form.get("match") === "all") {
    return matchedEntries(deps, form);
  }
  const wanted = new Map(wantedEntries(deps, enabledModules(deps)).map((entry) => [entryKey(entry), entry]));
  return [...new Set(form.getAll("ids"))].flatMap((id) => (typeof id === "string" ? (wanted.get(id) ?? []) : []));
}

/** One press per item: the selected episodes or versions of it are searched together. */
function pressesOf(search: SearchAndGrabDeps, entries: readonly WantedEntry[]): readonly Press[] {
  return [...Map.groupBy(entries, (entry) => entry.itemId)].flatMap(([itemId, group]): Press[] => {
    const item = search.library.findItemById(itemId);
    const [first] = group;
    if (item === null || first === undefined) {
      return [];
    }
    const episodeIds = group.flatMap(({ episode }) => episode?.id ?? []);
    const { keepsVersions } = libraryFor(first.module);
    return [
      {
        module: first.module,
        item,
        episodeIds: episodeIds.length > 0 ? new Set(episodeIds) : undefined,
        versionIds: keepsVersions ? new Set(group.map(({ version }) => version?.id ?? null)) : undefined,
      },
    ];
  });
}

/** The list with these rows still selected. */
function withSelected(address: string, keys: readonly string[]): string {
  const url = new URL(address, "http://localhost");
  for (const key of keys) {
    url.searchParams.append("selected", key);
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

async function searchSelectedRows(
  deps: ShellRoutesDeps,
  search: SearchAndGrabDeps,
  form: PostedForm,
): Promise<Response> {
  const back = wantedReturn(formValue(form, "return")) ?? "/wanted";
  const entries = selectedEntries(deps, form);
  if (entries === null) {
    return redirectWithFlash(back, { type: "error", message: STALE_SELECTION });
  }
  const all = form.get("match") === "all";
  if (entries.length === 0) {
    return redirectWithFlash(back, { type: "info", message: "Nothing was selected." });
  }
  const { type, message, action, unreached } = await searchSelected(search, pressesOf(search, entries), {
    keptSelected: !all,
  });
  deps.logger.info("wanted items searched", { selected: entries.length, message });
  // Rows nobody ticked are not handed back ticked.
  const again = (all ? [] : entries).filter(({ itemId, episode, version }) =>
    unreached.some(
      ({ item, episodeIds, versionIds }) =>
        item.id === itemId &&
        (episode === null || episodeIds?.has(episode.id) === true) &&
        versionIds?.has(version?.id ?? null) !== false,
    ),
  );
  return redirectWithFlash(
    withSelected(
      back,
      again.map((entry) => entryKey(entry)),
    ),
    { type, message, action },
  );
}

function unmonitorSelected(deps: ShellRoutesDeps, form: PostedForm): Response {
  const back = wantedReturn(formValue(form, "return")) ?? "/wanted";
  const entries = selectedEntries(deps, form);
  if (entries === null) {
    return redirectWithFlash(back, { type: "error", message: STALE_SELECTION });
  }
  const targets = entries.map(({ itemId, episode, version }) => ({
    itemId,
    episodeId: episode?.id ?? null,
    versionId: version?.id ?? null,
  }));
  const { token, message, ...counts } = unmonitorTargets(deps.db, targets, {
    module: "both",
    backHref: back,
  });
  deps.logger.info("wanted items unmonitored", counts);
  return redirectWithFlash(back, {
    type: token === null ? "info" : "success",
    message: token === null ? "Nothing was selected." : message,
    ...undoAction(token),
  });
}

export function withWantedRoutes(app: AnyElysia, deps: ShellRoutesDeps): AnyElysia {
  const { search } = deps;
  return app
    .get("/wanted", ({ request }: { readonly request: Request }): Response => {
      const body = wantedBody(deps, new URL(request.url).searchParams);
      const subtitle = "Released, monitored and not on disk";
      return page(deps, body, "Wanted", "/wanted", 200, subtitle, undefined, "decides");
    })
    .post("/wanted/unmonitor", async ({ request }: { readonly request: Request }): Promise<Response> =>
      unmonitorSelected(deps, await request.formData()),
    )
    .post(
      "/wanted/search",
      async ({
        request,
        server,
      }: {
        readonly request: Request;
        readonly server: ServerTimeouts | null;
      }): Promise<Response> => {
        if (search === undefined) {
          return new Response("Not found", { status: 404 });
        }
        const form = await request.formData();
        // Several searches can take longer than the server keeps a silent request open.
        server?.timeout(request, 0);
        return searchSelectedRows(deps, search, form);
      },
    );
}
