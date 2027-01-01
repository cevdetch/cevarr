/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
/* eslint-disable import/max-dependencies -- the module's routes are put together here */
import { Elysia } from "elysia";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { AnyElysia } from "elysia";
import type { BookFormat, BookRow, BooksRepository } from "../../core/books/repository";
import { titleKey } from "../../core/books/merge";
import { isLibraryModule, libraryFor } from "../../core/libraries";
import { libraryFilter, listLibrary } from "../../core/library/listing";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { LibraryFilter } from "../../core/library/listing";
import { planItems } from "../../core/library/rename";
import type { ItemRow } from "../../core/library/repository";
import type { BooksDeps } from "../../core/modules";
import { redirectWithFlash } from "../../ui/flash";
import { importPages, itemCrumb, itemNotFound, itemPages, searchAndGrabPages } from "../../ui/item-pages";
import type { Crumb } from "../../ui/layout";
import { listFields, namedIds, NOTHING_SELECTED } from "../../ui/library-selection";
import { confirmRenamePlans, renamePlansFor, showRenamePlans } from "../../ui/rename-routes";
import type { RenameSubject } from "../../ui/rename-routes";
import type { CountLabel } from "../../ui/rename-views";
import { formValue } from "../../ui/routes/responses";
import { addRoutes } from "./add-routes";
import { authorRoutes } from "./author-routes";
import { bookRoutes } from "./book-routes";
import { MODULE_OF } from "./library";
import { listView, rememberView } from "../../ui/list-view";
import { booksListPage } from "./list-views";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { FormatState, ListedBook } from "./list-views";
import { createBooksService } from "./service";
import { BOOKS_CRUMB, show } from "./shared";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { BookRoutesDeps, SubmittedForm } from "./shared";
import { coverSrc, FORMATS } from "./views";

/** Fills whole rows of the grid at most widths. */
const PAGE_SIZE = 24;
const COVER_AGE_SECONDS = 24 * 60 * 60;
const NO_COVER =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 36" fill="none" stroke="#888" stroke-width="0.8"><path d="M7 11h10v14H7zM9.500 11v14"/></svg>';

/** The formats of each book that has one, with how each stands. */
type States = ReadonlyMap<number, ReadonlyMap<BookFormat, FormatState & { itemId: number }>>;

function itemsOf(
  context: BooksDeps,
  format: BookFormat,
  filter: LibraryFilter,
): ReturnType<typeof listLibrary>["items"] {
  return listLibrary(context.db, context.settings, {
    module: MODULE_OF[format],
    filter,
    limit: Number.MAX_SAFE_INTEGER,
    offset: 0,
    query: null,
  }).items;
}

function idsOf(context: BooksDeps, format: BookFormat, filter: LibraryFilter): readonly number[] {
  return itemsOf(context, format, filter).map(({ id }) => id);
}

function bookStates(context: BooksDeps, books: BooksRepository): States {
  const states = new Map<number, Map<BookFormat, FormatState & { itemId: number }>>();
  for (const format of FORMATS) {
    for (const { id, status, failed } of itemsOf(context, format, "all")) {
      const found = books.findFormat(id);
      if (found !== null) {
        const own = states.get(found.bookId) ?? new Map<BookFormat, FormatState & { itemId: number }>();
        own.set(format, { itemId: id, status, failed });
        states.set(found.bookId, own);
      }
    }
  }
  return states;
}

function matches(book: BookRow, words: string): boolean {
  return [book.title, book.authorCredit, book.seriesName ?? ""].some((text) => titleKey(text).includes(words));
}

function listedBook(book: BookRow, states: States): ListedBook {
  const own = states.get(book.id);
  return {
    id: book.id,
    title: book.title,
    author: book.authorCredit,
    authorId: book.authorId,
    series:
      book.seriesName === null
        ? ""
        : [book.seriesName, book.seriesPosition ?? ""].filter((part) => part !== "").join(" #"),
    language: book.language,
    coverId: book.coverId,
    formats: {
      ebook: own?.get("ebook") ?? null,
      audiobook: own?.get("audiobook") ?? null,
    },
  };
}

