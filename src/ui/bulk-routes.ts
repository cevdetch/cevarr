/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import { libraryFor } from "../core/libraries";
import type { LibraryModule } from "../core/libraries";
import { executeBulkDeleteFiles, parseBulkFileSnapshot, planBulkDeleteFiles } from "../core/library/bulk-delete-files";
import type { BulkDeleteFilesOutcome, BulkDeleteFilesSearchSummary } from "../core/library/bulk-delete-files";
import { editItems } from "../core/library/bulk-edit";
import type { ItemChange } from "../core/library/bulk-edit";
import { removeItems } from "../core/library/bulk-removal";
import type { BulkRemoval } from "../core/library/bulk-removal";
import type { PartRemovalIntent } from "../core/library/part-removal-plan";
import type { ItemRow } from "../core/library/repository";
import type { ModuleContext } from "../core/modules";
import { registerSnapshot } from "../core/undo";
import { bulkDeleteFilesPage } from "./bulk-delete-files-views";
import { bulkDeletePage, bulkEditPage, itemCount } from "./bulk-views";
import { putBackAction, putBackGroupAction, redirectWithFlash, undoAction } from "./flash";
import type { Flash } from "./flash";
import { countOf, STALE_SELECTION, summarizeNames } from "./html";
import { chosenId, libraryChoices } from "./library-choices";
import type { Choices } from "./library-choices";
import { listFields, listHref, namedIds, NOTHING_SELECTED, selectedItems, tickedHref } from "./library-selection";
import { deletedFilesNote, waitingDays } from "./recycle-words";
import { formValue, page } from "./routes/responses";

type BulkDeps = Pick<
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
> & {
  readonly seenReleases?: ModuleContext["seenReleases"];
};

const FILES_CHANGED_NOTICE =
  "What would be deleted changed since this page was loaded. Check the list below and confirm again.";
const BULK_BUSY_NOTICE = "Another bulk file deletion is already running. Wait for it to finish and try again.";

type PostedForm = Awaited<ReturnType<Request["formData"]>>;

function chosenChange(form: PostedForm, { folders, profiles }: Choices): ItemChange {
  const monitor = formValue(form, "monitor");
  const rootFolderId = chosenId(formValue(form, "rootFolderId"), folders);
  const qualityProfileId = chosenId(formValue(form, "qualityProfileId"), profiles);
  return {
    ...(monitor === "true" || monitor === "false" ? { monitor: monitor === "true" } : {}),
    ...(rootFolderId === null ? {} : { rootFolderId }),
    ...(qualityProfileId === null ? {} : { qualityProfileId }),
  };
}

/** What a removal did, and the way back that covers most of it. */
function removalFlash(
  { settings }: Pick<BulkDeps, "settings">,
  module: LibraryModule,
  { removed, kept, undoToken }: BulkRemoval,
): Flash {
  const recycled = removed.flatMap(({ recycledId }) => recycledId ?? []);
  const [first] = removed;
  const [firstKept] = kept;
  const parts = [
    ...(first === undefined
      ? []
      : [`Deleted ${removed.length === 1 ? `"${first.title}"` : itemCount(module, removed.length)}.`]),
    ...(recycled.length === 0 ? [] : [`Deleted files wait in the recycle folder for ${waitingDays(settings)}.`]),
    ...(firstKept === undefined
      ? []
      : [
          kept.length === 1
            ? `"${firstKept.title}" was not deleted: ${firstKept.reason}`
            : `${itemCount(module, kept.length)} were not deleted, the first being "${firstKept.title}": ${firstKept.reason}`,
        ]),
  ];
  // Several ways back are listed together on one page.
  const ways = recycled.length + (undoToken === null ? 0 : 1);
  const action =
    ways > 1
      ? { action: { href: "/recently-deleted", label: "Undo history" } }
      : { ...putBackAction(recycled[0] ?? null), ...undoAction(undoToken) };
  return { type: kept.length === 0 ? "success" : "error", message: parts.join(" "), ...action };
}

function searchSummaryParts(search: BulkDeleteFilesSearchSummary): string[] {
  const parts: string[] = [];
  const { grabbedTitles, searched, waitingForRegular, problemMessage } = search;
  if (grabbedTitles.length === 1 && grabbedTitles[0] !== undefined) {
    parts.push(`Grabbed ${grabbedTitles[0]}.`);
  } else if (grabbedTitles.length > 1) {
    parts.push(`Grabbed ${countOf(grabbedTitles.length, "release")}: ${summarizeNames(grabbedTitles)}.`);
  } else if (searched > 0 && problemMessage === null) {
    parts.push("Nothing was grabbed yet.");
  }
  if (waitingForRegular > 0) {
    parts.push(
      waitingForRegular === 1
        ? "1 waits for the regular searches."
        : `${String(waitingForRegular)} wait for the regular searches.`,
    );
  }
  if (problemMessage !== null) {
    parts.push(problemMessage);
  }
  return parts;
}

