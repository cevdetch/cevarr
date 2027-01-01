import type { Database } from "bun:sqlite";
import type { DownloadRepository } from "../core/downloads/types";
import { isLibraryModule, itemPath, libraryFor } from "../core/libraries";
import type { LibraryRepository } from "../core/library/repository";
import { createVersionsRepository } from "../core/library/versions";
import { createReplacementRequestsRepository } from "../core/releases/replacement-requests";
import { IN_FLIGHT_STATUSES, isReplacementDownloading, loadSeries } from "../core/releases/wanted";
import { asString, badge, episodeCode, escapeHtml } from "./html";
import { librarySectionHead } from "./library-views";

export interface ReplacementNotice {
  readonly id: number;
  readonly label: string;
  readonly statusText: "Looking for another release" | "Another release is downloading";
  readonly cancelAction: string;
}

function episodeTag(
  episodeId: number | null,
  episodes: ReadonlyMap<number, { readonly seasonId: number; readonly episodeNumber: number }>,
  seasonNumbers: ReadonlyMap<number, number>,
): string | null {
  if (episodeId === null) {
    return null;
  }
  const ep = episodes.get(episodeId);
  const seasonNumber = ep === undefined ? undefined : seasonNumbers.get(ep.seasonId);
  if (ep === undefined || seasonNumber === undefined) {
    return null;
  }
  return episodeCode(seasonNumber, ep.episodeNumber);
}

/** Builds open "Get another release" notices for one item page (Rule 18). */
export function buildReplacementNotices(
  deps: { readonly db: Database; readonly library: LibraryRepository; readonly downloads: DownloadRepository },
  itemId: number,
): ReplacementNotice[] {
  const { db, library, downloads } = deps;
  const open = createReplacementRequestsRepository(db).listForItem(itemId);
  if (open.length === 0) {
    return [];
  }
  const item = library.findItemById(itemId);
  if (item === null) {
    return [];
  }
  const byEpisode = isLibraryModule(item.module) && libraryFor(item.module).wantedAs === "episodes";
  const series = byEpisode ? loadSeries(library, itemId) : null;
  const episodes = new Map(series === null ? [] : series.episodes.map((ep) => [ep.id, ep]));
  const seasonNumbers = series?.seasonNumbers ?? new Map<number, number>();
  const versions = new Map(
    createVersionsRepository(db)
      .ofItems([itemId])
      .map((v) => [v.id, v.name]),
  );
  const inFlight = downloads.listDownloadsByItem(itemId).filter((row) => IN_FLIGHT_STATUSES.has(row.status));
  const base = itemPath(item.module, itemId);

  return open.map((req) => {
    const downloading = isReplacementDownloading(inFlight, series, req);
    const ep = episodeTag(req.episodeId, episodes, seasonNumbers);
    const version = req.versionId === null ? null : (versions.get(req.versionId) ?? null);
    const parts = [ep, version].filter((part): part is string => part !== null);
    return {
      id: req.id,
      label: parts.length === 0 ? "This title" : parts.join(" · "),
      statusText: downloading ? "Another release is downloading" : "Looking for another release",
      cancelAction: `${base}/replacements/${String(req.id)}/cancel`,
    };
  });
}

/** Renders the card listing open replacement requests with an admin Cancel action (Rule 16/18). */
export function replacementNoticeCard(notices: readonly ReplacementNotice[]): string {
  if (notices.length === 0) {
    return "";
  }
  const rows = notices
    .map((notice) => {
      const downloading = notice.statusText === "Another release is downloading";
      return asString(
        <li class="rename">
          <span>
            <strong>{escapeHtml(notice.label)}</strong>{" "}
            {badge(downloading ? "downloading" : "wanted", downloading ? "Downloading" : "Looking")}
          </span>
          <span class="table__sub">{escapeHtml(notice.statusText)}</span>
          <div class="mt-2">
            <form method="post" action={notice.cancelAction} class="inline-form">
              <button type="submit" class="button button--small">
                Cancel
              </button>
            </form>
          </div>
        </li>,
      );
    })
    .join("");
  return asString(
    <article class="card">
      {librarySectionHead("Another release", `${String(notices.length)} open`)}
      <ul class="renames">{rows}</ul>
    </article>,
  );
}
