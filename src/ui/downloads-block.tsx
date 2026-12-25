import type { DownloadScope, ItemDownload } from "../core/releases/wanted";
import { failureWords } from "../modules/downloads/display";
import { asString, badge, countOf, episodeCode, escapeHtml } from "./html";
import { librarySectionHead } from "./library-views";

/** How many downloads a series page lists before it leaves the rest to the queue. */
export const SERIES_DOWNLOAD_LIMIT = 5;

/** Which part of a series a download is for. */
function scopeWords(scope: DownloadScope): string | null {
  if (scope.kind === "series") {
    return "Whole series";
  }
  if (scope.kind === "season") {
    return scope.season === 0 ? "Specials" : `Season ${String(scope.season)}`;
  }
  if (scope.kind !== "episodes") {
    return null;
  }
  const codes = scope.episodes.map(({ season, episode }) => episodeCode(season, episode));
  return codes.length > 3 ? `${codes[0] ?? ""} to ${codes.at(-1) ?? ""}` : codes.join(", ");
}

function progressBar({ status, progress, releaseTitle }: ItemDownload): string {
  if (progress <= 0 || status === "failed" || status === "completed") {
    return "";
  }
  const percent = Math.min(100, Math.round(progress <= 1 ? progress * 100 : progress));
  return asString(
    <div class="downloads__progress">
      <div
        class="progress"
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

function entry(download: ItemDownload): string {
  const { id, status, releaseTitle, error } = download;
  const scope = scopeWords(download.scope);
  return asString(
    <li class="downloads__item">
      <p class="release-name">{escapeHtml(releaseTitle)}</p>
      <p class="downloads__state">
        {badge(status, status === "completed" ? "waiting for import" : undefined)}
        {scope === null ? undefined : <span class="table__mono">{escapeHtml(scope)}</span>}
        <a
          class="button button--small downloads__link"
          href={`/queue#download-${String(id)}`}
          aria-label={`Show ${escapeHtml(releaseTitle)} in queue`}
        >
          Show in queue
        </a>
      </p>
      {progressBar(download)}
      {status === "failed" ? (
        <p class="downloads__reason">{escapeHtml(failureWords(error))}</p>
      ) : undefined}
    </li>,
  );
}

/** What an item's downloads are doing; nothing when there is nothing to say. */
export function downloadsBlock(
  downloads: readonly ItemDownload[],
  limit: number = Number.POSITIVE_INFINITY,
): string {
  if (downloads.length === 0) {
    return "";
  }
  return asString(
    <article class="card">
      {librarySectionHead("Downloads", countOf(downloads.length, "download"))}
      <ul class="downloads">{downloads.slice(0, limit).map((download) => entry(download))}</ul>
      {downloads.length > limit ? (
        <a class="button button--small downloads__all" href="/queue">
          Show all in queue
        </a>
      ) : undefined}
    </article>,
  );
}
