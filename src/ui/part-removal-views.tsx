import { libraryFor } from "../core/libraries";
import type { PartRemovalPlan, PlannedDownload, PlannedFile } from "../core/library/part-removal-plan";
import { asString, countOf, escapeHtml, formatBytes } from "./html";
import { librarySectionHead } from "./library-views";
import { OWN_VERSION_NAME } from "./versions-card";

export interface PartRemovalPageOptions {
  readonly plan: PartRemovalPlan;
  readonly action: string;
  readonly backHref: string;
  readonly notice: string | null;
}

function scopeInputs(plan: PartRemovalPlan): string {
  if (plan.scope.kind === "season") {
    return asString(<input type="hidden" name="season" value={String(plan.scope.seasonId)} />);
  }
  if (plan.scope.kind === "episode") {
    return asString(<input type="hidden" name="episode" value={String(plan.scope.episodeId)} />);
  }
  return "";
}

function fileRow(file: PlannedFile, checked: boolean): string {
  const details = [
    file.quality ?? "Quality unknown",
    formatBytes(file.size),
    ...(file.exists ? [] : ["not on disk"]),
  ].join(" · ");
  const title = file.episodeLabel === "" ? file.relativePath : `${file.episodeLabel} — ${file.relativePath}`;
  const inputId = `remove-file-${String(file.id)}`;
  const detailsId = `${inputId}-details`;
  return asString(
    <li class="rename">
      <div class="checkbox">
        <input
          id={inputId}
          type="checkbox"
          name="file"
          value={String(file.id)}
          checked={checked ? true : undefined}
          aria-describedby={detailsId}
        />
        <span>
          <strong>
            <label for={inputId}>{escapeHtml(title)}</label>
          </strong>
          <span id={detailsId} class="table__sub">
            {escapeHtml(details)}
          </span>
        </span>
      </div>
    </li>,
  );
}

function fileGroups(plan: PartRemovalPlan): string {
  const selectedIds = new Set(plan.files.map(({ id }) => id));
  const hasVersions = plan.availableFiles.some((file) => file.versionName !== null);
  const groups = Map.groupBy(plan.availableFiles, (file) => file.versionName ?? OWN_VERSION_NAME);
  return [...groups]
    .map(([name, files]) =>
      asString(
        <section class="rename-group">
          {hasVersions ? <h3 class="rename-title">{escapeHtml(name)}</h3> : undefined}
          <ul class="renames">{files.map((file) => fileRow(file, selectedIds.has(file.id))).join("")}</ul>
        </section>,
      ),
    )
    .join("");
}

function downloadActionLabel(download: PlannedDownload): string {
  if (download.action === "cancel") {
    return "Cancel";
  }
  return download.action === "remove" ? "Remove" : "Keep";
}

function downloadRow(download: PlannedDownload): string {
  const held = download.heldItems.length === 0 ? "" : ` Still holds: ${download.heldItems.join(", ")}.`;
  const clientOff =
    !download.clientEnabled && download.action !== "keep"
      ? ` ${download.clientName} is turned off, so this torrent will stay in the client.`
      : "";
  return asString(
    <li class="rename">
      <span class="rename__file">
        <strong>{downloadActionLabel(download)}:</strong> {escapeHtml(download.releaseTitle)}
      </span>
      <span class="rename__reason">{escapeHtml(`${download.reason}${held}${clientOff}`)}</span>
    </li>,
  );
}

export function torrentsCard(
  plan: Pick<PartRemovalPlan, "after" | "deleteNow" | "downloadsToRemove" | "downloadsToKeep">,
): string {
  if (plan.after === "replace" && !plan.deleteNow) {
    return asString(
      <article class="card">
        {librarySectionHead("Torrents", "Kept for now")}
        <p class="form__hint">
          Existing files and torrents stay until the replacement is imported. Old torrents are removed once no kept
          library file comes from them.
        </p>
      </article>,
    );
  }
  const all = [...plan.downloadsToRemove, ...plan.downloadsToKeep];
  if (all.length === 0) {
    return asString(
      <article class="card">
        {librarySectionHead("Torrents", "None")}
        <p class="form__hint">No torrent managed by Cevarr is tied to the ticked files.</p>
      </article>,
    );
  }
  return asString(
    <article class="card">
      {librarySectionHead("Torrents", countOf(all.length, "torrent"))}
      <ul class="renames">{all.map((row) => downloadRow(row)).join("")}</ul>
    </article>,
  );
}

export function recycleLine(days: number): string {
  return days === 0
    ? "The recycle folder is turned off, so these files are deleted for good."
    : `Deleted files wait in the recycle folder for ${countOf(days, "day")} and can be put back (the torrent does not come back).`;
}

