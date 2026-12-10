import { badge, emptyState, escapeAttribute, escapeHtml, frameCode } from "./html";

const FILTER_LABELS: Record<string, string> = {
  all: "All",
  monitored: "Monitored",
  missing: "Missing",
  downloading: "Downloading",
};

export function libraryFilterUrl(options: {
  readonly module: "tv" | "movies";
  readonly filter: string;
  readonly query: string | null;
  readonly offset: number;
}): string {
  const { module, filter, query, offset } = options;
  const params = new URLSearchParams({ filter, offset: String(offset) });
  if (query !== null && query !== "") {
    params.set("query", query);
  }
  return `/${module}?${params.toString()}`;
}

export function librarySectionHead(title: string, meta: string): string {
  return `<div class="section-head">
    <h2 class="card__title">${escapeHtml(title)}</h2>
    <span class="section-head__meta">${escapeHtml(meta)}</span>
  </div>`;
}

export function libraryFilterChips(
  module: "tv" | "movies",
  filter: string,
  query: string | null,
): string {
  return `<nav class="chips" aria-label="Library filters">${Object.entries(FILTER_LABELS)
    .map(
      ([value, label]) => `<a
        class="chip${value === filter ? " chip--current" : ""}"
        href="${escapeAttribute(libraryFilterUrl({ module, filter: value, query, offset: 0 }))}"
        ${value === filter ? 'aria-current="page"' : ""}
      >${escapeHtml(label)}</a>`,
    )
    .join("")}</nav>`;
}

export function libraryPagination(options: {
  readonly module: "tv" | "movies";
  readonly filter: string;
  readonly query: string | null;
  readonly offset: number;
  readonly limit: number;
  readonly total: number;
}): string {
  const { module, filter, query, offset, limit, total } = options;
  const pages = Math.max(1, Math.ceil(total / limit));
  const currentPage = Math.floor(offset / limit) + 1;
  const first = total === 0 ? 0 : offset + 1;
  const last = Math.min(offset + limit, total);
  const previous =
    currentPage > 1
      ? libraryFilterUrl({ module, filter, query, offset: Math.max(0, offset - limit) })
      : null;
  const next =
    currentPage < pages
      ? libraryFilterUrl({ module, filter, query, offset: offset + limit })
      : null;
  return `<div class="pagination">
    <span class="pagination__status">Showing ${String(first)}–${String(last)} of ${String(total)} · page ${String(currentPage)} of ${String(pages)}</span>
    <span class="pagination__links">
      ${previous === null ? "" : `<a class="button button--small" href="${escapeAttribute(previous)}">Previous</a>`}
      ${next === null ? "" : `<a class="button button--small" href="${escapeAttribute(next)}">Next</a>`}
    </span>
  </div>`;
}

export interface LibraryListPageItem {
  readonly id: number;
  readonly title: string;
  readonly year: number | null;
  readonly status: string;
  readonly monitor: boolean;
  readonly quality: string | null;
  readonly mediaFileId: number | null;
}

