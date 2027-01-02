import type { Database } from "bun:sqlite";
import { itemPath, libraryFor } from "../../core/libraries";
import { MoveRefusedError } from "../../core/library/move-files";
import { undoRename } from "../../core/library/rename";
import type { RenamedTitle } from "../../core/library/rename";
import type { Logger } from "../../core/logging";
import type { PublishEvent } from "../../core/modules";
import { registerSnapshot } from "../../core/undo";
import type { UndoRenamePayload } from "../../core/undo";
import { redirectWithFlash } from "../flash";
import { countOf } from "../html";
import { recordUndone } from "./undo-history";

/** Gives files their former names back; a title that cannot have them does not hold up the others. */
export function undoRenameResponse(
  deps: { readonly db: Database; readonly logger: Logger; readonly publish?: PublishEvent | undefined },
  payload: UndoRenamePayload,
): Response {
  const { module, titles } = payload;
  const fallback = libraryFor(module);
  const { noun, pluralNoun } = payload.label ?? fallback;
  const refused: { readonly title: RenamedTitle; readonly reason: string }[] = [];
  for (const title of titles) {
    try {
      undoRename(deps, title, () => {
        for (const itemId of [title.itemId, ...(title.siblings?.map((sibling) => sibling.itemId) ?? [])]) {
          recordUndone(deps.db, { what: "the renaming of the files of", title: title.title, itemId });
        }
      });
    } catch (error) {
      deps.logger.warn("rename not undone", { itemId: title.itemId, error });
      const reason = error instanceof MoveRefusedError ? error.message : "A file could not be renamed.";
      refused.push({ title, reason });
    }
  }
  const [only] = titles;
  const back =
    only !== undefined && titles.length === 1 ? itemPath(module, only.itemId) : (payload.backHref ?? fallback.basePath);
  const [first] = refused;
  if (first === undefined) {
    const whose =
      only !== undefined && titles.length === 1 ? `"${only.title}"` : countOf(titles.length, noun, pluralNoun);
    return redirectWithFlash(back, {
      type: "success",
      message: `The files of ${whose} have their former names again.`,
    });
  }
  // Their files were left as they are, so the undo is worth another try.
  registerSnapshot({ ...payload, titles: refused.map(({ title }) => title) });
  const which =
    refused.length === 1
      ? `The files of "${first.title.title}" keep`
      : `The files of ${countOf(refused.length, noun, pluralNoun)}, "${first.title.title}" first, keep`;
  return redirectWithFlash(back, { type: "error", message: `${which} their new names: ${first.reason}` });
}