function listResponse({ context, service }: BookRoutesDeps, request: Request): Response {
  const { searchParams } = new URL(request.url);
  const format = FORMATS.find((entry) => entry === searchParams.get("format")) ?? null;
  const filter = libraryFilter(searchParams.get("filter"));
  const query = searchParams.get("query")?.trim() ?? "";
  const wanted = Number(searchParams.get("offset") ?? "0");
  const start = Math.max(0, Math.trunc(wanted) || 0);
  const asked = format === null ? FORMATS : [format];
  // A book matches when one of the asked formats does.
  const passing = new Set(asked.flatMap((entry) => idsOf(context, entry, filter)));
  const states = bookStates(context, service.books);
  const words = titleKey(query);
  const passes = ({ id }: BookRow): boolean => {
    const own = states.get(id);
    const ids = asked.map((entry) => own?.get(entry)?.itemId ?? 0);
    return ids.some((itemId) => passing.has(itemId));
  };
  const found = service.books
    .listBooks()
    .filter((book) => passes(book))
    .filter((book) => query === "" || matches(book, words));
  const offset = start < found.length ? start : 0;
  const body = booksListPage({
    books: found.slice(offset, offset + PAGE_SIZE).map((book) => listedBook(book, states)),
    total: found.length,
    librarySize: states.size,
    offset,
    limit: PAGE_SIZE,
    format,
    filter,
    query,
    view: listView(request),
    selected: searchParams.getAll("selected"),
  });
  return rememberView(show(context, body, { title: "Books" }), request);
}

const BOOK_COUNT_LABEL: CountLabel = { noun: "book", pluralNoun: "books" };
const MAX_TICKED_BOOKS = 100;

function isBookItem(item: ItemRow | null): item is ItemRow {
  if (item === null || !isLibraryModule(item.module)) {
    return false;
  }
  const { media } = libraryFor(item.module);
  return media === "text" || media === "speech";
}

function bookListFields(form: SubmittedForm): readonly (readonly [string, string])[] {
  const format = FORMATS.find((entry) => entry === formValue(form, "format"));
  return [...(format === undefined ? [] : [["format", format] as const]), ...listFields(form)];
}

function booksBackHref(fields: readonly (readonly [string, string])[], ticked: readonly number[] = []): string {
  const view = new URLSearchParams();
  for (const [name, value] of [
    ...fields,
    ...ticked.slice(0, MAX_TICKED_BOOKS).map((id) => ["selected", String(id)] as const),
  ]) {
    view.append(name, value);
  }
  return view.size === 0 ? "/books" : `/books?${view.toString()}`;
}

function labelForBookItems(items: readonly ItemRow[]): CountLabel {
  const modules = new Set(items.map(({ module }) => module));
  const [only] = modules;
  if (modules.size === 1 && only !== undefined && isLibraryModule(only)) {
    const { noun, pluralNoun } = libraryFor(only);
    return { noun, pluralNoun };
  }
  return BOOK_COUNT_LABEL;
}

function bookRenameSubject(
  items: readonly ItemRow[],
  fields: readonly (readonly [string, string])[],
  ticked: readonly number[] = [],
): RenameSubject {
  const label = labelForBookItems(items);
  const firstModule = items[0]?.module;
  const module = firstModule !== undefined && isLibraryModule(firstModule) ? firstModule : MODULE_OF.ebook;
  const backHref = booksBackHref(fields, ticked);
  return {
    module,
    items,
    title: null,
    backHref,
    listFields: fields,
    confirmAction: "/books/rename-selected/confirm",
    countLabel: label,
    crumb: [{ href: backHref, label: "Books" }],
  };
}

