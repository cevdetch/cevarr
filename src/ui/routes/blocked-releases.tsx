import type { Database } from "bun:sqlite";
import { createLibraryRepository } from "../../core/library/repository";
import { createReleasesRepository } from "../../core/releases/repository";
import { asString, escapeHtml, formatDateTime, itemOrEpisodeHref } from "../html";

const PER_PAGE = 50;
const SECTION_PATH = "/settings?section=blocklist";

/** The address of a page of the blocked releases. */
export function blockedReleasesPath(page: number): string {
  return page > 1 ? `${SECTION_PATH}&page=${String(page)}` : SECTION_PATH;
}

function titleCell(
  library: ReturnType<typeof createLibraryRepository>,
  itemId: number | null,
): string {
  const item = itemId === null ? null : library.findItemById(itemId);
  if (item === null) {
    return "—";
  }
  const href = itemOrEpisodeHref(library, { module: item.module, itemId: item.id }, null);
  return href === null
    ? escapeHtml(item.title)
    : asString(<a href={href}>{escapeHtml(item.title)}</a>);
}

function pageLinks(current: number, pages: number, total: number): string {
  if (pages <= 1) {
    return "";
  }
  return asString(
    <div class="pagination">
      <span class="pagination__status">
        {String(total)} blocked releases · page {String(current)} of {String(pages)}
      </span>
      <span class="pagination__links">
        {current > 1 ? (
          <a class="button button--small" href={escapeHtml(blockedReleasesPath(current - 1))}>
            Previous
          </a>
        ) : undefined}
        {current < pages ? (
          <a class="button button--small" href={escapeHtml(blockedReleasesPath(current + 1))}>
            Next
          </a>
        ) : undefined}
      </span>
    </div>,
  );
}

/** The blocked releases, newest first, each with a button that unblocks it. */
export function blockedReleasesTable(db: Database, timezone: string, page: number): string {
  const library = createLibraryRepository(db);
  const entries = createReleasesRepository(db).listBlocklist();
  if (entries.length === 0) {
    return asString(<p class="text-muted mt-4">No blocked releases.</p>);
  }
  const pages = Math.ceil(entries.length / PER_PAGE);
  const current = Number.isInteger(page) ? Math.min(Math.max(page, 1), pages) : 1;
  const rows = entries
    .slice((current - 1) * PER_PAGE, current * PER_PAGE)
    .map((entry) =>
      asString(
        <tr>
          <td>
            <div class="table__long">{escapeHtml(entry.release_title)}</div>
          </td>
          <td>{titleCell(library, entry.item_id)}</td>
          <td>{escapeHtml(entry.reason)}</td>
          <td class="table__mono">{escapeHtml(formatDateTime(entry.created_at, timezone))}</td>
          <td class="table__actions">
            <form method="post" action={`/settings/blocklist/${String(entry.id)}/remove`}>
              <input type="hidden" name="page" value={String(current)} />
              <button
                type="submit"
                class="button button--small"
                aria-label={`Unblock ${escapeHtml(entry.release_title)}`}
              >
                Unblock
              </button>
            </form>
          </td>
        </tr>,
      ),
    )
    .join("");
  return asString(
    <>
      <div class="table-wrap table-wrap--cards">
        <table class="table mt-4">
          <thead>
            <tr>
              <th>Release</th>
              <th>Title</th>
              <th>Reason</th>
              <th>Date</th>
              <th></th>
            </tr>
          </thead>
          <tbody>{rows}</tbody>
        </table>
      </div>
      {pageLinks(current, pages, entries.length)}
    </>,
  );
}
