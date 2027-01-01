/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { AnyElysia, Elysia } from "elysia";
import type { LibraryModule } from "../../core/libraries";
import {
  executeBulkDeleteTargets,
  parseBulkFileSnapshot,
  planBulkDeleteTargets,
} from "../../core/library/bulk-delete-files";
import type { BulkDeleteTarget, BulkFileDeleteDeps } from "../../core/library/bulk-delete-files";
import type { PartRemovalIntent } from "../../core/library/part-removal-plan";
import { parseWatchedEntryKey, watchedEntryKey } from "../../core/watched/kept";
import type { WatchedTargetKey } from "../../core/watched/kept";
import {
  bulkDeleteFilesFlash,
  bulkDeleteFilesPage,
  bulkDeleteRetryNotice,
  selectionCountLabel,
} from "../bulk-delete-files-views";
import { redirectWithFlash } from "../flash";
import { NOTHING_SELECTED } from "../library-selection";
import { errorPage, formValue, page } from "./responses";
import type { WatchedRoutesDeps } from "./watched-routes";

const DELETE_UNAVAILABLE = "File deletion is not available here right now.";

type PostedForm = Awaited<ReturnType<Request["formData"]>>;

function parsePostedTargets(form: PostedForm): readonly WatchedTargetKey[] {
  const seen = new Set<string>();
  const targets: WatchedTargetKey[] = [];
  for (const raw of form.getAll("entries")) {
    if (typeof raw !== "string") {
      continue;
    }
    const parsed = parseWatchedEntryKey(raw);
    if (parsed === null) {
      continue;
    }
    const key = watchedEntryKey(parsed);
    if (!seen.has(key)) {
      seen.add(key);
      targets.push(parsed);
    }
  }
  return targets;
}

function toBulkTarget(target: WatchedTargetKey): BulkDeleteTarget {
  return target.kind === "season" ? { itemId: target.itemId, seasonId: target.seasonId } : { itemId: target.itemId };
}

function deleteDepsOf(deps: WatchedRoutesDeps): BulkFileDeleteDeps | null {
  if (deps.search === undefined) {
    return null;
  }
  return { ...deps.search, ...(deps.publish === undefined ? {} : { publish: deps.publish }) };
}

function renderWatchedDeletePlan(
  deps: WatchedRoutesDeps,
  deleteDeps: BulkFileDeleteDeps,
  options: {
    readonly targets: readonly WatchedTargetKey[];
    readonly allowedModules: readonly LibraryModule[];
    readonly after: PartRemovalIntent;
    readonly deleteNow: boolean;
    readonly notice: string | null;
    readonly status: number;
  },
): Response {
  const plan = planBulkDeleteTargets(deleteDeps, {
    allowedModules: options.allowedModules,
    targets: options.targets.map((target) => toBulkTarget(target)),
    after: options.after,
    deleteNow: options.deleteNow,
  });
  if (plan.items.length === 0) {
    return redirectWithFlash("/watched", NOTHING_SELECTED);
  }
  const targetFields: readonly (readonly [string, string])[] = plan.items.map((entry) => [
    "entries",
    entry.seasonId === undefined
      ? watchedEntryKey({ kind: "item", itemId: entry.itemId })
      : watchedEntryKey({ kind: "season", itemId: entry.itemId, seasonId: entry.seasonId }),
  ]);
  const body = bulkDeleteFilesPage({
    plan,
    backHref: "/watched",
    listFields: [],
    notice: options.notice,
    actionPath: "/watched/delete-files/confirm",
    targetFields,
  });
  return page(
    deps,
    body,
    `Delete files of ${selectionCountLabel(null, plan.items.length)}`,
    "/watched",
    options.status,
    undefined,
    [{ href: "/watched", label: "Watched" }],
  );
}

interface DeleteRouteContext {
  readonly isOn: () => boolean;
  readonly offMessage: string;
  readonly videoModules: readonly LibraryModule[];
}

async function readCheckedForm(
  deps: WatchedRoutesDeps,
  request: Request,
  context: DeleteRouteContext,
): Promise<{ readonly deleteDeps: BulkFileDeleteDeps; readonly form: PostedForm } | Response> {
  if (!context.isOn()) {
    return errorPage(deps, "Watched", context.offMessage, 404);
  }
  const deleteDeps = deleteDepsOf(deps);
  if (deleteDeps === null) {
    return redirectWithFlash("/watched", { type: "error", message: DELETE_UNAVAILABLE });
  }
  const form = await request.formData();
  if (!context.isOn()) {
    return errorPage(deps, "Watched", context.offMessage, 404);
  }
  return { deleteDeps, form };
}

async function handleDeleteConfirm(
  deps: WatchedRoutesDeps,
  context: DeleteRouteContext,
  args: {
    readonly request: Request;
    readonly server: { readonly timeout: (req: Request, seconds: number) => void } | null;
  },
): Promise<Response> {
  const checked = await readCheckedForm(deps, args.request, context);
  if (checked instanceof Response) {
    return checked;
  }
  const { deleteDeps, form } = checked;
  const targets = parsePostedTargets(form);
  if (targets.length === 0) {
    return redirectWithFlash("/watched", NOTHING_SELECTED);
  }
  const after: PartRemovalIntent = formValue(form, "after") === "replace" ? "replace" : "stop";
  const deleteNow = formValue(form, "deleteNow") === "true";
  if ((formValue(form, "intent") ?? "confirm") === "preview") {
    return renderWatchedDeletePlan(deps, deleteDeps, {
      targets,
      allowedModules: context.videoModules,
      after,
      deleteNow,
      notice: null,
      status: 200,
    });
  }
  args.server?.timeout(args.request, 0);
  const snapshot = parseBulkFileSnapshot(formValue(form, "snapshot"));
  const outcome = await executeBulkDeleteTargets(deleteDeps, {
    allowedModules: context.videoModules,
    after,
    deleteNow,
    snapshot,
  });
  const retryNotice = bulkDeleteRetryNotice(outcome);
  if (retryNotice !== null) {
    return renderWatchedDeletePlan(deps, deleteDeps, {
      targets,
      allowedModules: context.videoModules,
      after,
      deleteNow,
      notice: retryNotice,
      status: 409,
    });
  }
  deps.logger?.info("watched selection files deleted", {
    deleted: outcome.deleted.length,
    replaced: outcome.replaced.length,
    failed: outcome.failed.length,
  });
  return redirectWithFlash("/watched", bulkDeleteFilesFlash(deps.settings, null, outcome));
}

export function withWatchedDeleteRoutes(
  app: AnyElysia,
  deps: WatchedRoutesDeps,
  context: DeleteRouteContext,
): AnyElysia {
  const routes = app as Elysia;
  return routes
    .post("/watched/delete-files", async ({ request }): Promise<Response> => {
      const checked = await readCheckedForm(deps, request, context);
      if (checked instanceof Response) {
        return checked;
      }
      const targets = parsePostedTargets(checked.form);
      if (targets.length === 0) {
        return redirectWithFlash("/watched", NOTHING_SELECTED);
      }
      return renderWatchedDeletePlan(deps, checked.deleteDeps, {
        targets,
        allowedModules: context.videoModules,
        after: "stop",
        deleteNow: false,
        notice: null,
        status: 200,
      });
    })
    .post("/watched/delete-files/confirm", async ({ request, server }): Promise<Response> => {
      const response = await handleDeleteConfirm(deps, context, { request, server });
      return response;
    });
}
