/* eslint-disable typescript/prefer-readonly-parameter-types -- the module context holds the SQLite handle */
/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import { Elysia } from "elysia";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { AnyElysia } from "elysia";
import { BOOK_SOURCE } from "../../core/books/repository";
import { pendingSnapshots, UNDO_TTL_MINUTES } from "../../core/undo";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { AuthorRow } from "../../core/books/repository";
import { redirectWithFlash } from "../../ui/flash";
import { errorPage, formValue } from "../../ui/routes/responses";
import { authorPage } from "./author-views";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { AuthorWork } from "./author-views";
import { authorsListPage } from "./list-views";
import { BOOKS_CRUMB, show } from "./shared";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { BookRoutesDeps } from "./shared";

const AUTHORS_CRUMB = [BOOKS_CRUMB, { href: "/books/authors", label: "Authors" }];

/** How many of the author's books have a format in the library. */
function booksInLibrary({ service }: BookRoutesDeps, authorId: number): number {
  return service.books
    .listBooks()
    .filter((book) => book.authorId === authorId && service.books.listFormats(book.id).length > 0)
    .length;
}

/** Whether a removed format of one of their books can still be brought back. */
function undoPending({ service }: BookRoutesDeps, authorId: number): boolean {
  const theirs = new Set(
    service.books
      .listBooks()
      .filter((book) => book.authorId === authorId)
      .map((book) => book.id),
  );
  return pendingSnapshots().some(
    (snapshot) =>
      snapshot.kind === "item" &&
      (snapshot.module === "ebooks" || snapshot.module === "audiobooks") &&
      snapshot.removed.rows.some(
        ({ table, row }) => table === "book_items" && theirs.has(Number(row.book_id)),
      ),
  );
}

/** The catalogue of the author, with the books of theirs that it lacks. */
function worksOf({ service }: BookRoutesDeps, authorId: number): readonly AuthorWork[] {
  const inLibrary = (bookId: number | null): boolean =>
    bookId !== null && service.books.listFormats(bookId).length > 0;
  const listed = service.books.listCatalogue(authorId);
  const known = new Set(listed.map(({ bookId }) => bookId));
  const own = service.books
    .listBooks()
    .filter((book) => book.authorId === authorId && !known.has(book.id) && inLibrary(book.id))
    .map((book) => ({
      providerId: book.providerId,
      title: book.title,
      firstPublished: book.firstPublished,
      kind: "work" as const,
      bookId: book.id,
    }));
  // Works come before box sets, guides and the like.
  return [...listed, ...own]
    .map(({ providerId, title, firstPublished, kind, bookId }) => ({
      providerId,
      title,
      firstPublished,
      kind,
      bookId,
      inLibrary: inLibrary(bookId),
    }))
    .toSorted((a, b) => Number(a.kind !== "work") - Number(b.kind !== "work"));
}

function authorHref({ id }: AuthorRow): string {
  return `/books/authors/${String(id)}`;
}

function notFound({ context }: BookRoutesDeps): Response {
  return errorPage(
    { settings: context.settings },
    "Author not found",
    "This author is not in the library.",
    404,
    { href: "/books/authors", label: "Back to authors" },
    "/books",
  );
}

function listResponse(deps: BookRoutesDeps): Response {
  const authors = deps.service.books
    .listAuthors()
    .map(({ id, name, follow }) => ({ id, name, follow, books: booksInLibrary(deps, id) }));
  return show(deps.context, authorsListPage(authors), { title: "Authors", crumb: BOOKS_CRUMB });
}

function authorResponse(deps: BookRoutesDeps, author: AuthorRow, everything: boolean): Response {
  const works = worksOf(deps, author.id);
  const plain = works.filter(({ kind }) => kind === "work");
  const body = authorPage({
    author,
    works: everything ? works : plain,
    everything,
    hidden: works.length - plain.length,
    refreshable: author.provider === BOOK_SOURCE,
    removable: booksInLibrary(deps, author.id) === 0,
    unread: author.provider === BOOK_SOURCE && author.refreshedAt === null,
  });
  return show(deps.context, body, { title: author.name, crumb: AUTHORS_CRUMB });
}

function remove(deps: BookRoutesDeps, author: AuthorRow): Response {
  const { context, service } = deps;
  if (booksInLibrary(deps, author.id) > 0) {
    return redirectWithFlash(`/books/authors/${String(author.id)}`, {
      type: "error",
      message: "Remove the books of this author first.",
    });
  }
  if (undoPending(deps, author.id)) {
    return redirectWithFlash(authorHref(author), {
      type: "error",
      message: `A removed book of this author can still be undone. The author can be removed ${String(UNDO_TTL_MINUTES)} minutes after that removal.`,
    });
  }
  context.db.transaction((): void => {
    for (const book of service.books.listBooks()) {
      if (book.authorId === author.id) {
        service.books.deleteBook(book.id);
      }
    }
    service.books.deleteAuthor(author.id);
  })();
  return redirectWithFlash("/books/authors", {
    type: "success",
    message: `Removed "${author.name}".`,
  });
}

export function authorRoutes(deps: BookRoutesDeps): AnyElysia {
  const { context, service } = deps;
  const find = (id: string): AuthorRow | null => service.books.findAuthor(Number(id));

  return new Elysia()
    .get("/books/authors", (): Response => listResponse(deps))
    .get("/books/authors/:id", ({ params, request }): Response => {
      const author = find(params.id);
      const everything = new URL(request.url).searchParams.get("show") === "all";
      return author === null ? notFound(deps) : authorResponse(deps, author, everything);
    })
    .post("/books/authors/:id/follow", async ({ params, request }): Promise<Response> => {
      const form = await request.formData();
      const author = find(params.id);
      if (author === null) {
        return notFound(deps);
      }
      const follow = formValue(form, "follow") === "new" ? "new" : "none";
      service.books.updateAuthor(author.id, { follow });
      return redirectWithFlash(authorHref(author), {
        type: "success",
        message:
          follow === "new"
            ? `Following new books by ${author.name}.`
            : `No longer following new books by ${author.name}.`,
      });
    })
    .post("/books/authors/:id/refresh", async ({ params, request, server }) => {
      server?.timeout(request, 0);
      const author = find(params.id);
      if (author === null) {
        return notFound(deps);
      }
      try {
        await service.refreshAuthor(author.id, true);
      } catch (error) {
        context.logger.error("author catalogue not read", {
          authorId: author.id,
          error: error instanceof Error ? error.message : String(error),
        });
        return redirectWithFlash(authorHref(author), {
          type: "error",
          message: "Open Library did not answer. Try again in a moment.",
        });
      }
      return redirectWithFlash(authorHref(author), {
        type: "success",
        message: "Author refreshed.",
      });
    })
    .post("/books/authors/:id/remove", ({ params }): Response => {
      const author = find(params.id);
      return author === null ? notFound(deps) : remove(deps, author);
    });
}
