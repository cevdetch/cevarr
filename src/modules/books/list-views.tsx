import type { BookFormat } from "../../core/books/repository";
import { libraryFilter } from "../../core/library/listing";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { LibraryFilter } from "../../core/library/listing";
import type { ItemStatus } from "../../core/releases/wanted";
import { asString, countOf, cx, emptyState, escapeHtml } from "../../ui/html";
import { FILTER_LABELS, librarySectionHead, selectBox, selectionButtons } from "../../ui/library-views";
import { frames } from "../../ui/frames";
import { pictured } from "../../ui/poster";
import { viewSwitch } from "../../ui/list-view";
import type { ListView } from "../../ui/list-view";
import { bookTabs, coverSrc, formatBadge, FORMATS, languageLabel } from "./views";

export interface FormatState {
  readonly status: ItemStatus;
  readonly failed: boolean;
}

export interface ListedBook {
  readonly id: number;
  readonly title: string;
  readonly author: string;
  readonly authorId: number;
  readonly series: string;
  readonly language: string;
  readonly coverId: number | null;
  readonly formats: Readonly<Record<BookFormat, FormatState | null>>;
}

export interface ListAddress {
  readonly format: BookFormat | null;
  readonly filter: LibraryFilter;
  readonly query: string;
}

export interface BooksListOptions extends ListAddress {
  readonly books: readonly ListedBook[];
  readonly total: number;
  readonly librarySize: number;
  readonly offset: number;
  readonly limit: number;
  readonly view: ListView;
  readonly selected?: readonly string[];
}

function booksHref({ format, filter, query }: ListAddress, offset = 0): string {
  const params = new URLSearchParams();
  if (format !== null) {
    params.set("format", format);
  }
  if (filter !== "all") {
    params.set("filter", filter);
  }
  if (query !== "") {
    params.set("query", query);
  }
  if (offset > 0) {
    params.set("offset", String(offset));
  }
  return params.size === 0 ? "/books" : `/books?${params.toString()}`;
}

function chips(
  label: string,
  entries: readonly { readonly label: string; readonly href: string; readonly current: boolean }[],
): string {
  return asString(
    <nav class="chips mb-4" aria-label={label}>
      {entries.map((entry) =>
        asString(
          <a
            class={cx("chip", entry.current && "chip--current")}
            href={escapeHtml(entry.href)}
            aria-current={entry.current ? "true" : undefined}
          >
            {entry.label}
          </a>,
        ),
      )}
    </nav>,
  );
}

function filters(address: ListAddress): string {
  const formats: readonly (readonly [BookFormat | null, string])[] = [
    [null, "All formats"],
    ["ebook", "Ebooks"],
    ["audiobook", "Audiobooks"],
  ];
  const states = Object.entries(FILTER_LABELS).map(([filter, label]) => [libraryFilter(filter), label] as const);
  return [
    chips(
      "Format",
      formats.map(([format, label]) => ({
        label,
        href: booksHref({ ...address, format }),
        current: format === address.format,
      })),
    ),
    chips(
      "Filter",
      states.map(([filter, label]) => ({
        label,
        href: booksHref({ ...address, filter }),
        current: filter === address.filter,
      })),
    ),
  ].join("");
}

function searchForm({ format, filter, query }: ListAddress): string {
  return asString(
    <form method="get" action="/books" class="form form--inline" role="search">
      <div class="form__field">
        <label class="visually-hidden" for="query">
          Search books
        </label>
        <input
          id="query"
          name="query"
          type="search"
          class="form__control"
          placeholder="Title, author or series"
          value={escapeHtml(query)}
        />
      </div>
      {format === null ? undefined : <input type="hidden" name="format" value={format} />}
      {filter === "all" ? undefined : <input type="hidden" name="filter" value={filter} />}
      <button type="submit" class="button button--small">
        Search
      </button>
    </form>,
  );
}

function row(book: ListedBook, checked: boolean): string {
  const href = `/books/${String(book.id)}`;
  return asString(
    <tr>
      <td class="table__num">{selectBox({ id: book.id, title: book.title }, checked)}</td>
      <td class="table__title">
        {pictured(
          coverSrc(book.coverId),
          asString(
            <>
              <a class="table__primary" href={href}>
                {escapeHtml(book.title)}
              </a>
              {book.series === "" ? undefined : <span class="table__sub">{escapeHtml(book.series)}</span>}
            </>,
          ),
        )}
      </td>
      <td data-label="Author">
        <a href={`/books/authors/${String(book.authorId)}`}>{escapeHtml(book.author)}</a>
      </td>
      <td data-label="Language">{escapeHtml(languageLabel(book.language))}</td>
      <td data-label="Ebook">{formatBadge(book.formats.ebook)}</td>
      <td data-label="Audiobook">{formatBadge(book.formats.audiobook)}</td>
    </tr>,
  );
}

/** The formats a book has or wants, each with its status. */
function formatMarks({ formats }: ListedBook): string {
  return FORMATS.filter((format) => formats[format] !== null)
    .map((format) =>
      asString(
        <span class="frame__mark">
          {format === "ebook" ? "Ebook" : "Audiobook"} {formatBadge(formats[format])}
        </span>,
      ),
    )
    .join("");
}