function deletedFlashParts(
  { settings }: Pick<BulkDeps, "settings">,
  module: LibraryModule,
  outcome: BulkDeleteFilesOutcome,
): string[] {
  const { deleted, replaced, leftoverTorrents, recycledGroup, singleRecycledId } = outcome;
  const parts: string[] = [];
  const [firstDeleted] = deleted;
  if (firstDeleted !== undefined) {
    const totalFiles = deleted.reduce((sum, entry) => sum + entry.files, 0);
    const subject = deleted.length === 1 ? `"${firstDeleted.title}"` : itemCount(module, deleted.length);
    parts.push(`Deleted ${countOf(totalFiles, "file")} of ${subject}.`);
    if (recycledGroup !== null || singleRecycledId !== null) {
      parts.push(`Deleted files wait in the recycle folder for ${waitingDays(settings)}.`);
    }
  }
  const [firstReplaced] = replaced;
  if (firstReplaced !== undefined) {
    const subject = replaced.length === 1 ? `"${firstReplaced.title}"` : itemCount(module, replaced.length);
    const opening =
      replaced.length === 1
        ? `Blocked the current release and started looking for another release for ${subject}.`
        : `Blocked the current releases and started looking for other releases for ${subject}.`;
    parts.push(`${opening} Current files stay until replacements are imported.`);
  }
  if (leftoverTorrents.length > 0) {
    parts.push(`Left in client: ${summarizeNames(leftoverTorrents)}.`);
  }
  return parts;
}

function bulkDeleteFilesAction(outcome: BulkDeleteFilesOutcome): Pick<Flash, "action"> {
  if (outcome.recycledGroup !== null) {
    return putBackGroupAction(outcome.recycledGroup);
  }
  if (outcome.singleRecycledId !== null) {
    return putBackAction(outcome.singleRecycledId);
  }
  return outcome.search?.action === undefined ? {} : { action: outcome.search.action };
}

function bulkDeleteFilesFlash(
  context: Pick<BulkDeps, "settings">,
  module: LibraryModule,
  outcome: BulkDeleteFilesOutcome,
): Flash {
  const { deleted, replaced, failed, leftoverTorrents, search } = outcome;
  const parts = [
    ...deletedFlashParts(context, module, outcome),
    ...(search === null ? [] : searchSummaryParts(search)),
  ];
  const [firstFailed] = failed;
  if (firstFailed !== undefined) {
    parts.push(
      failed.length === 1
        ? `"${firstFailed.title}" was left as it was: ${firstFailed.reason}`
        : `${itemCount(module, failed.length)} were left as they were, the first being "${firstFailed.title}": ${firstFailed.reason}`,
    );
  }
  const hasError = failed.length > 0 || (search?.problemMessage ?? null) !== null;
  let type: Flash["type"] = "info";
  if (hasError) {
    type = "error";
  } else if (leftoverTorrents.length === 0 && (deleted.length > 0 || replaced.length > 0)) {
    type = "success";
  }
  return {
    type,
    message: parts.length === 0 ? "Nothing was changed." : parts.join(" "),
    ...bulkDeleteFilesAction(outcome),
  };
}

function parseAfter(value: string | null): PartRemovalIntent {
  return value === "replace" ? "replace" : "stop";
}

function renderBulkDeleteFilesPlan(
  context: BulkDeps,
  module: LibraryModule,
  options: {
    readonly form: PostedForm;
    readonly itemIds: readonly number[];
    readonly after: PartRemovalIntent;
    readonly deleteNow: boolean;
    readonly notice: string | null;
    readonly status: number;
  },
): Response {
  const { settings } = context;
  const { basePath, longLabel } = libraryFor(module);
  const plan = planBulkDeleteFiles(context, {
    module,
    itemIds: options.itemIds,
    after: options.after,
    deleteNow: options.deleteNow,
  });
  const backHref = tickedHref(
    module,
    options.form,
    plan.items.map(({ itemId }) => ({ id: itemId })),
  );
  const body = bulkDeleteFilesPage({ plan, backHref, listFields: listFields(options.form), notice: options.notice });
  return page(
    { settings },
    body,
    `Delete files of ${itemCount(module, plan.items.length)}`,
    basePath,
    options.status,
    undefined,
    [{ href: backHref, label: longLabel }],
  );
}

