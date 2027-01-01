/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import { itemPath, libraryFor } from "../core/libraries";
import type { LibraryModule } from "../core/libraries";
import { executePartRemoval } from "../core/library/part-removal";
import type { PartRemovalOutcome } from "../core/library/part-removal";
import { planPartRemoval } from "../core/library/part-removal-plan";
import type { PartRemovalIntent, PartRemovalPlan, PartRemovalScope } from "../core/library/part-removal-plan";
import { RecycleError } from "../core/library/recycle";
import type { ItemRow } from "../core/library/repository";
import type { ModuleContext } from "../core/modules";
import { createReplacementRequestsRepository } from "../core/releases/replacement-requests";
import { pressesFor, searchAndGrab, searchSelected } from "../core/search-and-grab";
import { putBackAction, redirectWithFlash } from "./flash";
import { countOf, summarizeNames } from "./html";
import type { Crumb } from "./layout";
import { partRemovalPage } from "./part-removal-views";
import { errorPage, formValue, page } from "./routes/responses";

type PartRemovalDeps = Pick<
  ModuleContext,
  "db" | "logger" | "settings" | "library" | "indexers" | "grabDecision" | "downloads" | "downloadsService" | "publish"
>;

export interface PartRemovalRouteOptions {
  readonly trail?: ((item: ItemRow) => Crumb[] | null) | undefined;
}

const CHANGED_NOTICE =
  "What would be deleted changed since this page was loaded. Check the list below and confirm again.";
const BUSY_NOTICE = "Another removal for this title is already running. Try again in a moment.";
const BLOCK_FAILED_NOTICE = "The release could not be blocked. Nothing was deleted and nothing was searched for.";

function parseAfter(value: string | null): PartRemovalIntent {
  return value === "replace" ? "replace" : "stop";
}

function parseScope(read: (name: string) => string | null): PartRemovalScope {
  const season = Number(read("season"));
  if (Number.isInteger(season) && season > 0) {
    return { kind: "season", seasonId: season };
  }
  const episode = Number(read("episode"));
  if (Number.isInteger(episode) && episode > 0) {
    return { kind: "episode", episodeId: episode };
  }
  return { kind: "item" };
}

function parseFileIds(values: readonly unknown[]): number[] {
  return values.flatMap((entry) => {
    const id = Number(typeof entry === "string" ? entry : "");
    return Number.isInteger(id) && id > 0 ? [id] : [];
  });
}

function backLink(module: LibraryModule, itemId: number, scope: PartRemovalScope): string {
  const base = itemPath(module, itemId);
  if (scope.kind === "season") {
    return `${base}?season=${String(scope.seasonId)}#season-${String(scope.seasonId)}`;
  }
  return scope.kind === "episode" ? `${base}#episode-${String(scope.episodeId)}` : base;
}

function trailAndBack(
  context: PartRemovalDeps,
  plan: PartRemovalPlan,
  trail: PartRemovalRouteOptions["trail"],
): { readonly crumbs: Crumb[]; readonly backHref: string } {
  const { basePath, longLabel } = libraryFor(plan.module);
  const item = context.library.findItemById(plan.itemId);
  const custom = item === null ? null : (trail?.(item) ?? null);
  const crumbs: Crumb[] = custom ?? [
    { href: basePath, label: longLabel },
    { href: itemPath(plan.module, plan.itemId), label: plan.itemTitle },
  ];
  const baseBack = custom?.at(-1)?.href ?? itemPath(plan.module, plan.itemId);
  const backHref = plan.scope.kind === "item" ? baseBack : backLink(plan.module, plan.itemId, plan.scope);
  return { crumbs, backHref };
}

