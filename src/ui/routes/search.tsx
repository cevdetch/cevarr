import type { ListedItem } from "../../core/library/listing";
import { asString, badge, countOf, emptyState, escapeHtml, moduleHref } from "../html";
import { itemPath, LIBRARY_MODULES, libraryFor } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import { posterHref } from "../../core/metadata/posters";
import { pictured, pictureShape } from "../poster";

export interface SearchPageOptions {
  readonly query: string;
  readonly results: readonly ListedItem[];
}

/** Films and series have a poster from TMDB; albums and books a cover at their own address. */
function smallPicture(module: LibraryModule, item: ListedItem): string | null {
  return libraryFor(module).media === "video"
    ? posterHref(item.posterPath, "w92")
    : `${itemPath(module, item.id)}/cover`;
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
        <p class="form__hint">Enter at least two characters. Search matches titles in every library.</p>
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
      description: "Type a title above to search the whole library.",
    })}`;
  }

  if (results.length === 0) {
    return `${form}${emptyState({
      title: "No matches",
      description: `Nothing in the library matches "${query.trim()}".`,
      action: { href: "/movies/add", label: "Add a movie" },
    })}`;
  }

  const groups = LIBRARY_MODULES.map((module) => {
    const items = results.filter((item) => item.module === module);
    if (items.length === 0) {
      return "";
    }
    return asString(
      <section class="card" aria-labelledby={`search-${module}`}>
        <div class="section-head">
          <h2 class="card__title" id={`search-${module}`}>
            {libraryFor(module).longLabel}
          </h2>
          <span class="section-head__meta">{countOf(items.length, "match", "matches")}</span>
        </div>
        <div class="table-wrap">
          <table class="table">
            <thead>
              <tr>
                <th>Title</th>
                <th>Year</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) =>
                asString(
                  <tr>
                    <td data-label="">
                      {pictured(
                        smallPicture(module, item),
                        asString(<a href={moduleHref(item.module, item.id) ?? "/"}>{escapeHtml(item.title)}</a>),
                        pictureShape(module),
                      )}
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
  }).join("");

  return asString(
    <>
      {form}
      <p class="section-head__meta">
        {countOf(results.length, "match", "matches")} for "{escapeHtml(query.trim())}"
      </p>
      {groups}
    </>,
  );
}