function bulkDeleteFilesRoutes(context: BulkDeps, module: LibraryModule): AnyElysia {
  const { logger } = context;
  const { basePath } = libraryFor(module);

  return new Elysia()
    .post(`${basePath}/delete-files-selected`, async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const items: readonly ItemRow[] | null = selectedItems(context, module, form);
      if (items === null) {
        return redirectWithFlash(basePath, { type: "error", message: STALE_SELECTION });
      }
      if (items.length === 0) {
        return redirectWithFlash(listHref(module, form), NOTHING_SELECTED);
      }
      return renderBulkDeleteFilesPlan(context, module, {
        form,
        itemIds: items.map(({ id }) => id),
        after: "stop",
        deleteNow: false,
        notice: null,
        status: 200,
      });
    })
    .post(`${basePath}/delete-files-selected/confirm`, async ({ request, server }): Promise<Response> => {
      const form = await request.formData();
      const itemIds = namedIds(form);
      const back = listHref(module, form);
      if (itemIds.length === 0) {
        return redirectWithFlash(back, NOTHING_SELECTED);
      }
      const after = parseAfter(formValue(form, "after"));
      const deleteNow = formValue(form, "deleteNow") === "true";
      if ((formValue(form, "intent") ?? "confirm") === "preview") {
        return renderBulkDeleteFilesPlan(context, module, {
          form,
          itemIds,
          after,
          deleteNow,
          notice: null,
          status: 200,
        });
      }
      // Moving many files and searching replacements can outlast the server's idle timeout.
      server?.timeout(request, 0);
      const snapshot = parseBulkFileSnapshot(formValue(form, "snapshot"));
      const outcome = await executeBulkDeleteFiles(context, { module, after, deleteNow, snapshot });
      if (outcome.busy) {
        return renderBulkDeleteFilesPlan(context, module, {
          form,
          itemIds,
          after,
          deleteNow,
          notice: BULK_BUSY_NOTICE,
          status: 409,
        });
      }
      const allChanged =
        outcome.deleted.length === 0 &&
        outcome.replaced.length === 0 &&
        outcome.failed.length > 0 &&
        outcome.failed.every(({ kind }) => kind === "changed");
      if (outcome.modeConflict || allChanged) {
        return renderBulkDeleteFilesPlan(context, module, {
          form,
          itemIds,
          after,
          deleteNow,
          notice: FILES_CHANGED_NOTICE,
          status: 409,
        });
      }
      logger.info("library item files deleted in bulk", {
        module,
        deleted: outcome.deleted.length,
        replaced: outcome.replaced.length,
        failed: outcome.failed.length,
      });
      return redirectWithFlash(back, bulkDeleteFilesFlash(context, module, outcome));
    });
}

/** Editing and deleting what is selected on a library list. */
export function bulkRoutes(context: BulkDeps, module: LibraryModule): AnyElysia {
  const { db, logger, settings } = context;
  const { basePath, longLabel } = libraryFor(module);

  /** Reads the selection and shows a page about it, or leads back when there is none. */
  async function about(
    request: Request,
    view: (options: Parameters<typeof bulkDeletePage>[0]) => { readonly body: string; readonly verb: string },
  ): Promise<Response> {
    const form = await request.formData();
    const items: readonly ItemRow[] | null = selectedItems(context, module, form);
    if (items === null) {
      return redirectWithFlash(basePath, { type: "error", message: STALE_SELECTION });
    }
    if (items.length === 0) {
      return redirectWithFlash(listHref(module, form), NOTHING_SELECTED);
    }
    const backHref = tickedHref(module, form, items);
    const { body, verb } = view({
      module,
      items,
      backHref,
      listFields: listFields(form),
      filesNote: deletedFilesNote(settings),
    });
    return page({ settings }, body, `${verb} ${itemCount(module, items.length)}`, basePath, 200, undefined, [
      { href: backHref, label: longLabel },
    ]);
  }

  return new Elysia()
    .post(`${basePath}/edit-selected`, async ({ request }): Promise<Response> => {
      const response = await about(request, (options) => ({
        body: bulkEditPage({ ...options, choices: libraryChoices(context, module) }),
        verb: "Edit",
      }));
      return response;
    })
    .post(`${basePath}/edit-selected/save`, async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const change = chosenChange(form, libraryChoices(context, module));
      const back = listHref(module, form);
      if (Object.keys(change).length === 0) {
        return redirectWithFlash(back, { type: "info", message: "No change was chosen, so nothing was changed." });
      }
      const edit = editItems(db, namedIds(form), { module, change });
      if (edit.before.length === 0) {
        return redirectWithFlash(back, NOTHING_SELECTED);
      }
      logger.info("library items edited", { module, count: edit.before.length, ...change });
      return redirectWithFlash(back, {
        type: "success",
        message: `Updated ${itemCount(module, edit.before.length)}.`,
        ...undoAction(registerSnapshot({ kind: "edit", ...edit })),
      });
    })
    .post(`${basePath}/delete-selected`, async ({ request }): Promise<Response> => {
      const response = await about(request, (options) => ({ body: bulkDeletePage(options), verb: "Delete" }));
      return response;
    })
    .post(`${basePath}/delete-selected/confirm`, async ({ request, server }): Promise<Response> => {
      // Moving many files can outlast the server's idle timeout.
      server?.timeout(request, 0);
      const form = await request.formData();
      const removal = await removeItems(context, {
        module,
        itemIds: namedIds(form),
        deleteFiles: form.get("deleteFiles") === "on",
      });
      const { removed, kept } = removal;
      logger.info("library items deleted", { module, removed: removed.length, kept: kept.length });
      return redirectWithFlash(
        listHref(module, form),
        removed.length + kept.length === 0 ? NOTHING_SELECTED : removalFlash(context, module, removal),
      );
    })
    .use(bulkDeleteFilesRoutes(context, module));
}
