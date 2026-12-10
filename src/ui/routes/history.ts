import type { Database } from "bun:sqlite";
import type { Logger } from "../../core/logging";
import { createDownloadRepository } from "../../core/downloads/repository";
import { createLibraryRepository } from "../../core/library/repository";
import { escapeHtml, formatDateTime, moduleHref } from "../html";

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
  const limitRaw = searchParams.get("limit");
  const limit = limitRaw === null ? 50 : Math.max(1, Math.min(200, Number(limitRaw) || 50));
  const offsetRaw = searchParams.get("offset");
  const offset = offsetRaw === null ? 0 : Math.max(0, Number(offsetRaw) || 0);

  const downloads = createDownloadRepository(db);
  const library = createLibraryRepository(db);
  const history = downloads.listHistory({ itemId, limit, offset });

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
      const details = Object.entries(event.data)
        .filter(([key]) => key !== "title")
        .slice(0, 3)
        .map(
          ([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`,
        )
        .join(" · ");
      return `<tr>
        <td>${escapeHtml(formatDateTime(event.createdAt, timezone()))}</td>
        <td><span class="badge">${escapeHtml(event.eventType)}</span></td>
        <td>${
          href === null
            ? escapeHtml(title)
            : `<a href="${escapeHtml(href)}">${escapeHtml(title)}</a>`
        }</td>
        <td class="table__mono">${escapeHtml(details === "" ? "—" : details)}</td>
      </tr>`;
    })
    .join("");

  const query = (nextOffset: number): string =>
    `/history?limit=${String(limit)}&offset=${String(nextOffset)}${itemId === undefined ? "" : `&itemId=${String(itemId)}`}`;

  const body = `<article class="card">
    <div class="section-head">
      <h2 class="card__title">History</h2>
      <span class="section-head__meta">${String(history.length)} events</span>
    </div>
    <form method="get" action="/history" class="toolbar">
      <div class="form">
        <div class="form__field">
          <label class="form__label" for="history-item-id">Item ID</label>
          <input
            id="history-item-id"
            name="itemId"
            type="number"
            min="1"
            class="form__control"
            value="${escapeHtml(itemIdRaw ?? "")}"
          />
        </div>
      </div>
      <div class="toolbar__actions">
        <button type="submit" class="button">Filter</button>
        <a href="/history" class="button button--ghost">Reset</a>
      </div>
    </form>
    <div class="table-wrap">
      <table class="table mt-4">
        <thead><tr><th>When</th><th>Event</th><th>Item</th><th>Details</th></tr></thead>
        <tbody>${rows.length === 0 ? `<tr><td colspan="4" class="text-muted">No history events recorded.</td></tr>` : rows}</tbody>
      </table>
    </div>
    <div class="pagination">
      <span>Showing ${String(history.length)} events from offset ${String(offset)}</span>
      <span class="pagination__links">
        ${offset > 0 ? `<a class="button button--small" href="${query(Math.max(0, offset - limit))}">Newer</a>` : ""}
        ${history.length === limit ? `<a class="button button--small" href="${query(offset + limit)}">Older</a>` : ""}
      </span>
    </div>
  </article>`;

  logger.info("history page rendered", { count: history.length, offset, limit });

  return {
    body,
    title: "History",
    active: "/history",
    subtitle: "Everything Cevarr has done",
  };
}
