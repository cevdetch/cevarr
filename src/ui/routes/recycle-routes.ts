/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { Database } from "bun:sqlite";
import type { AnyElysia, Elysia } from "elysia";
import { itemPath, libraryFor } from "../../core/libraries";
import { MoveRefusedError } from "../../core/library/move-files";
import { discardRecycled, discardRecycledGroup, listRecycled, RecycleError } from "../../core/library/recycle";
import { restoreRecycled, restoreRecycledGroup } from "../../core/library/restore-recycled";
import type { RestoredBatch } from "../../core/library/restore-recycled";
import type { Logger } from "../../core/logging";
import type { PublishEvent } from "../../core/modules";
import type { SettingsService } from "../../core/settings";
import { redirectWithFlash } from "../flash";
import { countOf } from "../html";
import { MOST_RECYCLE_DAYS } from "./recycle-settings";
import { formValue } from "./responses";
import { recordUndone } from "./undo-history";

const LIST = "/recently-deleted#recycle-folder";
const SETTINGS = "/settings?section=root-folders";

export interface RecycleRoutesDeps {
  readonly db: Database;
  readonly settings: SettingsService;
  readonly logger: Logger;
  readonly publish?: PublishEvent | undefined;
}

const UNDONE: Readonly<Record<RestoredBatch["reason"], string>> = {
  deleted: "the removal with its files of",
  version: "the removal of a version of",
  replaced: "the replacement of files of",
};

function restoredMessage({ title, reason, partOnly, files, blocked }: RestoredBatch): string {
  if (reason === "deleted") {
    return partOnly
      ? `Put back ${countOf(files, "file")} of "${title}". The torrent does not come back.`
      : `Put back "${title}" with ${countOf(files, "file")}.`;
  }
  const put = `Put back ${countOf(files, "file")} of "${title}".`;
  return blocked.length === 0
    ? put
    : `${put} The newer files are in the recycle folder now, and their release is blocked so that it is not fetched again.`;
}

function restoreResponse(deps: RecycleRoutesDeps, id: number): Response {
  const { db, logger } = deps;
  try {
    const restored = restoreRecycled(deps, id, ({ reason, title, itemId }) => {
      recordUndone(db, { what: UNDONE[reason], title, itemId });
    });
    return redirectWithFlash(itemPath(restored.module, restored.itemId), {
      type: "success",
      message: restoredMessage(restored),
    });
  } catch (error) {
    logger.warn("files not put back", { id, error });
    const isTold = error instanceof MoveRefusedError || error instanceof RecycleError;
    const reason = isTold ? error.message : "A file could not be moved.";
    return redirectWithFlash(LIST, { type: "error", message: `${reason} Nothing was changed.` });
  }
}

const GROUP_KEY = /^[\w-]+$/u;

function groupFailedMessage(
  failed: readonly { readonly title: string; readonly reason: string }[],
  restoredSummary: string | null,
): string {
  const [first] = failed;
  const failedText =
    failed.length === 1 && first !== undefined
      ? `"${first.title}" could not be put back: ${first.reason}`
      : `${countOf(failed.length, "title")} could not be put back, the first being "${first?.title ?? ""}": ${first?.reason ?? ""}`;
  return restoredSummary === null ? `${failedText} Nothing was changed.` : `${restoredSummary} ${failedText}`;
}

function restoreGroupResponse(deps: RecycleRoutesDeps, group: string): Response {
  if (!GROUP_KEY.test(group)) {
    return redirectWithFlash(LIST, { type: "info", message: "These files are no longer in the recycle folder." });
  }
  const { db } = deps;
  const { module, restored, failed } = restoreRecycledGroup(deps, group, ({ reason, title, itemId }) => {
    recordUndone(db, { what: UNDONE[reason], title, itemId });
  });
  if (restored.length === 0 && failed.length === 0) {
    return redirectWithFlash(LIST, { type: "info", message: "These files are no longer in the recycle folder." });
  }
  const [onlyRestored] = restored;
  const totalFiles = restored.reduce((sum, entry) => sum + entry.files, 0);
  const titleNoun =
    module === null
      ? countOf(restored.length, "title")
      : countOf(restored.length, libraryFor(module).noun, libraryFor(module).pluralNoun);

  if (failed.length === 0) {
    if (restored.length === 1 && onlyRestored !== undefined) {
      return redirectWithFlash(itemPath(onlyRestored.module, onlyRestored.itemId), {
        type: "success",
        message: restoredMessage(onlyRestored),
      });
    }
    return redirectWithFlash(module === null ? LIST : libraryFor(module).basePath, {
      type: "success",
      message: `Put back ${countOf(totalFiles, "file")} of ${titleNoun}. The torrents do not come back.`,
    });
  }

  const restoredSummary = restored.length === 0 ? null : `Put back ${countOf(totalFiles, "file")} of ${titleNoun}.`;
  return redirectWithFlash(LIST, { type: "error", message: groupFailedMessage(failed, restoredSummary) });
}

/** Putting back, deleting and keeping the files of the recycle folder. */
export function withRecycleRoutes(app: Elysia, deps: RecycleRoutesDeps): AnyElysia {
  return app
    .post("/recycled/group/:group/restore", ({ params }): Response => restoreGroupResponse(deps, params.group))
    .post("/recycled/group/:group/delete", async ({ params }): Promise<Response> => {
      const removed = GROUP_KEY.test(params.group) ? await discardRecycledGroup(deps, params.group) : 0;
      return redirectWithFlash(
        LIST,
        removed > 0
          ? { type: "success", message: "Deleted the files for good." }
          : { type: "info", message: "These files are no longer in the recycle folder." },
      );
    })
    .post("/recycled/:id/restore", ({ params }): Response => restoreResponse(deps, Number(params.id)))
    .post("/recycled/:id/delete", async ({ params }): Promise<Response> => {
      const isDeleted = await discardRecycled(deps, Number(params.id));
      return redirectWithFlash(
        LIST,
        isDeleted
          ? { type: "success", message: "Deleted the files for good." }
          : { type: "info", message: "These files are no longer in the recycle folder." },
      );
    })
    .post("/recycled/empty", async (): Promise<Response> => {
      const batches = listRecycled(deps.db);
      await Promise.all(
        batches.map(async ({ id }) => {
          await discardRecycled(deps, id);
        }),
      );
      return redirectWithFlash(LIST, { type: "success", message: "Emptied the recycle folder." });
    })
    .post("/settings/recycle", async ({ request }): Promise<Response> => {
      const typed = formValue(await request.formData(), "days")?.trim() ?? "";
      if (!/^\d{1,3}$/u.test(typed) || Number(typed) > MOST_RECYCLE_DAYS) {
        return redirectWithFlash(SETTINGS, {
          type: "error",
          message: `Enter a number of days from 0 to ${String(MOST_RECYCLE_DAYS)}.`,
        });
      }
      const days = Number(typed);
      deps.settings.set("library.recycleDays", String(days));
      return redirectWithFlash(SETTINGS, {
        type: "success",
        message:
          days === 0
            ? "The recycle folder is off. Files are deleted at once."
            : `Deleted and replaced files are kept for ${countOf(days, "day")}.`,
      });
    });
}
