/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import { Elysia } from "elysia";
import type { AnyElysia } from "elysia";
import { libraryFor } from "../core/libraries";
import type { LibraryModule } from "../core/libraries";
import { editItems } from "../core/library/bulk-edit";
import type { ItemChange } from "../core/library/bulk-edit";
import { removeItems } from "../core/library/bulk-removal";
import type { BulkRemoval } from "../core/library/bulk-removal";
import type { ItemRow } from "../core/library/repository";
import type { ModuleContext } from "../core/modules";
import { registerSnapshot } from "../core/undo";
import { bulkDeletePage, bulkEditPage, itemCount } from "./bulk-views";
import { putBackAction, redirectWithFlash, undoAction } from "./flash";
import type { Flash } from "./flash";
import { STALE_SELECTION } from "./html";
import { chosenId, libraryChoices } from "./library-choices";
import type { Choices } from "./library-choices";
import { listFields, listHref, selectedItems } from "./library-selection";
import { deletedFilesNote, waitingDays } from "./recycle-words";
import { formValue, page } from "./routes/responses";

type BulkDeps = Pick<
  ModuleContext,
  "db" | "logger" | "settings" | "library" | "releases" | "downloadsService" | "publish"
>;

type PostedForm = Awaited<ReturnType<Request["formData"]>>;

/** More ticked rows than this are not handed back in an address. */
const MAX_TICKED = 100;

const NOTHING_SELECTED: Flash = { type: "info", message: "Nothing was selected." };

/** The items the page named, as it named them; what matched the list may have changed since. */
function namedIds(form: PostedForm): readonly number[] {
  const ids = (formValue(form, "items") ?? "").split(",").map(Number);
  return [...new Set(ids)].filter((id) => Number.isSafeInteger(id) && id > 0);
}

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
    const isTicked = form.get("match") !== "all" && items.length <= MAX_TICKED;
    const backHref = listHref(module, form, isTicked ? items.map(({ id }) => id) : []);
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
    });
}
