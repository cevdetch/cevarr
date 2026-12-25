/* eslint-disable typescript/prefer-readonly-parameter-types -- the module context holds the SQLite handle */
/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
/* eslint-disable import/max-dependencies -- the book page draws on the library, downloads and search */
import { Elysia } from "elysia";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { AnyElysia } from "elysia";
import { BOOK_SOURCE } from "../../core/books/repository";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { BookRow } from "../../core/books/repository";
import { blockedImports } from "../../core/downloads/blocked-import";
import { createMediaFilesRepository } from "../../core/import/repository";
import { createWanted } from "../../core/releases/wanted";
import { redirectWithFlash } from "../../ui/flash";
import { timezoneOf } from "../../ui/layout";
import { formValue } from "../../ui/routes/responses";
import { bookPage, languagePage } from "./book-views";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { AddedFormat } from "./book-views";
import { MODULE_OF } from "./library";
import {
  added,
  bookNotFound,
  BOOKS_CRUMB,
  formatChoice,
  formatFields,
  show,
  sourceFailed,
} from "./shared";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { BookRoutesDeps, SubmittedForm } from "./shared";
import { defaultLanguage } from "./settings";
import { FORMATS, OTHER_LANGUAGE, readLanguage } from "./views";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { LanguageAnswer } from "./views";

function addedFormats({ context, service }: BookRoutesDeps, book: BookRow): readonly AddedFormat[] {
  const { library, releases, grabDecision } = context;
  const wanted = createWanted({ db: context.db, settings: context.settings });
  const mediaFiles = createMediaFilesRepository(context.db);
  const formats = service.books.listFormats(book.id);
  const ids = formats.map(({ itemId }) => itemId);
  const statuses = wanted.statuses(ids);
  const downloads = wanted.downloads(ids);
  return formats.flatMap(({ itemId, format }) => {
    const item = library.findItemById(itemId);
    if (item === null) {
      return [];
    }
    const folder = library
      .findRootFolders(MODULE_OF[format])
      .find((row) => row.id === item.rootFolderId);
    return [
      {
        format,
        item,
        status: statuses.get(itemId) ?? "missing",
        files: mediaFiles.findMediaFilesByItem(itemId),
        profile: releases.findItemQualityProfile(itemId)?.name ?? null,
        folder: folder?.path ?? null,
        query: grabDecision.queries(item, "")[0] ?? item.title,
        downloads: downloads.get(itemId) ?? [],
        waiting: context.downloads.listDownloads({ itemId, status: "completed" }),
        blocked: blockedImports(context.downloads, itemId),
      },
    ];
  });
}

function bookResponse(deps: BookRoutesDeps, book: BookRow): Response {
  const { context } = deps;
  const had = addedFormats(deps, book);
  const clients = context.downloads.listDownloadClients();
  const body = bookPage({
    book,
    added: had,
    missing: FORMATS.filter((format) => had.every((entry) => entry.format !== format)).map(
      (format) => formatFields(context, format),
    ),
    refreshable: book.provider === BOOK_SOURCE,
    clients,
    silent: context.downloadsService.silentClients(),
    timezone: timezoneOf(context.settings),
  });
  return show(context, body, { title: book.title, crumb: BOOKS_CRUMB });
}

function languageResponse(
  { context }: BookRoutesDeps,
  book: BookRow,
  { answer, error }: { readonly answer: LanguageAnswer | null; readonly error: string | null },
): Response {
  // One title per language, the first being the most common one.
  const titles = [...Map.groupBy(book.titles, ({ language }) => language).values()].flatMap(
    (group) => group.slice(0, 1),
  );
  const body = languagePage(book, {
    language: {
      titles,
      originalLanguage: book.originalLanguage,
      fallbackTitle: book.workTitle,
      preferred: defaultLanguage(context.settings),
      ...(answer ?? { selected: book.language, otherLanguage: "", title: "" }),
    },
    error,
  });
  return show(context, body, {
    title: book.title,
    crumb: [BOOKS_CRUMB, { href: `/books/${String(book.id)}`, label: book.title }],
    status: error === null ? undefined : 400,
  });
}

function changeLanguage(deps: BookRoutesDeps, book: BookRow, form: SubmittedForm): Response {
  const answer = readLanguage(form);
  const result =
    answer.language === ""
      ? ({ ok: false, reason: "Choose a language." } as const)
      : deps.service.setLanguage(
          book.id,
          answer.language,
          answer.selected === OTHER_LANGUAGE ? answer.title : "",
        );
  if (!result.ok) {
    return languageResponse(deps, book, { answer, error: result.reason });
  }
  const { title = book.title } = deps.service.books.findBook(book.id) ?? {};
  return redirectWithFlash(`/books/${String(book.id)}`, {
    type: "success",
    message: `Book language changed. It is now "${title}".`,
  });
}

function addFormat(deps: BookRoutesDeps, book: BookRow, form: SubmittedForm): Response {
  const href = `/books/${String(book.id)}`;
  const format = FORMATS.find((entry) => entry === formValue(form, "format"));
  if (format === undefined) {
    return redirectWithFlash(href, { type: "error", message: "Choose a format." });
  }
  const search = formValue(form, "search") !== null;
  const result = deps.service.addFormat(book.id, formatChoice(deps.context, format, form), {
    search,
  });
  return result.ok
    ? added(deps.context, { bookId: book.id, title: book.title, search })
    : redirectWithFlash(href, { type: "error", message: result.reason });
}

export function bookRoutes(deps: BookRoutesDeps): AnyElysia {
  const { context, service } = deps;
  const find = (id: string): BookRow | null => service.books.findBook(Number(id));

  return new Elysia()
    .get("/books/:id", ({ params }): Response => {
      const book = find(params.id);
      return book === null ? bookNotFound(context) : bookResponse(deps, book);
    })
    .get("/books/:id/language", ({ params }): Response => {
      const book = find(params.id);
      return book === null
        ? bookNotFound(context)
        : languageResponse(deps, book, { answer: null, error: null });
    })
    .post("/books/:id/language", async ({ params, request }): Promise<Response> => {
      const form = await request.formData();
      const book = find(params.id);
      return book === null ? bookNotFound(context) : changeLanguage(deps, book, form);
    })
    .post("/books/:id/formats", async ({ params, request }): Promise<Response> => {
      const form = await request.formData();
      const book = find(params.id);
      return book === null ? bookNotFound(context) : addFormat(deps, book, form);
    })
    .post("/books/:id/formats/:itemId/monitor", async ({ params, request }): Promise<Response> => {
      const form = await request.formData();
      const book = find(params.id);
      const format = service.books.findFormat(Number(params.itemId));
      if (book === null || format?.bookId !== book.id) {
        return bookNotFound(context);
      }
      const monitor = formValue(form, "monitor") === "true";
      context.library.updateItemMonitor(format.itemId, monitor);
      return redirectWithFlash(`/books/${String(book.id)}`, {
        type: "success",
        message: `Monitoring ${monitor ? "enabled" : "disabled"} for the ${format.format}.`,
      });
    })
    .post("/books/:id/refresh", async ({ params, request, server }): Promise<Response> => {
      server?.timeout(request, 0);
      const book = find(params.id);
      if (book === null) {
        return bookNotFound(context);
      }
      const href = `/books/${String(book.id)}`;
      try {
        await service.refreshBook(book.id);
      } catch (error) {
        return sourceFailed(context, error, { href, label: "Back to book" });
      }
      return redirectWithFlash(href, { type: "success", message: "Details refreshed." });
    });
}
