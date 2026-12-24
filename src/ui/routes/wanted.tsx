/* eslint-disable import/max-dependencies -- the page draws on jobs, indexers, clients and the library */
import type { AnyElysia } from "elysia";
import { readCoreSettings } from "../../core/core-settings";
import { createDownloadRepository } from "../../core/downloads/repository";
import { createIndexerRegistry } from "../../core/indexers/registry";
import { libraryFor, type LibraryModule } from "../../core/libraries";
import { lastSearchesFor } from "../../core/search-outcomes";
import { hasItems, wantedEntries, type WantedEntry } from "../../core/wanted-list";
import { noDownloadClientNotice, noIndexerNotice } from "../client-notice";
import { redirectWithFlash, undoAction } from "../flash";
import { asString, emptyState, escapeHtml, formatDateTime } from "../html";
import type { ShellRoutesDeps } from "../routes";
import { unmonitorTargets } from "../unmonitor-wanted";
import { wantedReturn } from "../wanted-return";
import { formValue, page } from "./responses";
import { entryKey, entryName, wantedList, WANTED_PAGE_SIZE, type WantedView } from "./wanted-views";

const PAGE_ORDER: readonly LibraryModule[] = ["movies", "tv", "music"];

function enabledModules({ modules }: ShellRoutesDeps): readonly LibraryModule[] {
  const active = new Set((modules ?? []).map((manifest) => manifest.id));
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

function byTitle(left: WantedEntry, right: WantedEntry): number {
  return (
    left.sortTitle.localeCompare(right.sortTitle) ||
    left.itemId - right.itemId ||
    (left.episode?.seasonNumber ?? 0) - (right.episode?.seasonNumber ?? 0) ||
    (left.episode?.episodeNumber ?? 0) - (right.episode?.episodeNumber ?? 0)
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
      (entry) =>
        query === "" ||
        `${entryName(entry)} ${entry.episode?.title ?? ""}`.toLowerCase().includes(query),
    )
    .toSorted(view.sort === "title" ? byTitle : byDate);
}

/** When the scheduled search of these libraries runs next. */
function scheduleLine(deps: ShellRoutesDeps, modules: readonly LibraryModule[]): string {
  const { jobs, settings } = deps;
  if (jobs === undefined) {
    return "";
  }
  const names = new Set(modules.map((module) => `${module}.backlog-search`));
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

function notices(deps: ShellRoutesDeps): string {
  const { db, logger, settings } = deps;
  const clients = createDownloadRepository(db).listDownloadClients();
  const indexers = createIndexerRegistry(db, logger, settings).enabled();
  return [
    clients.some((client) => client.enabled) ? "" : noDownloadClientNotice(),
    indexers.length > 0 ? "" : noIndexerNotice(),
  ].join("");
}

function nothing(deps: ShellRoutesDeps, modules: readonly LibraryModule[]): string {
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
    description: "Everything monitored and released is on disk or on its way.",
  });
}

function wantedBody(deps: ShellRoutesDeps, params: URLSearchParams): string {
  const modules = enabledModules(deps);
  const entries = wantedEntries(deps, modules);
  const head = `${notices(deps)}${scheduleLine(deps, modules)}`;
  if (entries.length === 0) {
    return `${head}<article class="card">${nothing(deps, modules)}</article>`;
  }
  const view = readView(params, modules);
  const found = matching(entries, view);
  const lastPage = Math.max(0, Math.ceil(found.length / WANTED_PAGE_SIZE) - 1);
  const offset = Math.min(view.offset, lastPage * WANTED_PAGE_SIZE);
  const rows = found.slice(offset, offset + WANTED_PAGE_SIZE);
  const list = wantedList({
    view: { ...view, offset },
    counts: new Map(
      modules.map((module) => [module, entries.filter((entry) => entry.module === module).length]),
    ),
    entries: rows,
    total: found.length,
    searches: lastSearchesFor(
      deps.db,
      rows.map((entry) => entry.itemId),
    ),
    timeZone: readCoreSettings(deps.settings).timezone,
  });
  return `${head}${list}`;
}

function unmonitorSelected(
  deps: ShellRoutesDeps,
  form: Awaited<ReturnType<Request["formData"]>>,
): Response {
  const selected = new Set(form.getAll("ids").filter((value) => typeof value === "string"));
  const targets = wantedEntries(deps, enabledModules(deps))
    .filter((entry) => selected.has(entryKey(entry)))
    .map(({ itemId, episode }) => ({ itemId, episodeId: episode?.id ?? null }));
  const back = wantedReturn(formValue(form, "return")) ?? "/wanted";
  const { items, episodes, token, counted } = unmonitorTargets(deps.db, targets, {
    module: "both",
    backHref: back,
  });
  deps.logger.info("wanted items unmonitored", { items, episodes });
  return redirectWithFlash(back, {
    type: token === null ? "info" : "success",
    message: token === null ? "Nothing was selected." : `Unmonitored ${counted}.`,
    ...undoAction(token),
  });
}

export function withWantedRoutes(app: AnyElysia, deps: ShellRoutesDeps): AnyElysia {
  return app
    .get("/wanted", ({ request }: { readonly request: Request }): Response => {
      const body = wantedBody(deps, new URL(request.url).searchParams);
      return page(deps, body, "Wanted", "/wanted", 200, "Released, monitored and not on disk");
    })
    .post(
      "/wanted/unmonitor",
      async ({ request }: { readonly request: Request }): Promise<Response> =>
        unmonitorSelected(deps, await request.formData()),
    );
}
