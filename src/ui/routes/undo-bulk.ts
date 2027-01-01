import type { Database } from "bun:sqlite";
import { libraryFor } from "../../core/libraries";
import { undoEdit } from "../../core/library/bulk-edit";
import { removeExclusionForItemId } from "../../core/lists/exclusions";
import { reopenReportsForRestoredItem } from "../../core/requests/reports";
import { restoreRows } from "../../core/removed-rows";
import type { UndoEditPayload, UndoItemsPayload } from "../../core/undo";
import { redirectWithFlash } from "../flash";
import { countOf } from "../html";
import { recordUndone } from "./undo-history";

export function undoEditResponse(db: Database, snapshot: UndoEditPayload): Response {
  const { basePath, noun, pluralNoun } = libraryFor(snapshot.module);
  const restored = undoEdit(db, snapshot);
  if (restored === 0) {
    return redirectWithFlash(basePath, {
      type: "info",
      message: "These titles were changed again or removed after that. Nothing was changed.",
    });
  }
  const count = countOf(restored, noun, pluralNoun);
  recordUndone(db, { what: `an edit of ${count}` });
  return redirectWithFlash(basePath, { type: "success", message: `Changed ${count} back.` });
}

/** Brings back what was deleted together; a title that cannot come back does not hold up the others. */
export function undoItemsResponse(db: Database, { module, items }: UndoItemsPayload): Response {
  const { basePath, noun, pluralNoun } = libraryFor(module);
  const refused = items.filter(({ removed }) => {
    const result = restoreRows(db, removed);
    if ("refused" in result) {
      return true;
    }
    removeExclusionForItemId(db, result.id);
    reopenReportsForRestoredItem(db, removed, result.id);
    return false;
  });
  const restored = countOf(items.length - refused.length, noun, pluralNoun);
  if (refused.length < items.length) {
    recordUndone(db, { what: `the deletion of ${restored}` });
  }
  const [first] = refused;
  if (first === undefined) {
    return redirectWithFlash(basePath, { type: "success", message: `Restored ${restored}.` });
  }
  const names = refused.length === 1 ? `"${first.title}"` : `${String(refused.length)} titles, "${first.title}" first,`;
  return redirectWithFlash(basePath, {
    type: "error",
    message: `Restored ${restored}. ${names} cannot come back: added again meanwhile, or what it belonged to is gone.`,
  });
}
