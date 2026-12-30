import { recycleDays, RecycleError } from "../core/library/recycle";
import type { SettingsService } from "../core/settings";
import { redirectWithFlash } from "./flash";
import { countOf } from "./html";

/** What becomes of deleted files, for the pages that ask before deleting. */
export function deletedFilesNote(settings: SettingsService): string {
  const days = recycleDays(settings);
  return days === 0
    ? "Deleted files cannot be restored."
    : `Deleted files wait in the recycle folder for ${countOf(days, "day")} and can be put back until then.`;
}

/** How long deleted files wait. */
export function waitingDays(settings: SettingsService): string {
  return countOf(recycleDays(settings), "day");
}

/** The sentence a message ends with once files are in the recycle folder. */
export function waitingNote(settings: SettingsService, recycledId: number | null): string {
  return recycledId === null ? "" : ` Its files wait in the recycle folder for ${waitingDays(settings)}.`;
}

/** Says why files could not go to the recycle folder; any other error goes on. */
export function notRecycled(error: unknown, back: string): Response {
  if (error instanceof RecycleError) {
    return redirectWithFlash(back, { type: "error", message: `${error.message} Nothing was deleted.` });
  }
  throw error;
}
