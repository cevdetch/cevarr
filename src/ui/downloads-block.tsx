import type { ItemDownload } from "../core/releases/wanted";
import { failureWords } from "../modules/downloads/display";
import { isLastKnown, LAST_KNOWN, silentClientNotice } from "./client-notice";
import type { ClientStates } from "./client-notice";
import { scopeWords } from "./download-subject";
import { asString, badge, countOf, escapeHtml } from "./html";
import { librarySectionHead } from "./library-views";

/** How many downloads a series page lists before it leaves the rest to the queue. */
export const SERIES_DOWNLOAD_LIMIT = 5;

/** Download clients report a share of 1; a larger number is a percentage already. */
export function downloadPercent(progress: number): number {
  return Math.min(100, Math.max(0, Math.round(progress <= 1 ? progress * 100 : progress)));
}

function progressBar({ status, progress, releaseTitle }: ItemDownload, lastKnown: boolean): string {
  if (progress <= 0 || status === "failed" || status === "completed") {
    return "";
  }
  const percent = downloadPercent(progress);
  return asString(
    <div class="downloads__progress">
      <div
        class={lastKnown ? "progress progress--stale" : "progress"}
        role="progressbar"
        aria-valuemin="0"
        aria-valuemax="100"
        aria-valuenow={String(percent)}
        aria-label={`Progress for ${escapeHtml(releaseTitle)}`}
      >
        <span class="progress__bar" style={`width:${String(percent)}%`}></span>
      </div>
      <span class="table__mono">{String(percent)}%</span>
    </div>,
  );
}

type VersionNames = ReadonlyMap<number | null, string>;

function entry(
  download: ItemDownload,
  { versionNames, ...states }: ClientStates & { readonly versionNames: VersionNames | undefined },
): string {
  const lastKnown = isLastKnown(download, states);
  const { id, status, releaseTitle, error } = download;
  const scope = scopeWords(download.scope);
  const version = versionNames?.get(download.versionId);
  return asString(
    <li class="downloads__item">
      <p class="release-name">{escapeHtml(releaseTitle)}</p>
      <p class="downloads__state">
        {badge(status, status === "completed" ? "waiting for import" : undefined)}
        {scope === null ? undefined : <span class="table__mono">{escapeHtml(scope)}</span>}
        {version === undefined ? undefined : <span>{escapeHtml(version)}</span>}
        <a
          class="button button--small downloads__link"
          href={`/queue#download-${String(id)}`}
          aria-label={`Show ${escapeHtml(releaseTitle)} in queue`}
        >
          Show in queue
        </a>
      </p>
      {progressBar(download, lastKnown)}
      {lastKnown ? <p class="downloads__reason">{LAST_KNOWN}</p> : undefined}
      {status === "failed" ? <p class="downloads__reason">{escapeHtml(failureWords(error))}</p> : undefined}
    </li>,
  );
}

export interface DownloadsBlockOptions extends ClientStates {
  readonly timezone: string;
  readonly limit?: number;
  /** What to call the version each download is for, for an item with several. */
  readonly versionNames?: VersionNames;
}

/** What an item's downloads are doing; nothing when there is nothing to say. */
export function downloadsBlock(
  downloads: readonly ItemDownload[],
  { clients, silent, timezone, limit = Number.POSITIVE_INFINITY, versionNames }: DownloadsBlockOptions,
): string {
  if (downloads.length === 0) {
    return "";
  }
  const holding = silent.filter((client) => downloads.some((download) => download.downloadClientId === client.id));
  return asString(
    <>
      {silentClientNotice(holding, timezone)}
      <article class="card">
        {librarySectionHead("Downloads", countOf(downloads.length, "download"))}
        <ul class="downloads">
          {downloads.slice(0, limit).map((download) => entry(download, { clients, silent, versionNames }))}
        </ul>
        {downloads.length > limit ? (
          <a class="button button--small downloads__all" href="/queue">
            Show all in queue
          </a>
        ) : undefined}
      </article>
    </>,
  );
}