function showPlan(
  context: PartRemovalDeps,
  plan: PartRemovalPlan,
  options: {
    readonly notice: string | null;
    readonly status: number;
    readonly trail?: PartRemovalRouteOptions["trail"];
  },
): Response {
  const { basePath } = libraryFor(plan.module);
  const { crumbs, backHref } = trailAndBack(context, plan, options.trail);
  const body = partRemovalPage({
    plan,
    action: `${itemPath(plan.module, plan.itemId)}/files/delete`,
    backHref,
    notice: options.notice,
  });
  return page(context, body, "Delete files", basePath, options.status, undefined, crumbs);
}

function deletedMessage(
  outcome: Extract<PartRemovalOutcome, { readonly kind: "deleted" }>,
  searchNote: string,
): string {
  const base = `Deleted ${countOf(outcome.plan.files.length, "file")} of "${outcome.plan.itemTitle}".`;
  const leftovers =
    outcome.leftoverTorrents.length === 0 ? "" : ` Left in client: ${summarizeNames(outcome.leftoverTorrents)}.`;
  return `${base}${leftovers}${searchNote}`;
}

async function searchReplacement(
  context: PartRemovalDeps,
  plan: PartRemovalPlan,
): Promise<{ readonly note: string; readonly type: "success" | "info" }> {
  const item = context.library.findItemById(plan.itemId);
  if (item === null || plan.replacementScopes.length === 0) {
    return { note: "", type: "info" };
  }
  const presses = pressesFor({ module: plan.module, item }, plan.replacementScopes);
  const [first, ...rest] = presses;
  if (first === undefined) {
    return { note: "", type: "info" };
  }
  try {
    if (rest.length === 0) {
      const result = await searchAndGrab(context, first);
      return { note: ` ${result.message}`, type: result.grabbed ? "success" : "info" };
    }
    const result = await searchSelected(context, presses, { keptSelected: false });
    return { note: ` ${result.message}`, type: result.type === "success" ? "success" : "info" };
  } catch (error) {
    context.logger.error("search for replacement failed", { module: plan.module, itemId: plan.itemId, error });
    return { note: " Search failed. Search again from the item page.", type: "info" };
  }
}

async function outcomeResponse(
  context: PartRemovalDeps,
  outcome: PartRemovalOutcome,
  options: { readonly notFound: () => Response; readonly trail?: PartRemovalRouteOptions["trail"] },
): Promise<Response> {
  if (outcome.kind === "notFound") {
    return options.notFound();
  }
  if (outcome.kind === "changed") {
    return showPlan(context, outcome.plan, { notice: CHANGED_NOTICE, status: 409, trail: options.trail });
  }
  if (outcome.kind === "busy") {
    return outcome.plan === null
      ? options.notFound()
      : showPlan(context, outcome.plan, { notice: BUSY_NOTICE, status: 409, trail: options.trail });
  }
  if (outcome.kind === "blockFailed") {
    return showPlan(context, outcome.plan, { notice: BLOCK_FAILED_NOTICE, status: 500, trail: options.trail });
  }
  if (outcome.kind === "replaced") {
    const search = await searchReplacement(context, outcome.plan);
    const { backHref } = trailAndBack(context, outcome.plan, options.trail);
    return redirectWithFlash(backHref, {
      type: search.type,
      message: `Blocked the current release and started looking for another release of "${outcome.plan.itemTitle}". Current files stay until it is imported.${search.note}`,
    });
  }
  const search =
    outcome.plan.after === "replace"
      ? await searchReplacement(context, outcome.plan)
      : { note: "", type: "success" as const };
  const { backHref } = trailAndBack(context, outcome.plan, options.trail);
  const type = outcome.leftoverTorrents.length === 0 && search.type === "success" ? "success" : "info";
  return redirectWithFlash(backHref, {
    type,
    message: deletedMessage(outcome, search.note),
    ...putBackAction(outcome.recycledId),
  });
}

