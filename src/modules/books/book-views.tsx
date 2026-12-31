import type { BookFormat, BookRow } from "../../core/books/repository";
import type { BlockedImport } from "../../core/downloads/blocked-import";
import type { DownloadClientRow } from "../../core/downloads/types";
import type { ItemRow } from "../../core/library/repository";
import type { ItemStatus } from "../../core/releases/wanted";
import { noDownloadClientNotice } from "../../ui/client-notice";
import { downloadsBlock } from "../../ui/downloads-block";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { DownloadsBlockOptions } from "../../ui/downloads-block";
import { asString, badge, escapeHtml, formatBytes, manualSearchHref } from "../../ui/html";
import { librarySectionHead } from "../../ui/library-views";
import { replacementNoticeCard } from "../../ui/replacement-notice";
import type { ReplacementNotice } from "../../ui/replacement-notice";
import { waitingImports } from "../../ui/search-outcome";
import { menuLink, moreMenu } from "../../ui/title-parts";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { WaitingImport } from "../../ui/search-outcome";
import {
  checkbox,
  cover,
  description,
  errorLine,
  folderNotice,
  FORMAT_NAMES,
  formatBadge,
  formatSelects,
  languageChoice,
  languageLabel,
} from "./views";
// eslint-disable-next-line no-duplicate-imports, import/no-duplicates -- types are imported apart
import type { FormatFields, LanguageFields } from "./views";

export interface FormatFile {
  readonly relativePath: string;
  readonly size: number;
  readonly quality: string | null;
}

/** A format that was added. */
export interface AddedFormat {
  readonly format: BookFormat;
  readonly item: ItemRow;
  readonly status: ItemStatus;
  readonly files: readonly FormatFile[];
  readonly profile: string | null;
  readonly folder: string | null;
  /** The words a manual search starts with. */
  readonly query: string;
  readonly downloads: Parameters<typeof downloadsBlock>[0];
  readonly waiting: readonly WaitingImport[];
  /** Why the import of a finished download was refused. */
  readonly blocked: readonly BlockedImport[];
  readonly replacements?: readonly ReplacementNotice[];
}

export interface BookPageOptions {
  readonly book: BookRow;
  readonly added: readonly AddedFormat[];
  readonly missing: readonly FormatFields[];
  /** Whether the source can be read again. */
  readonly refreshable: boolean;
  readonly clients: readonly DownloadClientRow[];
  readonly silent: DownloadsBlockOptions["silent"];
  readonly timezone: string;
}

function seriesWords({ seriesName, seriesPosition }: BookRow): string {
  if (seriesName === null) {
    return "";
  }
  return seriesPosition === null ? seriesName : `${seriesName} #${seriesPosition}`;
}

function details({ book, refreshable }: BookPageOptions): string {
  const series = seriesWords(book);
  const id = String(book.id);
  return asString(
    <article class="card">
      {cover(book.coverId)}
      {librarySectionHead(book.title, undefined, { repeatsPageTitle: true })}
      {book.subtitle === "" ? undefined : <p>{escapeHtml(book.subtitle)}</p>}
      <dl class="facts">
        <dt class="facts__label">Author</dt>
        <dd class="facts__value">
          <a href={`/books/authors/${String(book.authorId)}`}>{escapeHtml(book.authorCredit)}</a>
        </dd>
        {series === "" ? undefined : (
          <>
            <dt class="facts__label">Series</dt>
            <dd class="facts__value">{escapeHtml(series)}</dd>
          </>
        )}
        {book.firstPublished === null ? undefined : (
          <>
            <dt class="facts__label">First published</dt>
            <dd class="facts__value">{String(book.firstPublished)}</dd>
          </>
        )}
        <dt class="facts__label">Book language</dt>
        <dd class="facts__value">
          {escapeHtml(languageLabel(book.language))}{" "}
          <a href={`/books/${id}/language`} aria-label="Change the book language">
            Change
          </a>
        </dd>
      </dl>
      {refreshable ? (
        <form method="post" action={`/books/${id}/refresh`} class="detail__actions mb-4">
          <button type="submit" class="button button--small">
            Refresh details
          </button>
        </form>
      ) : undefined}
      {description(book.overview)}
    </article>,
  );
}

function files(entries: readonly FormatFile[]): string {
  if (entries.length === 0) {
    return asString(<p class="text-muted">No file yet.</p>);
  }
  return asString(
    <ul class="book-files">
      {entries.map((file) =>
        asString(
          <li>
            <span class="release-name">{escapeHtml(file.relativePath)}</span>
            <span class="text-muted">
              {escapeHtml([file.quality ?? "", formatBytes(file.size)].filter((part) => part !== "").join(" · "))}
            </span>
          </li>,
        ),
      )}
    </ul>,
  );
}

