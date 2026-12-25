/* eslint-disable typescript/prefer-readonly-parameter-types -- the module context holds the SQLite handle */
import { Elysia } from "elysia";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { AnyElysia } from "elysia";
import { createBooksRepository } from "../../core/books/repository";
import { libraryFor } from "../../core/libraries";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { LibraryModule } from "../../core/libraries";
import { libraryFilter, listLibrary } from "../../core/library/listing";
import type { BooksDeps } from "../../core/modules";
import { itemPages, searchAndGrabPages } from "../../ui/item-pages";
import { htmlPage } from "../../ui/layout";
import { libraryListPage } from "../../ui/library-views";

const PAGE_SIZE = 25;
const FORMAT_LIBRARIES: readonly LibraryModule[] = ["ebooks", "audiobooks"];

function tabs(current: LibraryModule): string {
  const links = FORMAT_LIBRARIES.map((module) => {
    const { longLabel, basePath } = libraryFor(module);
    const selected = module === current;
    return `<a class="chip${selected ? " chip--current" : ""}" href="${basePath}"${selected ? ' aria-current="page"' : ""}>${longLabel}</a>`;
  });
  return `<nav class="chips mb-4" aria-label="Books">${links.join("")}</nav>`;
}

function listPage(context: BooksDeps, module: LibraryModule, url: URL): Response {
  const books = createBooksRepository(context.db);
  const { noun, pluralNoun, addLabel } = libraryFor(module);
  const filter = libraryFilter(url.searchParams.get("filter"));
  const query = url.searchParams.get("query");
  const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0) || 0);
  const { items, total, size } = listLibrary(context.db, context.settings, {
    module,
    filter,
    limit: PAGE_SIZE,
    offset,
    query,
  });
  const authorOf = (itemId: number): string => {
    const format = books.findFormat(itemId);
    return format === null ? "" : (books.findBook(format.bookId)?.authorCredit ?? "");
  };
  const body = libraryListPage({
    module,
    title: "Books",
    itemLabel: noun,
    itemLabelPlural: pluralNoun,
    addLabel,
    addable: false,
    tabs: tabs(module),
    filter,
    query,
    items: items.map((item) =>
      Object.assign(item, { by: authorOf(item.id), quality: null, mediaFileId: null }),
    ),
    total,
    librarySize: size,
    limit: PAGE_SIZE,
    offset,
    error: null,
    clients: context.downloads.listDownloadClients(),
    selected: url.searchParams.getAll("selected"),
  });
  return htmlPage(body, { title: "Books", active: "/books", settings: context.settings });
}

/** The list of one format, and what the shared pages give its items. */
function formatRoutes(context: BooksDeps, module: LibraryModule): AnyElysia {
  const { basePath } = libraryFor(module);
  return (
    new Elysia()
      .get(basePath, ({ request }) => listPage(context, module, new URL(request.url)))
      // There is no page of its own for an item yet.
      .get(`${basePath}/:id`, ({ params, redirect }) =>
        redirect(`${basePath}/${encodeURIComponent(params.id)}/edit`),
      )
      .use(searchAndGrabPages(context, module))
      .use(itemPages(context, module))
  );
}

export function booksRoutes(context: BooksDeps): AnyElysia {
  return new Elysia()
    .get("/books", ({ request }) => listPage(context, "ebooks", new URL(request.url)))
    .use(formatRoutes(context, "ebooks"))
    .use(formatRoutes(context, "audiobooks"));
}