function bookFrames(books: readonly ListedBook[], checked: ReadonlySet<string>): string {
  return frames(
    books.map((book) => ({
      href: `/books/${String(book.id)}`,
      title: book.title,
      picture: coverSrc(book.coverId),
      icon: "books",
      facts: [book.author, book.series],
      marks: formatMarks(book),
      select: selectBox({ id: book.id, title: book.title }, checked.has(String(book.id))),
    })),
  );
}

function pagination(options: BooksListOptions): string {
  const { total, offset, limit } = options;
  if (total <= limit) {
    return "";
  }
  return asString(
    <nav class="pagination" aria-label="Pages">
      <p class="pagination__status">
        {String(offset + 1)} to {String(Math.min(offset + limit, total))} of {String(total)}
      </p>
      <div class="pagination__links">
        {offset === 0 ? undefined : (
          <a class="button button--small" href={escapeHtml(booksHref(options, Math.max(0, offset - limit)))}>
            Previous
          </a>
        )}
        {offset + limit >= total ? undefined : (
          <a class="button button--small" href={escapeHtml(booksHref(options, offset + limit))}>
            Next
          </a>
        )}
      </div>
    </nav>,
  );
}

function listBody(options: BooksListOptions): string {
  if (options.librarySize === 0) {
    return emptyState({
      title: "No books yet",
      description: "Add a book as an ebook, an audiobook or both.",
      action: { href: "/books/add", label: "Add a book" },
    });
  }
  if (options.books.length === 0) {
    return emptyState({
      title: "Nothing matches",
      description: "No book matches this search and these filters.",
      action: { href: "/books", label: "Show all books" },
    });
  }
  const checked = new Set(options.selected);
  return asString(
    <>
      <form method="post" action="/books/rename-selected" class="form form--wide mt-4" data-bulk>
        {options.format === null ? undefined : <input type="hidden" name="format" value={options.format} />}
        {options.filter === "all" ? undefined : <input type="hidden" name="filter" value={options.filter} />}
        {options.query === "" ? undefined : <input type="hidden" name="query" value={escapeHtml(options.query)} />}
        {options.offset === 0 ? undefined : <input type="hidden" name="offset" value={String(options.offset)} />}
        <div class="toolbar__actions bulk-bar">
          <span class="selection-count">0 selected</span>
          {selectionButtons("bulk-bar__select")}
          <button type="submit" class="button button--small" data-bulk-action>
            Rename
            <span class="bulk-bar__word"> selected</span>
          </button>
        </div>
        {options.view === "grid" ? (
          bookFrames(options.books, checked)
        ) : (
          <div class="table-wrap table-wrap--cards">
            <table class="table">
              <thead>
                <tr>
                  <th class="table__num">Select</th>
                  <th>Title</th>
                  <th>Author</th>
                  <th>Language</th>
                  <th>Ebook</th>
                  <th>Audiobook</th>
                </tr>
              </thead>
              <tbody>{options.books.map((book) => row(book, checked.has(String(book.id))))}</tbody>
            </table>
          </div>
        )}
      </form>
      {pagination(options)}
    </>,
  );
}

export function booksListPage(options: BooksListOptions): string {
  return asString(
    <article class="card bulk-list">
      <div class="section-head">
        <h2 class="card__title visually-hidden">Books</h2>
        <span class="section-head__meta">{countOf(options.total, "book")}</span>
        {options.librarySize === 0 ? undefined : (
          <a class="button button--primary" href="/books/add">
            Add a book
          </a>
        )}
      </div>
      {bookTabs("books")}
      {options.librarySize === 0 ? undefined : filters(options)}
      {options.librarySize === 0 ? undefined : (
        <div class="toolbar toolbar--centered mb-4">
          {searchForm(options)}
          {options.books.length === 0 ? undefined : viewSwitch(options.view, booksHref(options, options.offset))}
        </div>
      )}
      {listBody(options)}
    </article>,
  );
}

export interface ListedAuthor {
  readonly id: number;
  readonly name: string;
  readonly books: number;
  readonly follow: "none" | "new";
}

export function authorsListPage(authors: readonly ListedAuthor[]): string {
  const rows = authors.map((author) =>
    asString(
      <tr>
        <td class="table__title">
          <a class="table__primary" href={`/books/authors/${String(author.id)}`}>
            {escapeHtml(author.name)}
          </a>
        </td>
        <td data-label="Books in library">{String(author.books)}</td>
        <td data-label="New books">{author.follow === "new" ? "Wanted" : "Not followed"}</td>
      </tr>,
    ),
  );
  return asString(
    <article class="card">
      {librarySectionHead("Authors", countOf(authors.length, "author"), { repeatsPageTitle: true })}
      {bookTabs("authors")}
      {rows.length === 0 ? (
        emptyState({
          title: "No authors yet",
          description: "Adding a book adds its author.",
          action: { href: "/books/add", label: "Add a book" },
        })
      ) : (
        <div class="table-wrap table-wrap--cards">
          <table class="table">
            <thead>
              <tr>
                <th>Author</th>
                <th>Books in library</th>
                <th>New books</th>
              </tr>
            </thead>
            <tbody>{rows}</tbody>
          </table>
        </div>
      )}
    </article>,
  );
}
