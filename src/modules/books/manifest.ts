import { BOOK_SOURCE } from "../../core/books/repository";
import { createJobHandlers } from "../../core/job-handlers";
import { LIBRARIES } from "../../core/libraries";
import type { ModuleContext, ModuleManifest } from "../../core/modules";
import { bookRequests } from "./requests";
import { booksRoutes } from "./routes";
import { bookScanner } from "./scan/scanner";
import { createBooksService } from "./service";
import { BOOKS_SETTINGS } from "./settings";

const handlers = [createJobHandlers("ebooks"), createJobHandlers("audiobooks")];

const HOUR_MS = 60 * 60 * 1000;
const REFRESH_AFTER_MS = 7 * 24 * HOUR_MS;
/** Per run, so that a large library is read over the day and not at once. */
const AUTHORS_PER_RUN = 5;
const BOOKS_PER_RUN = 10;

/** Runs one job for both libraries in turn and adds up what they counted. */
async function forBoth(job: "rssSync" | "backlogSearch", context: ModuleContext): Promise<Record<string, unknown>> {
  const total: Record<string, number> = {};
  for (const handler of handlers) {
    // eslint-disable-next-line no-await-in-loop -- one library at a time keeps within the indexers' rate limits
    const result = await handler[job](context);
    for (const [key, value] of Object.entries(result)) {
      total[key] = (total[key] ?? 0) + Number(value);
    }
  }
  return total;
}

/** Reads again the authors and books that were last read a week ago. */
async function refreshDetails(context: ModuleContext): Promise<Record<string, unknown>> {
  const service = createBooksService(context);
  const before = new Date(Date.now() - REFRESH_AFTER_MS).toISOString();
  const isStale = (row: { readonly provider: string; readonly refreshedAt: string | null }): boolean =>
    row.provider === BOOK_SOURCE && (row.refreshedAt ?? "") < before;
  const read = async (name: string, refresh: () => Promise<void>): Promise<number> => {
    try {
      await refresh();
      return 1;
    } catch (error) {
      context.logger.error("book details not read", {
        name,
        error: error instanceof Error ? error.message : String(error),
      });
      return 0;
    }
  };
  let authorsRefreshed = 0;
  for (const author of service.books
    .listAuthors()
    .filter((row) => isStale(row))
    .slice(0, AUTHORS_PER_RUN)) {
    // eslint-disable-next-line no-await-in-loop -- the sources take one request at a time
    authorsRefreshed += await read(author.name, async () => {
      await service.refreshAuthor(author.id, false);
    });
  }
  let booksRefreshed = 0;
  for (const book of service.books
    .listBooks()
    .filter((row) => isStale(row))
    .slice(0, BOOKS_PER_RUN)) {
    // eslint-disable-next-line no-await-in-loop -- the sources take one request at a time
    booksRefreshed += await read(book.title, async () => {
      await service.refreshBook(book.id);
    });
  }
  await service.settled();
  return { authorsRefreshed, booksRefreshed };
}

export const booksModule: ModuleManifest = {
  id: "books",
  name: "Books",
  libraries: [LIBRARIES.ebooks, LIBRARIES.audiobooks],
  routes: booksRoutes,
  scanner: (context, library) => bookScanner(context, library === "ebooks" ? "ebook" : "audiobook"),
  requests: (context, library) => bookRequests(context, library === "ebooks" ? "ebook" : "audiobook"),
  nav: [{ href: "/books", label: "Books" }],
  jobs: [
    {
      name: "books.rss-sync",
      label: "Books: check for new releases",
      intervalMs: HOUR_MS / 4,
      handler: async (context) => {
        const result = await forBoth("rssSync", context);
        return result;
      },
    },
    {
      name: "books.backlog-search",
      label: "Books: search for wanted items",
      intervalMs: 24 * HOUR_MS,
      handler: async (context) => {
        const result = await forBoth("backlogSearch", context);
        return result;
      },
    },
    {
      name: "books.metadata-refresh",
      label: "Books: refresh details",
      intervalMs: HOUR_MS,
      handler: refreshDetails,
    },
  ],
  events: [],
  settings: { definitions: BOOKS_SETTINGS },
};