function cancelReplacementResponse(
  context: PartRemovalDeps,
  target: { readonly module: LibraryModule; readonly itemId: number; readonly requestId: number },
  options: { readonly notFound: () => Response; readonly trail?: PartRemovalRouteOptions["trail"] },
): Response {
  const { module, itemId, requestId } = target;
  const item = context.library.findItemById(itemId);
  if (item === null || item.module !== module) {
    return options.notFound();
  }
  const requests = createReplacementRequestsRepository(context.db);
  const found = requests.listForItem(itemId).find((row) => row.id === requestId);
  const custom = options.trail?.(item) ?? null;
  const backHref = custom?.at(-1)?.href ?? itemPath(module, itemId);
  if (found === undefined) {
    return redirectWithFlash(backHref, {
      type: "info",
      message: "That request for another release is no longer open.",
    });
  }
  requests.remove(requestId);
  return redirectWithFlash(backHref, {
    type: "success",
    message: "Cancelled the request for another release.",
  });
}

/** Dedicated admin page for deleting part of a title's files and unmonitoring them. */
export function partRemovalRoutes(
  context: PartRemovalDeps,
  module: LibraryModule,
  options: PartRemovalRouteOptions = {},
): AnyElysia {
  const { basePath, longLabel, noun, wantedAs } = libraryFor(module);
  const byEpisode = wantedAs === "episodes";
  const scopeOf = (read: (name: string) => string | null): PartRemovalScope =>
    byEpisode ? parseScope(read) : { kind: "item" };

  function notFound(): Response {
    return errorPage(context, "Not found", `This ${noun} is not in the library.`, 404, {
      href: basePath,
      label: `Back to ${longLabel}`,
    });
  }

  return new Elysia()
    .get(`${basePath}/:id/files/delete`, ({ params, request }): Response => {
      const url = new URL(request.url);
      const scope = scopeOf((name) => url.searchParams.get(name));
      const after = parseAfter(url.searchParams.get("after"));
      const deleteNow = url.searchParams.get("deleteNow") === "true";
      const plan = planPartRemoval(context, { module, itemId: Number(params.id), scope, after, deleteNow });
      return plan === null ? notFound() : showPlan(context, plan, { notice: null, status: 200, trail: options.trail });
    })
    .post(`${basePath}/:id/files/delete`, async ({ params, request, server }): Promise<Response> => {
      const form = await request.formData();
      const itemId = Number(params.id);
      const scope = scopeOf((name) => formValue(form, name));
      const after = parseAfter(formValue(form, "after"));
      const deleteNow = formValue(form, "deleteNow") === "true";
      const selectedFileIds = parseFileIds(form.getAll("file"));
      const intent = formValue(form, "intent") ?? "confirm";
      if (intent === "preview") {
        const plan = planPartRemoval(context, { module, itemId, scope, selectedFileIds, after, deleteNow });
        return plan === null
          ? notFound()
          : showPlan(context, plan, { notice: null, status: 200, trail: options.trail });
      }
      if (after === "replace") {
        // Replacement runs indexer searches inside the same request, which can outlive the idle timeout.
        server?.timeout(request, 0);
      }
      const signature = formValue(form, "signature") ?? "";
      try {
        const outcome = await executePartRemoval(
          context,
          { module, itemId, scope, selectedFileIds, after, deleteNow },
          signature,
        );
        return await outcomeResponse(context, outcome, { notFound, trail: options.trail });
      } catch (error) {
        context.logger.warn("part removal failed", { module, itemId, error });
        const plan = planPartRemoval(context, { module, itemId, scope, selectedFileIds, after, deleteNow });
        if (plan === null) {
          return notFound();
        }
        const message =
          error instanceof RecycleError
            ? `${error.message} Nothing was changed.`
            : "A file could not be deleted. Nothing was changed.";
        return showPlan(context, plan, { notice: message, status: 500, trail: options.trail });
      }
    })
    .post(`${basePath}/:id/replacements/:requestId/cancel`, ({ params }): Response =>
      cancelReplacementResponse(
        context,
        { module, itemId: Number(params.id), requestId: Number(params.requestId) },
        { notFound, trail: options.trail },
      ),
    );
}
