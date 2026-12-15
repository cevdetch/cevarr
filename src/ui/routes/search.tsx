import type { ItemSummary } from "../../core/library/repository";
import { asString, badge, emptyState, escapeHtml, frameCode, moduleHref } from "../html";

export interface SearchPageOptions {
  readonly query: string;
  readonly results: readonly ItemSummary[];
}

export function searchPage(options: SearchPageOptions): string {
  const { query, results } = options;
  const form = asString(
    <form class="form form--wide" method="get" action="/search" role="search">
      <div class="form__field">
        <label class="form__label" for="search-query">
          Search the library
        </label>
        <input
          id="search-query"
          name="q"
          type="search"
          class="form__control"
          value={query}
          placeholder="Title, e.g. The Bear"
          autofocus
          autocomplete="off"
        />
        <p class="form__hint">
          Enter at least two characters. Search matches titles in both modules.
        </p>
      </div>
      <div class="form__actions">
        <button class="button button--primary" type="submit">
          Search
        </button>
      </div>
    </form>,
  );

  if (query.trim().length < 2) {
    return `${form}${emptyState({
      title: "Start with a title",
      description: "Type a show or film name above to search the whole library.",
    })}`;
  }

  if (results.length === 0) {
    return `${form}${emptyState({
      title: "No matches",
      description: `Nothing in the library matches "${query.trim()}".`,
      action: { href: "/tv/add", label: "Add a series" },
    })}`;
  }

  const groups = ["tv", "movies"]
    .map((module) => {
      const items = results.filter((item) => item.module === module);
      if (items.length === 0) {
        return "";
      }
      return asString(
        <section class="card" aria-labelledby={`search-${module}`}>
          <div class="section-head">
            <h2 class="card__title" id={`search-${module}`}>
              {module === "tv" ? "TV" : "Movies"}
            </h2>
            <span class="section-head__meta">{String(items.length)} matches</span>
          </div>
          <div class="table-wrap">
            <table class="table">
              <thead>
                <tr>
                  <th>Frame</th>
                  <th>Title</th>
                  <th>Year</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) =>
                  asString(
                    <tr>
                      <td class="table__mono">{frameCode(item.id)}</td>
                      <td>
                        <a href={moduleHref(item.module, item.id) ?? "/"}>
                          {escapeHtml(item.title)}
                        </a>
                      </td>
                      <td>{item.year === null ? "—" : String(item.year)}</td>
                      <td>{badge(item.status)}</td>
                    </tr>,
                  ),
                )}
              </tbody>
            </table>
          </div>
        </section>,
      );
    })
    .join("");

  return asString(
    <>
      {form}
      <p class="section-head__meta">
        {String(results.length)} matches for "{escapeHtml(query.trim())}"
      </p>
      {groups}
    </>,
  );
}