export interface LibraryListPageOptions {
  readonly title: string;
  readonly itemLabel: string;
  readonly itemLabelPlural: string;
  readonly module: "tv" | "movies";
  readonly filter: string;
  readonly query: string | null;
  readonly items: readonly LibraryListPageItem[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly error: string | null;
}

export function libraryListPage(options: LibraryListPageOptions): string {
  const {
    title,
    itemLabel,
    itemLabelPlural,
    module,
    filter,
    query,
    items,
    total,
    limit,
    offset,
    error,
  } = options;

  const rows = items
    .map(
      (item) => `<tr>
        <td class="table__mono">${frameCode(item.id)}</td>
        <td>
          <a href="/${module}/${String(item.id)}">${escapeHtml(item.title)}</a>
          <span class="table__sub">${item.year === null ? "Year unknown" : String(item.year)}${
            item.monitor ? "" : " · unmonitored"
          }</span>
        </td>
        <td>${badge(item.status)}</td>
        <td>${escapeHtml(item.quality ?? "—")}</td>
        <td class="table__num">
          <a href="/${module}/${String(item.id)}" class="button button--small">Open</a>
        </td>
      </tr>`,
    )
    .join("");

  const itemLabelTitle = itemLabel.charAt(0).toUpperCase() + itemLabel.slice(1);

  return `<article class="card">
    ${librarySectionHead(title, `${String(total)} ${itemLabelPlural}`)}
    ${error === null ? "" : `<p class="form__error" role="alert">${escapeHtml(error)}</p>`}
    <div class="toolbar">
      ${libraryFilterChips(module, filter, query)}
      <form method="get" action="/${module}" class="form" role="search">
        <div class="form__field">
          <label class="visually-hidden" for="${module}-query">Search ${itemLabelPlural}</label>
          <input
            id="${module}-query"
            name="query"
            class="form__control"
            type="search"
            value="${escapeAttribute(query ?? "")}"
            placeholder="Search ${itemLabelPlural}"
            autocomplete="off"
          />
          <input name="filter" value="${escapeAttribute(filter)}" type="hidden" />
        </div>
        <button type="submit" class="button button--small">Search</button>
      </form>
      <div class="toolbar__actions">
        <a class="button button--primary" href="/${module}/add">Add a ${itemLabel}</a>
      </div>
    </div>
    ${
      rows === ""
        ? emptyState({
            title:
              query !== null && query.trim() !== ""
                ? `No ${itemLabelPlural} match`
                : `No ${itemLabelPlural} yet`,
            description:
              query !== null && query.trim() !== ""
                ? `Nothing in ${itemLabelPlural} matches "${query.trim()}".`
                : `Add a ${itemLabel} and Cevarr will track ${itemLabelPlural} against your indexers.`,
            action: { href: `/${module}/add`, label: `Add a ${itemLabel}` },
          })
        : `<div class="table-wrap">
            <table class="table">
              <thead>
                <tr>
                  <th>Frame</th>
                  <th>${itemLabelTitle}</th>
                  <th>Status</th>
                  <th>Quality</th>
                  <th class="table__num">Detail</th>
                </tr>
              </thead>
              <tbody>${rows}</tbody>
            </table>
          </div>`
    }
    ${libraryPagination({ module, filter, query, offset, limit, total })}
  </article>`;
}

export function libraryAddPage(module: "tv" | "movies", tmdbApiKeyMasked: string): string {
  const itemLabel = module === "tv" ? "series" : "film";
  const itemLabelTitle = itemLabel.charAt(0).toUpperCase() + itemLabel.slice(1);
  return `<article class="card">
    ${librarySectionHead(`Add ${itemLabelTitle}`, `Acquire / ${module === "tv" ? "TV" : "Movies"}`)}
    <p class="text-muted">
      Search TMDB for a ${itemLabel}. You choose the root folder, quality profile and${
        module === "tv" ? " seasons" : ""
      } on the next step before anything is written to disk.
    </p>
    <form method="get" action="/${module}/add" class="form form--wide mt-4" role="search">
      <div class="form__field">
        <label class="form__label" for="query">${itemLabelTitle} name</label>
        <input
          id="query"
          name="query"
          class="form__control"
          type="search"
          required
          autofocus
          autocomplete="off"
          placeholder="e.g. ${module === "tv" ? "Breaking Bad" : "The Matrix"}"
        />
        <p class="form__hint">Search is sent to TMDB only. Cevarr stores matches after you add them.</p>
      </div>
      <div class="form__actions">
        <button type="submit" class="button button--primary">Search TMDB</button>
      </div>
    </form>
    <p class="form__hint mt-4">
      TMDB key: <span class="mono">${escapeHtml(tmdbApiKeyMasked === "" ? "not configured" : tmdbApiKeyMasked)}</span>
      · <a href="/settings?section=metadata">Configure metadata</a>
    </p>
  </article>`;
}

export function libraryAddErrorPage(module: "tv" | "movies", message: string): string {
  const itemLabel = module === "tv" ? "series" : "film";
  return `<article class="card">
    ${librarySectionHead(`Add ${itemLabel}`, `Acquire / ${module === "tv" ? "TV" : "Movies"}`)}
    <p class="form__error" role="alert">${escapeHtml(message)}</p>
    <div class="form__actions">
      <a href="/${module}/add" class="button button--primary">Try another search</a>
      <a href="/${module}" class="button button--ghost">Back to ${module === "tv" ? "TV" : "movies"}</a>
    </div>
  </article>`;
}

export function libraryNotFoundCard(module: "tv" | "movies", itemId: number): string {
  const itemLabel = module === "tv" ? "Series" : "Movie";
  const backLabel = module === "tv" ? "Back to TV" : "Back to movies";
  return `<article class="card">
    <p class="error-code">404</p>
    <h2 class="card__title">${itemLabel} not found</h2>
    <p class="text-muted">Frame ${frameCode(itemId)} is not in the library.</p>
    <a href="/${module}" class="button button--primary">${backLabel}</a>
  </article>`;
}
