/* eslint-disable typescript/prefer-readonly-parameter-types -- the module context holds the SQLite handle */
/* eslint-disable import/max-dependencies -- what the route files share */
import type { BooksDeps } from "../../core/modules";
import { noClientReason } from "../../core/downloads/types";
import { CLIENT_SETTINGS } from "../../core/search-and-grab";
import { redirectWithFlash } from "../../ui/flash";
import { chosenId, defaultProfileId, libraryChoices } from "../../ui/library-choices";
import { htmlPage } from "../../ui/layout";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { ShellOptions } from "../../ui/layout";
import { errorPage, formValue } from "../../ui/routes/responses";
import type { BookFormat } from "../../core/books/repository";
import { MODULE_OF } from "./library";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { FormatChoice } from "./library";
import type { BooksService } from "./service";
import { FORMATS } from "./views";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { FormatFields } from "./views";

export type SubmittedForm = Awaited<ReturnType<Request["formData"]>>;

export const BOOKS_CRUMB = { href: "/books", label: "Books" };

export interface BookRoutesDeps {
  readonly context: BooksDeps;
  readonly service: BooksService;
}

export function show(
  { settings }: BooksDeps,
  body: string,
  { title, crumb, status }: { title: string; crumb?: ShellOptions["crumb"]; status?: number },
): Response {
  const response = htmlPage(body, {
    title,
    active: "/books",
    settings,
    ...(crumb === undefined ? {} : { crumb }),
  });
  return status === undefined
    ? response
    : new Response(response.body, { status, headers: response.headers });
}

export function bookNotFound({ settings }: BooksDeps): Response {
  return errorPage(
    { settings },
    "Book not found",
    "This book is not in the library.",
    404,
    { href: "/books", label: "Back to books" },
    "/books",
  );
}

export function sourceFailed(
  { settings, logger }: BooksDeps,
  error: unknown,
  back: { readonly href: string; readonly label: string },
): Response {
  logger.error("book lookup failed", {
    error: error instanceof Error ? error.message : String(error),
  });
  return errorPage(
    { settings },
    "Open Library did not answer",
    "Cevarr could not read this from Open Library. Try again in a moment.",
    502,
    back,
    "/books",
  );
}

/** What each format can be given, and what a submitted form chose. */
export function formatFields(
  context: BooksDeps,
  format: BookFormat,
  form?: SubmittedForm,
): FormatFields {
  const module = MODULE_OF[format];
  const choices = libraryChoices(context, module);
  const asked = (name: string): string | null =>
    form === undefined ? null : formValue(form, `${format}${name}`);
  return {
    format,
    ...choices,
    profileId: chosenId(asked("Profile"), choices.profiles) ?? defaultProfileId(module, choices),
    folderId: chosenId(asked("Folder"), choices.folders),
  };
}

export function allFormatFields(context: BooksDeps, form?: SubmittedForm): readonly FormatFields[] {
  return FORMATS.map((format) => formatFields(context, format, form));
}

export function chosenFormats(form: SubmittedForm): ReadonlySet<BookFormat> {
  const asked = new Set(form.getAll("format"));
  return new Set(FORMATS.filter((format) => asked.has(format)));
}

export function formatChoice(
  context: BooksDeps,
  format: BookFormat,
  form: SubmittedForm,
): FormatChoice {
  const { profileId, folderId } = formatFields(context, format, form);
  return { format, qualityProfileId: profileId, rootFolderId: folderId };
}

/** Says what was added, and whether it is being looked for. */
export function added(
  context: BooksDeps,
  { bookId, title, search }: { bookId: number; title: string; search: boolean },
): Response {
  const unable = search ? noClientReason(context.downloads.listDownloadClients()) : null;
  const searching = search ? " Searching for it now." : "";
  return redirectWithFlash(`/books/${String(bookId)}`, {
    type: "success",
    message: `Added "${title}".${unable === null ? searching : ` ${unable}`}`,
    ...(unable === null ? {} : { action: CLIENT_SETTINGS }),
  });
}
