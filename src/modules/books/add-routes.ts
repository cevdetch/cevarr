/* eslint-disable typescript/prefer-readonly-parameter-types -- the module context holds the SQLite handle */
/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
/* eslint-disable import/max-dependencies -- adding draws on the lookup, the views and the shared answers */
import { Elysia } from "elysia";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { AnyElysia } from "elysia";
import { BOOK_SOURCE } from "../../core/books/repository";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { BookFormat } from "../../core/books/repository";
import { formValue } from "../../ui/routes/responses";
import { bookSearchPage, chosenBookPage, manualBookPage } from "./add-views";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { SearchHit } from "./add-views";
import { resolveLanguage } from "./language";
import type { BookPreview } from "./lookup";
import { defaultLanguage, ORIGINAL_LANGUAGE } from "./settings";
import {
  added,
  allFormatFields,
  BOOKS_CRUMB,
  chosenFormats,
  formatChoice,
  show,
  sourceFailed,
} from "./shared";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { BookRoutesDeps, SubmittedForm } from "./shared";
import { FORMATS, OTHER_LANGUAGE, preselectedLanguage, readLanguage } from "./views";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { LanguageAnswer } from "./views";

const ADD_CRUMB = [BOOKS_CRUMB, { href: "/books/add", label: "Add a book" }];
const SEARCH_AGAIN = { href: "/books/add", label: "Back to search" };
const NO_FORMAT = "Choose ebook, audiobook or both.";

/** The book a work of the source became, when it has a format. */
function addedBook({ service }: BookRoutesDeps, ids: readonly string[]): number | null {
  for (const id of ids) {
    const book = service.books.findBookByProvider(BOOK_SOURCE, id);
    if (book !== null && service.books.listFormats(book.id).length > 0) {
      return book.id;
    }
  }
  return null;
}

async function searchResponse(deps: BookRoutesDeps, query: string): Promise<Response> {
  let hits: readonly SearchHit[] = [];
  let error: string | null = null;
  if (query !== "") {
    try {
      const found = await deps.service.searchBooks(query);
      hits = found.map((hit) => ({
        hit,
        bookId: addedBook(deps, [hit.providerId, ...hit.otherIds]),
      }));
    } catch (searchError) {
      deps.context.logger.error("book search failed", {
        error: searchError instanceof Error ? searchError.message : String(searchError),
      });
      error = "Open Library did not answer. Try again in a moment.";
    }
  }
  const body = bookSearchPage({ query, hits, error, formats: allFormatFields(deps.context) });
  return show(deps.context, body, { title: "Add a book", crumb: BOOKS_CRUMB });
}

/** What a submitted add form holds, or the empty form. */
interface Submitted {
  readonly answer: LanguageAnswer | null;
  readonly form?: SubmittedForm;
  readonly error: string | null;
}

function chosenResponse(
  { context }: BookRoutesDeps,
  found: BookPreview,
  { answer, form, error }: Submitted,
): Response {
  const { languages, originalLanguage, title: fallbackTitle } = found;
  const preset = preselectedLanguage(defaultLanguage(context.settings), {
    titles: languages,
    originalLanguage,
  });
  const body = chosenBookPage(
    {
      providerId: found.providerId,
      title: found.title,
      subtitle: found.subtitle,
      author: found.authors.map(({ name }) => name).join(", "),
      year: found.year,
      series: found.series?.name ?? "",
      coverId: found.coverId,
      description: found.description,
    },
    {
      language: {
        titles: languages,
        originalLanguage,
        fallbackTitle,
        preferred: defaultLanguage(context.settings),
        ...(answer ?? { ...preset, title: "" }),
      },
      formats: allFormatFields(context, form),
      chosen: form === undefined ? new Set(FORMATS) : chosenFormats(form),
      search: form === undefined || formValue(form, "search") !== null,
      error,
    },
  );
  return show(context, body, {
    title: found.title,
    crumb: ADD_CRUMB,
    status: error === null ? undefined : 400,
  });
}