function unmonitorSummary(plan: PartRemovalPlan): string {
  const { wantedAs, noun } = libraryFor(plan.module);
  if (wantedAs === "item") {
    if (!plan.unmonitorItem) {
      return "Do not get it again: nothing is unmonitored because no file is ticked.";
    }
    if (plan.versionsToUnmonitor.length > 0) {
      const names = plan.versionsToUnmonitor.map(({ name }) => name).join(", ");
      const versionWord = plan.versionsToUnmonitor.length === 1 ? "its other version" : "its other versions";
      return `Do not get it again: switches off this ${noun} and ${versionWord} (${names}), and cancels any running download.`;
    }
    return `Do not get it again: switches off this ${noun} and cancels any running download.`;
  }
  const episodes = plan.episodesToUnmonitor.length;
  const seasons = plan.seasonsToUnmonitor.length;
  if (seasons > 0) {
    return `Do not get it again: switches off ${countOf(seasons, "season")} and ${countOf(episodes, "episode")}, and cancels any running download that covers only them.`;
  }
  return episodes === 0
    ? "Do not get it again: nothing is unmonitored because no episode is left without a kept file."
    : `Do not get it again: switches off ${countOf(episodes, "episode")} and cancels any running download that covers only them.`;
}

function replaceSummary(plan: PartRemovalPlan): string {
  const base =
    plan.after === "replace" && plan.deleteNow
      ? "Get another release: blocks the current release, deletes the ticked files now, and looks for a different one."
      : "Get another release: blocks the current release and looks for a different one. The files stay until it is imported.";
  const turnsOn = plan.monitorItem || plan.episodesToMonitor.length > 0 || plan.versionsToMonitor.length > 0;
  return turnsOn ? `${base} Monitoring is currently off and will be switched on so it can be searched for.` : base;
}

function thenFieldset(plan: PartRemovalPlan): string {
  return asString(
    <fieldset class="form__field mt-4">
      <legend class="form__label">Then</legend>
      <label class="checkbox" for="remove-after-stop">
        <input
          id="remove-after-stop"
          type="radio"
          name="after"
          value="stop"
          checked={plan.after === "stop" ? true : undefined}
        />
        <span>{escapeHtml(unmonitorSummary(plan))}</span>
      </label>
      <label class="checkbox mt-3" for="remove-after-replace">
        <input
          id="remove-after-replace"
          type="radio"
          name="after"
          value="replace"
          checked={plan.after === "replace" ? true : undefined}
        />
        <span>{escapeHtml(replaceSummary(plan))}</span>
      </label>
      <label class="checkbox mt-2" for="remove-delete-now">
        <input
          id="remove-delete-now"
          type="checkbox"
          name="deleteNow"
          value="true"
          checked={plan.after === "replace" && plan.deleteNow ? true : undefined}
        />
        <span>
          Delete the current files now (when getting another release, otherwise they stay until it is imported).
        </span>
      </label>
    </fieldset>,
  );
}

/** Page for deleting part of a title's files and choosing what happens next. */
export function partRemovalPage(options: PartRemovalPageOptions): string {
  const { plan, action, backHref, notice } = options;
  const fileCount = countOf(plan.files.length, "file");
  const total = formatBytes(plan.totalBytes);
  const submitLabel = plan.after === "replace" ? "Get another release" : `Delete ${fileCount}`;
  return asString(
    <>
      <form method="post" action={action} class="form form--wide">
        <article class="card">
          {librarySectionHead("Delete files", `${fileCount} · ${total}`, { repeatsPageTitle: true })}
          {notice === null ? undefined : (
            <p class="form__error" role="alert">
              {escapeHtml(notice)}
            </p>
          )}
          <p class="form__hint">{escapeHtml(recycleLine(plan.recycleDays))}</p>
          <input type="hidden" name="signature" value={plan.signature} />
          {scopeInputs(plan)}
          {plan.availableFiles.length === 0 ? (
            <p>There are no files left here to delete.</p>
          ) : (
            <>
              <fieldset class="form__field mt-4">
                <legend class="form__label">Files</legend>
                {fileGroups(plan)}
              </fieldset>
              {thenFieldset(plan)}
            </>
          )}
          <div class="form__actions mt-4">
            {plan.files.length === 0 ? undefined : (
              <button type="submit" name="intent" value="confirm" class="button button--danger">
                {submitLabel}
              </button>
            )}
            {plan.availableFiles.length === 0 ? undefined : (
              <button type="submit" name="intent" value="preview" class="button">
                Update plan
              </button>
            )}
            <a href={escapeHtml(backHref)} class="button button--ghost">
              Cancel
            </a>
          </div>
        </article>
        {torrentsCard(plan)}
      </form>
    </>,
  );
}
