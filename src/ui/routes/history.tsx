import type { Database } from "bun:sqlite";
import type { Logger } from "../../core/logging";
import { createDownloadRepository } from "../../core/downloads/repository";
import { createLibraryRepository } from "../../core/library/repository";
import { asString, badge, countOf, escapeHtml, formatDateTime, moduleHref } from "../html";
import { eventLabel, historyDetails } from "../history-details";

export interface HistoryPageOptions {
  readonly db: Database;
  readonly logger: Logger;
  readonly timezone: () => string;
  readonly searchParams: URLSearchParams;
}

export function historyPage(options: HistoryPageOptions): {
  readonly body: string;
  readonly title: string;
  readonly active: string;
  readonly subtitle: string;
} {
  const { db, logger, timezone, searchParams } = options;
  const itemIdRaw = searchParams.get("itemId");
  const itemId =
    itemIdRaw === null || itemIdRaw.trim() === "" || Number.isNaN(Number(itemIdRaw))
      ? undefined
      : Number(itemIdRaw);
  const titleQuery = (searchParams.get("title") ?? "").trim();
  const limitRaw = searchParams.get("limit");
  const limit = limitRaw === null ? 50 : Math.max(1, Math.min(200, Number(limitRaw) || 50));
  const offsetRaw = searchParams.get("offset");
  const offset = offsetRaw === null ? 0 : Math.max(0, Number(offsetRaw) || 0);

  const downloads = createDownloadRepository(db);
  const library = createLibraryRepository(db);
  const filters = { itemId, titleQuery: titleQuery === "" ? undefined : titleQuery };
  const total = downloads.countHistory(filters);
  const unfilteredTotal = downloads.countHistory();
  const history = downloads.listHistory({ ...filters, limit, offset });
  const clientNames: Record<string, string> = {};
  for (const download of downloads.listDownloads({ itemId })) {
    const client = downloads.findDownloadClient(download.downloadClientId);
    if (client !== null) {
      clientNames[download.clientId] = client.name;
    }
  }

  const rows = history
    .map((event) => {
      const item = event.itemId === null ? null : library.findItemById(event.itemId);
      const href = item === null ? null : moduleHref(item.module, item.id);
      let title: string;
      if (item === null) {
        title = event.itemId === null ? "—" : `Item ${String(event.itemId)}`;
      } else {
        ({ title } = item);
      }
      const details = historyDetails(event, title, clientNames);
      return asString(
        <tr>
          <td class="nowrap">{escapeHtml(formatDateTime(event.createdAt, timezone()))}</td>
          <td>{badge(event.eventType, eventLabel(event.eventType))}</td>
          <td>{href === null ? escapeHtml(title) : <a href={href}>{escapeHtml(title)}</a>}</td>
          <td class="table__mono">
            <div class="table__long">{escapeHtml(details === "" ? "—" : details)}</div>
          </td>
        </tr>,
      );
    })
    .join("");

  const pages = Math.max(1, Math.ceil(total / limit));
  const currentPage = Math.min(pages, Math.floor(offset / limit) + 1);
  const first = total === 0 ? 0 : Math.min(offset, total - 1) + 1;
  const last = Math.min(offset + history.length, total);

  const query = (nextOffset: number): string => {
    const params = new URLSearchParams({
      limit: String(limit),
      offset: String(nextOffset),
    });
    if (itemId !== undefined) {
      params.set("itemId", String(itemId));
    }
    if (titleQuery !== "") {
      params.set("title", titleQuery);
    }
    return `/history?${params.toString()}`;
  };

  const body = asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title visually-hidden">History</h2>
        <span class="section-head__meta">{countOf(total, "event")}</span>
      </div>
      <form method="get" action="/history" class="toolbar">
        <div class="form">
          <div class="form__field">
            <label class="form__label" for="history-title">
              Title
            </label>
            <input
              id="history-title"
              name="title"
              type="text"
              class="form__control"
              value={titleQuery}
              placeholder="Part of a title, e.g. Breaking"
              autocomplete="off"
            />
          </div>
          <div class="form__field">
            <label class="form__label" for="history-item-id">
              Item ID
            </label>
            <input
              id="history-item-id"
              name="itemId"
              type="number"
              min="1"
              class="form__control"
              value={itemIdRaw ?? ""}
            />
          </div>
        </div>
        <div class="toolbar__actions">
          <button type="submit" class="button">
            Filter
          </button>
          <a href="/history" class="button button--ghost">
            Reset
          </a>
        </div>
      </form>
      <p class="form__hint">Title and Item ID filters combine (both must match).</p>
      <div class="table-wrap">
        <table class="table mt-4">
          <thead>
            <tr>
              <th>When</th>
              <th>Event</th>
              <th>Item</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colspan="4" class="text-muted">
                  {unfilteredTotal > 0 ? (
                    <span>
                      No events match your filters.{" "}
                      <a href="/history" class="button button--small button--ghost">
                        Show all {countOf(unfilteredTotal, "event")}
                      </a>
                    </span>
                  ) : (
                    "No history events recorded."
                  )}
                </td>
              </tr>
            ) : (
              rows
            )}
          </tbody>
        </table>
      </div>
      <div class="pagination">
        <span class="pagination__status">
          Showing {String(first)}–{String(last)} of {String(total)} · page {String(currentPage)} of{" "}
          {String(pages)}
        </span>
        <span class="pagination__links">
          {offset > 0 ? (
            <a class="button button--small" href={escapeHtml(query(Math.max(0, offset - limit)))}>
              Previous
            </a>
          ) : undefined}
          {offset + history.length < total ? (
            <a class="button button--small" href={escapeHtml(query(offset + limit))}>
              Next
            </a>
          ) : undefined}
        </span>
      </div>
    </article>,
  );

  logger.info("history page rendered", { count: history.length, offset, limit });

  return {
    body,
    title: "History",
    active: "/history",
    subtitle: "Everything Cevarr has done",
  };
}
