import type { Database } from "bun:sqlite";
import { itemPath, libraryFor } from "../../core/libraries";
import { moveUndoRefusal, undoMove } from "../../core/library/move";
import { MoveRefusedError } from "../../core/library/move-files";
import type { Logger } from "../../core/logging";
import type { PublishEvent } from "../../core/modules";
import type { SettingsService } from "../../core/settings";
import { registerSnapshot } from "../../core/undo";
import type { UndoMovePayload } from "../../core/undo";
import { redirectWithFlash } from "../flash";
import { errorPage } from "./responses";
import { recordUndone } from "./undo-history";

/** Takes a move to another library back, or says why the files stay where they are. */
export function undoMoveResponse(
  deps: {
    readonly db: Database;
    readonly logger: Logger;
    readonly settings: SettingsService;
    readonly publish?: PublishEvent | undefined;
  },
  snapshot: UndoMovePayload,
): Response {
  const { db, logger } = deps;
  const { itemId, title, from, to } = snapshot;
  const refusal = moveUndoRefusal(db, snapshot);
  if (refusal !== null) {
    return errorPage(deps, "Undo unavailable", refusal, 410, {
      href: libraryFor(to).basePath,
      label: `Back to ${libraryFor(to).longLabel}`,
    });
  }
  try {
    undoMove(deps, snapshot, () => {
      recordUndone(db, { what: `the move to ${libraryFor(to).longLabel} of`, title, itemId });
    });
  } catch (error) {
    logger.warn("move not undone", { itemId, error });
    // The files were left as they are, so the undo is worth another try.
    registerSnapshot(snapshot);
    const reason = error instanceof MoveRefusedError ? error.message : "A file could not be moved.";
    return errorPage(deps, "Move not undone", `${reason} Nothing was changed.`, 409, {
      href: itemPath(to, itemId),
      label: `Back to ${title}`,
    });
  }
  return redirectWithFlash(itemPath(from, itemId), {
    type: "success",
    message: `Moved "${title}" back to ${libraryFor(from).longLabel}.`,
  });
}
