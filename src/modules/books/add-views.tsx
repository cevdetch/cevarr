import type { BookFormat } from "../../core/books/repository";
import { asString, emptyState, escapeHtml } from "../../ui/html";
import { librarySectionHead } from "../../ui/library-views";
import type { BookHit } from "./lookup";
import {
  cover,
  description,
  errorLine,
  folderNotice,
  formatChoices,
  languageChoice,
  languageLabel,
  languageOptions,
  selectField,
  textField,
} from "./views";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { FormatFields, LanguageFields } from "./views";

export interface SearchHit {
  readonly hit: BookHit;
  /** The book, when it is in the library in some format. */
  readonly bookId: number | null;
}

/** More names than this say little about which book it is. */
const MOST_NAMES = 3;

function byline(hit: BookHit): string {
  const more = hit.authors.length - MOST_NAMES;
  const listed = hit.authors.slice(0, MOST_NAMES).map(({ name }) => name);
  const names = [...listed, ...(more > 0 ? [`${String(more)} more`] : [])].join(", ");
  return [names, hit.year === null ? "" : String(hit.year)]
    .filter((part) => part !== "")
    .join(" · ");
}

function hitRow({ hit, bookId }: SearchHit): string {
  return asString(
    <tr>
      <td class="table__title">
        <span class="book-title">
          {cover(hit.coverId, "thumb")}
          <span>
            <span class="table__primary">{escapeHtml(hit.title)}</span>
            <span class="table__sub">{escapeHtml(byline(hit))}</span>
          </span>
        </span>
      </td>
      <td class="table__num table__actions" data-label="">
        {bookId === null ? (
          <a
            class="button button--small"
            href={`/books/add/${escapeHtml(encodeURIComponent(hit.providerId))}`}
            aria-label={`Choose ${escapeHtml(hit.title)}`}
          >
            Choose
          </a>
        ) : (
          <a
            class="button button--small"
            href={`/books/${String(bookId)}`}
            aria-label={`Already added: ${escapeHtml(hit.title)}`}
          >
            Already added
          </a>
        )}
      </td>
    </tr>,
  );
}

function results(query: string, hits: readonly SearchHit[]): string {
  if (query === "") {
    return "";
  }
  if (hits.length === 0) {
    return emptyState({
      title: "Nothing found",
      description: "Open Library has no book for these words.",
      action: { href: "/books/add/manual", label: "Add by hand" },
    });
  }
  return asString(
    <div class="table-wrap table-wrap--cards">
      <table class="table table--picks">
        <thead>
          <tr>
            <th>Book</th>
            <th>
              <span class="visually-hidden">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>{hits.map((entry) => hitRow(entry))}</tbody>
      </table>
    </div>,
  );
}

export function bookSearchPage(options: {
  readonly query: string;
  readonly hits: readonly SearchHit[];
  readonly error: string | null;
  readonly formats: readonly FormatFields[];
}): string {
  const { query, hits, error, formats } = options;
  return asString(
    <article class="card">
      {librarySectionHead("Add a book", undefined, { repeatsPageTitle: true })}
      {folderNotice(formats)}
      <form method="get" action="/books/add" class="form form--wide mt-4 mb-4" role="search">
        <div class="form__field">
          <label class="form__label" for="query">
            Title or author
          </label>
          <input
            id="query"
            name="query"
            type="search"
            class="form__control"
            value={escapeHtml(query)}
            required
          />
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Search
          </button>
        </div>
      </form>
      {errorLine(error)}
      {error === null ? results(query, hits) : undefined}
      <p class="mt-4">
        Not in Open Library? <a href="/books/add/manual">Add by hand</a>.
      </p>
    </article>,
  );
}

export interface FormState {
  readonly formats: readonly FormatFields[];
  readonly chosen: ReadonlySet<BookFormat>;
  readonly search: boolean;
  readonly error: string | null;
}

export interface ChosenBook {
  readonly providerId: string;
  readonly title: string;
  readonly subtitle: string;
  readonly author: string;
  readonly year: number | null;
  readonly series: string;
  readonly coverId: number | null;
  readonly description: string;
}

export function chosenBookPage(
  book: ChosenBook,
  { language, ...state }: FormState & { readonly language: LanguageFields },
): string {
  const facts = [book.author, book.year === null ? "" : String(book.year), book.series].filter(
    (part) => part !== "",
  );
  return asString(
    <article class="card">
      {cover(book.coverId, "cover")}
      {librarySectionHead(book.title, undefined, { repeatsPageTitle: true })}
      {book.subtitle === "" ? undefined : <p>{escapeHtml(book.subtitle)}</p>}
      <p class="text-muted">{escapeHtml(facts.join(" · "))}</p>
      {description(book.description)}
      {folderNotice(state.formats)}
      {errorLine(state.error)}
      <form
        method="post"
        action={`/books/add/${escapeHtml(encodeURIComponent(book.providerId))}`}
        class="form form--wide"
      >
        {languageChoice(language)}
        {formatChoices(state.formats, state)}
        <button type="submit" class="button button--primary">
          Add book
        </button>
      </form>
    </article>,
  );
}

export interface ManualFields {
  readonly title: string;
  readonly author: string;
  readonly language: string;
  readonly series: string;
  readonly position: string;
}

export function manualBookPage(fields: ManualFields, state: FormState): string {
  return asString(
    <article class="card">
      {librarySectionHead("Add by hand", undefined, { repeatsPageTitle: true })}
      <p class="text-muted">For a book that Open Library does not have.</p>
      {folderNotice(state.formats)}
      {errorLine(state.error)}
      <form method="post" action="/books/add/manual" class="form form--wide">
        {textField({ name: "title", label: "Title", value: fields.title, required: true })}
        {textField({ name: "author", label: "Author", value: fields.author, required: true })}
        {selectField({
          name: "language",
          label: "Book language",
          choices: languageOptions("Choose a language"),
          selected: fields.language,
          hint:
            fields.language === ""
              ? "Choose one."
              : `Releases in ${languageLabel(fields.language)} are looked for.`,
        })}
        {textField({ name: "series", label: "Series (optional)", value: fields.series })}
        {textField({ name: "position", label: "Number in the series", value: fields.position })}
        {formatChoices(state.formats, state)}
        <button type="submit" class="button button--primary">
          Add book
        </button>
      </form>
    </article>,
  );
}