function actions(book: BookRow, entry: AddedFormat): string {
  const { item, format } = entry;
  const base = `/${item.module}/${String(item.id)}`;
  const name = FORMAT_NAMES[format].toLowerCase();
  return asString(
    <div class="detail__actions">
      <form method="post" action={`${base}/auto-search`}>
        <button type="submit" class="button button--primary">
          Search and grab {name}
        </button>
      </form>
      <a class="button" href={escapeHtml(manualSearchHref(base, entry.query))}>
        Manual search
      </a>
      <a class="button" href={`${base}/edit`}>
        Edit
      </a>
      {entry.files.length === 0 ? undefined : (
        <a class="button button--danger-ghost" href={`${base}/files/delete`} aria-label={`Delete files for ${name}`}>
          Delete files
        </a>
      )}
      {moreMenu(
        asString(
          <form method="post" action={`/books/${String(book.id)}/formats/${String(item.id)}/monitor`}>
            <input type="hidden" name="monitor" value={String(!item.monitor)} />
            <button type="submit" class="button">
              {item.monitor ? "Stop monitoring" : "Monitor"}
            </button>
          </form>,
        ),
        menuLink(`${base}/rename`, "Rename files"),
        menuLink(`${base}/delete`, `Remove ${name}`, { danger: true }),
      )}
    </div>,
  );
}

function addedSection(options: BookPageOptions, entry: AddedFormat): string {
  const { book, clients, silent, timezone } = options;
  const { item, waiting, blocked } = entry;
  const failed = entry.downloads.some(({ status }) => status === "failed");
  return [
    asString(
      <article class="card" id={entry.format}>
        {librarySectionHead(FORMAT_NAMES[entry.format])}
        <p>
          {formatBadge({ status: entry.status, failed })}{" "}
          {badge(entry.item.monitor ? "monitored" : "paused", entry.item.monitor ? "Monitored" : "Not monitored")}
        </p>
        {files(entry.files)}
        <dl class="facts">
          <dt class="facts__label">Quality profile</dt>
          <dd class="facts__value">{escapeHtml(entry.profile ?? "None")}</dd>
          <dt class="facts__label">Root folder</dt>
          <dd class="facts__value">{escapeHtml(entry.folder ?? "None")}</dd>
        </dl>
        {actions(book, entry)}
      </article>,
    ),
    replacementNoticeCard(entry.replacements ?? []),
    waitingImports(waiting, blocked, `/${item.module}/${String(item.id)}/import`),
    downloadsBlock(entry.downloads, { clients, silent, timezone }),
  ].join("");
}

function missingSection(book: BookRow, fields: FormatFields): string {
  const name = FORMAT_NAMES[fields.format].toLowerCase();
  return asString(
    <article class="card" id={fields.format}>
      {librarySectionHead(FORMAT_NAMES[fields.format])}
      <p>{formatBadge(null)}</p>
      {folderNotice([fields])}
      <form method="post" action={`/books/${String(book.id)}/formats`} class="form form--wide">
        <input type="hidden" name="format" value={fields.format} />
        {formatSelects(fields)}
        {checkbox({ name: "search", label: "Search for it now", checked: true })}
        <button type="submit" class="button">
          Add {name}
        </button>
      </form>
    </article>,
  );
}

export function bookPage(options: BookPageOptions): string {
  return [
    details(options),
    // Said once for both formats.
    options.added.length === 0 ? "" : noDownloadClientNotice(options.clients),
    ...options.added.map((entry) => addedSection(options, entry)),
    ...options.missing.map((fields) => missingSection(options.book, fields)),
  ].join("");
}

export function languagePage(
  book: BookRow,
  { language, error }: { readonly language: LanguageFields; readonly error: string | null },
): string {
  const href = `/books/${String(book.id)}`;
  return asString(
    <article class="card">
      {librarySectionHead("Book language", undefined, { repeatsPageTitle: true })}
      <p class="text-muted">
        Releases are looked for in this language, under the title in it. Files already there stay.
      </p>
      {errorLine(error)}
      <form method="post" action={`${href}/language`} class="form form--wide">
        {languageChoice(language)}
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Change language
          </button>
          <a class="button button--ghost" href={href}>
            Cancel
          </a>
        </div>
      </form>
    </article>,
  );
}