function renameSelectionRoutes(deps: BookRoutesDeps): AnyElysia {
  const { context, service } = deps;
  return new Elysia()
    .post("/books/rename-selected", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const fields = bookListFields(form);
      const format = FORMATS.find((entry) => entry === formValue(form, "format")) ?? null;
      const bookIds = [...new Set(form.getAll("ids").map(Number))].filter((id) => Number.isSafeInteger(id) && id > 0);
      if (bookIds.length === 0) {
        return redirectWithFlash(booksBackHref(fields), NOTHING_SELECTED);
      }
      const items = bookIds.flatMap((bookId) =>
        service.books
          .listFormats(bookId)
          .filter((entry) => format === null || entry.format === format)
          .flatMap((entry) => context.library.findItemById(entry.itemId) ?? []),
      );
      if (items.length === 0) {
        return redirectWithFlash(booksBackHref(fields, bookIds), NOTHING_SELECTED);
      }
      const plans = renamePlansFor(context, items);
      const movingItems = plans.filter(({ parts }) => parts.length > 0).flatMap((plan) => planItems(plan));
      const subject = bookRenameSubject(movingItems.length > 0 ? movingItems : items, fields, bookIds);
      return showRenamePlans(context, subject, { all: plans });
    })
    .post("/books/rename-selected/confirm", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const fields = bookListFields(form);
      const items = namedIds(form).flatMap((id) => {
        const item = context.library.findItemById(id);
        return isBookItem(item) ? [item] : [];
      });
      const subject = bookRenameSubject(items, fields);
      return confirmRenamePlans(context, subject, formValue(form, "listing"));
    });
}

/** The book of an item of either library. */
function bookHref({ service }: BookRoutesDeps, itemId: number): string | null {
  const found = service.books.findFormat(itemId);
  return found === null ? null : `/books/${String(found.bookId)}`;
}

/** The addresses of one format's library, which lead to the pages of the books. */
function formatRoutes(deps: BookRoutesDeps, format: BookFormat): AnyElysia {
  const { context } = deps;
  const module = MODULE_OF[format];
  const { basePath } = libraryFor(module);
  const trail = (item: ItemRow): Crumb[] | null => {
    const href = bookHref(deps, item.id);
    return href === null ? null : [BOOKS_CRUMB, { href, label: itemCrumb(module, item).label }];
  };
  return new Elysia()
    .get(basePath, ({ request, redirect }) => {
      const params = new URL(request.url).searchParams;
      params.set("format", format);
      return redirect(`/books?${params.toString()}`);
    })
    .get(`${basePath}/add`, ({ redirect }) => redirect("/books/add"))
    .get(`${basePath}/:id`, ({ params, redirect }) => {
      const href = bookHref(deps, Number(params.id));
      return href === null ? itemNotFound(context, module) : redirect(href);
    })
    .get(`${basePath}/:id/cover`, ({ params, redirect }) => {
      const bookId = deps.service.books.findFormat(Number(params.id))?.bookId ?? 0;
      return redirect(coverSrc(deps.service.books.findBook(bookId)?.coverId ?? 0) ?? "");
    })
    .use(searchAndGrabPages(context, module))
    .use(
      itemPages(context, module, {
        deletedHref: (itemId) => bookHref(deps, itemId) ?? "/books",
        trail,
      }),
    )
    .use(importPages(context, module, { trail }));
}

async function coverResponse({ bookCovers, logger }: BooksDeps, id: number): Promise<Response> {
  let file: string | null = null;
  try {
    file = (await bookCovers?.coverFor(id)) ?? null;
  } catch (error) {
    logger.error("cover not read", {
      coverId: id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return file === null
    ? new Response(NO_COVER, {
        headers: { "content-type": "image/svg+xml", "cache-control": "no-store" },
      })
    : new Response(Bun.file(file), {
        headers: { "cache-control": `private, max-age=${String(COVER_AGE_SECONDS)}` },
      });
}

export function booksRoutes(context: BooksDeps): AnyElysia {
  const deps: BookRoutesDeps = { context, service: createBooksService(context) };
  return new Elysia()
    .get("/books", ({ request }) => listResponse(deps, request))
    .get("/books/covers/:coverId", async ({ params }): Promise<Response> => {
      const response = await coverResponse(context, Number(params.coverId));
      return response;
    })
    .use(addRoutes(deps))
    .use(authorRoutes(deps))
    .use(renameSelectionRoutes(deps))
    .use(bookRoutes(deps))
    .use(formatRoutes(deps, "ebook"))
    .use(formatRoutes(deps, "audiobook"));
}
