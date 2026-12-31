/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { Database } from "bun:sqlite";
import type { AnyElysia, Elysia } from "elysia";
import { itemPath } from "../../core/libraries";
import { MoveRefusedError } from "../../core/library/move-files";
import { discardRecycled, listRecycled, RecycleError } from "../../core/library/recycle";
import { restoreRecycled } from "../../core/library/restore-recycled";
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

/** Putting back, deleting and keeping the files of the recycle folder. */
export function withRecycleRoutes(app: Elysia, deps: RecycleRoutesDeps): AnyElysia {
  return app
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