async function addFound(
  deps: BookRoutesDeps,
  providerId: string,
  form: SubmittedForm,
): Promise<Response> {
  const { context, service } = deps;
  const found = await service.previewBook(providerId);
  const answer = readLanguage(form);
  const refuse = (error: string): Response => chosenResponse(deps, found, { answer, form, error });
  const formats = [...chosenFormats(form)];
  if (answer.language === "") {
    return refuse("Choose a language.");
  }
  if (formats.length === 0) {
    return refuse(NO_FORMAT);
  }
  const search = formValue(form, "search") !== null;
  const result = await service.addBook({
    providerId,
    language: answer.language,
    ...(answer.selected === OTHER_LANGUAGE ? { title: answer.title } : {}),
    formats: formats.map((format) => formatChoice(context, format, form)),
    search,
  });
  if (!result.ok) {
    return refuse(result.reason);
  }
  const title = service.books.findBook(result.bookId)?.title ?? found.title;
  return added(context, { bookId: result.bookId, title, search });
}

function manualResponse(
  { context }: BookRoutesDeps,
  { form, error }: { readonly form?: SubmittedForm; readonly error: string | null },
): Response {
  const value = (name: string): string => (form === undefined ? "" : (formValue(form, name) ?? ""));
  const wanted = defaultLanguage(context.settings);
  const preset = wanted === ORIGINAL_LANGUAGE ? "" : wanted;
  const chosen: ReadonlySet<BookFormat> =
    form === undefined ? new Set(FORMATS) : chosenFormats(form);
  const body = manualBookPage(
    {
      title: value("title"),
      author: value("author"),
      language: form === undefined ? preset : value("language"),
      series: value("series"),
      position: value("position"),
    },
    {
      formats: allFormatFields(context, form),
      chosen,
      search: form === undefined || formValue(form, "search") !== null,
      error,
    },
  );
  return show(context, body, {
    title: "Add by hand",
    crumb: ADD_CRUMB,
    status: error === null ? undefined : 400,
  });
}

function addByHand(deps: BookRoutesDeps, form: SubmittedForm): Response {
  const { context, service } = deps;
  const refuse = (error: string): Response => manualResponse(deps, { form, error });
  const language = formValue(form, "language") ?? "";
  const formats = [...chosenFormats(form)];
  // Nothing is known of the original language of a book typed in.
  const resolved = resolveLanguage(language, null);
  if (!resolved.ok) {
    return refuse("Choose a language.");
  }
  if (formats.length === 0) {
    return refuse(NO_FORMAT);
  }
  const series = formValue(form, "series")?.trim() ?? "";
  const position = formValue(form, "position")?.trim() ?? "";
  const search = formValue(form, "search") !== null;
  const result = service.addManualBook({
    title: formValue(form, "title") ?? "",
    author: formValue(form, "author") ?? "",
    language,
    series: series === "" ? null : { name: series, position: position === "" ? null : position },
    formats: formats.map((format) => formatChoice(context, format, form)),
    search,
  });
  if (!result.ok) {
    return refuse(result.reason);
  }
  const title = service.books.findBook(result.bookId)?.title ?? "";
  return added(context, { bookId: result.bookId, title, search });
}

export function addRoutes(deps: BookRoutesDeps): AnyElysia {
  return new Elysia()
    .get("/books/add", async ({ request, server }): Promise<Response> => {
      // The sources are asked politely, which can take a while.
      server?.timeout(request, 0);
      const query = new URL(request.url).searchParams.get("query")?.trim() ?? "";
      const response = await searchResponse(deps, query);
      return response;
    })
    .get("/books/add/manual", (): Response => manualResponse(deps, { error: null }))
    .post("/books/add/manual", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      return addByHand(deps, form);
    })
    .get("/books/add/:providerId", async ({ params, request, server, redirect }) => {
      const known = addedBook(deps, [params.providerId]);
      if (known !== null) {
        return redirect(`/books/${String(known)}`);
      }
      server?.timeout(request, 0);
      try {
        const found = await deps.service.previewBook(params.providerId);
        return chosenResponse(deps, found, { answer: null, error: null });
      } catch (error) {
        return sourceFailed(deps.context, error, SEARCH_AGAIN);
      }
    })
    .post("/books/add/:providerId", async ({ params, request, server }): Promise<Response> => {
      server?.timeout(request, 0);
      const form = await request.formData();
      try {
        const response = await addFound(deps, params.providerId, form);
        return response;
      } catch (error) {
        return sourceFailed(deps.context, error, SEARCH_AGAIN);
      }
    });
}
