import {
  asString,
  badge,
  countOf,
  cx,
  emptyState,
  escapeHtml,
  FILE_NOT_LINKED,
  formatBytes,
  formatTime,
  stoppedBadge,
  timeElement,
  UNDO_NOTE,
} from "./html";
import { frames } from "./frames";
import type { Crumb } from "./layout";
import { viewSwitch } from "./list-view";
import type { ListView } from "./list-view";
import { releaseFactFields } from "./release-facts";
import { holdsSeries, itemPath, libraryFor } from "../core/libraries";
import type { LibraryModule } from "../core/libraries";
import { isRenameableMedia } from "../core/library/rename";
import type { ItemVersion } from "../core/library/versions";
import { NO_CLIENT_ID, noDownloadClientNotice, withoutClient } from "./client-notice";
import { NO_CLIENT, noClientReason } from "../core/downloads/types";
import type { DownloadClientRow } from "../core/downloads/types";
import type { IndexerProtocol } from "../core/indexers/types";
import { sinceLabel } from "../modules/downloads/display";
import { REASON_BLOCKLISTED } from "../core/releases";
import { indexerFailureSentence, PRESS_QUERY_LIMIT } from "../core/search-and-grab";

/** Words of the shared pages that differ between libraries. */
const WORDS: Record<LibraryModule, { readonly back: string; readonly search: string; readonly path: string }> = {
  movies: {
    back: "movies",
    search: "The Matrix 1080p",
    path: "/downloads/The Matrix (1999)/The.Matrix.1999.1080p.mkv",
  },
  tv: {
    back: "TV",
    search: "Breaking Bad S01E01",
    path: "/downloads/Show Name/Show.Name.S01E01.mkv",
  },
  anime: {
    back: "anime",
    search: "Frieren S01E01",
    path: "/downloads/Frieren/Frieren.S01E01.mkv",
  },
  music: {
    back: "music",
    search: "Radiohead OK Computer FLAC",
    path: "/downloads/Radiohead - OK Computer (1997) [FLAC]",
  },
  ebooks: {
    back: "ebooks",
    search: "Andy Weir Project Hail Mary EPUB",
    path: "/downloads/Andy Weir - Project Hail Mary (2021).epub",
  },
  audiobooks: {
    back: "audiobooks",
    search: "Andy Weir Project Hail Mary M4B",
    path: "/downloads/Andy Weir - Project Hail Mary (2021) [M4B]",
  },
};

export const FILTER_LABELS: Record<string, string> = {
  all: "All",
  monitored: "Monitored",
  wanted: "Wanted",
  missing: "No file, not wanted",
  downloading: "Downloading",
};

function libraryFilterUrl(options: {
  readonly module: LibraryModule;
  readonly filter: string;
  readonly query: string | null;
  readonly offset: number;
}): string {
  const { module, filter, query, offset } = options;
  const params = new URLSearchParams({ filter, offset: String(offset) });
  if (query !== null && query !== "") {
    params.set("query", query);
  }
  return `${libraryFor(module).basePath}?${params.toString()}`;
}

/** The cell that leads from a media file to its subtitles. */
export function subtitlesCell(file: { readonly id: number; readonly relativePath: string }): string {
  return asString(
    <td class="table__actions">
      <a
        class="button button--small"
        href={`/subtitles/files/${String(file.id)}`}
        aria-label={escapeHtml(`Open subtitles of ${file.relativePath}`)}
      >
        Open
      </a>
    </td>,
  );
}

/** A title the page heading already shows stays for assistive technology only. */
export function librarySectionHead(
  title: string,
  meta?: string,
  options: { readonly repeatsPageTitle?: boolean } = {},
): string {
  const hidden = options.repeatsPageTitle === true;
  const heading = asString(<h2 class={cx("card__title", hidden && "visually-hidden")}>{escapeHtml(title)}</h2>);
  // A hidden title with nothing beside it needs no row.
  if (meta === undefined && hidden) {
    return heading;
  }
  return asString(
    <div class="section-head">
      {heading}
      {meta === undefined ? undefined : <span class="section-head__meta">{escapeHtml(meta)}</span>}
    </div>,
  );
}

function libraryFilterChips(module: LibraryModule, filter: string, query: string | null): string {
  return asString(
    <nav class="chips" aria-label="Library filters">
      {Object.entries(FILTER_LABELS).map(([value, label]) =>
        asString(
          <a
            class={cx("chip", value === filter && "chip--current")}
            href={libraryFilterUrl({ module, filter: value, query, offset: 0 })}
            aria-current={value === filter ? "page" : undefined}
          >
            {escapeHtml(label)}
          </a>,
        ),
      )}
    </nav>,
  );
}

function libraryPagination(options: {
  readonly module: LibraryModule;
  readonly filter: string;
  readonly query: string | null;
  readonly offset: number;
  readonly limit: number;
  readonly total: number;
}): string {
  const { module, filter, query, offset, limit, total } = options;
  const pages = Math.max(1, Math.ceil(total / limit));
  const currentPage = Math.floor(offset / limit) + 1;
  const first = total === 0 ? 0 : offset + 1;
  const last = Math.min(offset + limit, total);
  const previous =
    currentPage > 1 ? libraryFilterUrl({ module, filter, query, offset: Math.max(0, offset - limit) }) : null;
  const next = currentPage < pages ? libraryFilterUrl({ module, filter, query, offset: offset + limit }) : null;
  return asString(
    <div class="pagination">
      <span class="pagination__status">
        Showing {String(first)}–{String(last)} of {String(total)} · page {String(currentPage)} of {String(pages)}
      </span>
      <span class="pagination__links">
        {previous === null ? undefined : (
          <a class="button button--small" href={previous}>
            Previous
          </a>
        )}
        {next === null ? undefined : (
          <a class="button button--small" href={next}>
            Next
          </a>
        )}
      </span>
    </div>,
  );
}

export interface LibraryListPageItem {
  readonly id: number;
  readonly title: string;
  /** Who it is by, for libraries where the title does not say it. */
  readonly by?: string;
  readonly year: number | null;
  readonly status: string;
  readonly monitor: boolean;
  readonly quality: string | null;
  readonly mediaFileId: number | null;
  /** Names of its further versions. */
  readonly versions?: readonly string[];
  /** Wanted episodes, shown beside the status; series only. */
  readonly missing?: number;
  /** A failed download is still the latest word on it. */
  readonly failed?: boolean;
  /** A series that is not searched until a file of it is linked. */
  readonly stopped?: boolean;
  /** The address of its poster or cover, for the grid. */
  readonly picture?: string | null;
}

export interface LibraryListPageOptions {
  readonly view: ListView;
  readonly title: string;
  readonly itemLabel: string;
  readonly itemLabelPlural: string;
  /** The add button, when it is not "Add a" and the item. */
  readonly addLabel?: string;
  /** False where the library has no add page; the button is left out. */
  readonly addable?: boolean;
  /** Links shown above the list. */
  readonly tabs?: string;
  readonly module: LibraryModule;
  readonly filter: string;
  readonly query: string | null;
  readonly items: readonly LibraryListPageItem[];
  readonly total: number;
  /** How many items the library holds, whatever the view. */
  readonly librarySize: number;
  readonly limit: number;
  readonly offset: number;
  readonly error: string | null;
  /** The download clients; "Search selected" is off while none is enabled. */
  readonly clients?: readonly Pick<DownloadClientRow, "enabled">[];
  /** The ids of the rows to show as selected. */
  readonly selected?: readonly string[];
}

/** Select all and Select none, in the bar and again in the fold that phones see. */
export function selectionButtons(extraClass?: string): string {
  const classes = cx("button button--ghost button--small", extraClass);
  return asString(
    <>
      <button type="button" class={classes} data-select-all>
        Select all
      </button>
      <button type="button" class={classes} data-select-none>
        Select none
      </button>
    </>,
  );
}

/** An item can take several searches, so a few rows can already reach the limit of a press. */
const ROWS_ALWAYS_SEARCHED = 3;

/**
 * How far one press of a search gets. It shows without the page script, which
 * hides it while too few rows are selected to reach the limit.
 */
export function searchLimitNote(): string {
  return asString(
    <span class="form__hint" data-search-limit={String(ROWS_ALWAYS_SEARCHED)}>
      At most {String(PRESS_QUERY_LIMIT)} searches per press.
    </span>,
  );
}

/**
 * What a whole-page selection can be widened to: everything the list's filter
 * matches, worked out when the form is sent. It shows only once the page script
 * has something to offer.
 */
export function selectMatching({ total, pageSize }: { readonly total: number; readonly pageSize: number }): string {
  if (total <= pageSize) {
    return "";
  }
  return asString(
    <div class="bulk-bar__matching" data-matching hidden>
      <input type="hidden" name="match" value="all" data-match-all disabled />
      <button
        type="button"
        class="button button--ghost button--small"
        data-select-matching={String(total)}
        aria-pressed="false"
        hidden
      >
        Select all {String(total)} that match
      </button>
    </div>,
  );
}

/**
 * A list's fields and selection tools. Phones show them behind one control, which
 * says what is active; wider screens show them as they are.
 */
export function listTools({
  label,
  active,
  content,
}: {
  readonly label: string;
  readonly active: readonly string[];
  readonly content: string;
}): string {
  return asString(
    <details class="list-tools">
      <summary class="list-tools__summary">
        {active.length === 0 ? label : escapeHtml(`${label}: ${active.join(", ")}`)}
      </summary>
      {content}
    </details>,
  );
}

/** Stops searching for everything wanted, in this library or all of them. */
function unmonitorWanted(current: LibraryModule): string {
  return asString(
    <form
      method="post"
      action="/settings/library/unmonitor-wanted"
      class="form form--inline form--wrap mt-4"
      data-confirm="Stop monitoring everything wanted in {module}?"
      data-confirm-detail={`They are no longer searched for or grabbed automatically.\n${UNDO_NOTE}`}
    >
      <input name="from" value={current} type="hidden" />
      <label class="visually-hidden" for="unmonitor-scope">
        Scope
      </label>
      <select id="unmonitor-scope" name="module" class="form__control">
        <option value="both" data-confirm-name="all libraries">
          All libraries
        </option>
        <option value={current} selected data-confirm-name={libraryFor(current).longLabel}>
          {`${libraryFor(current).longLabel} only`}
        </option>
      </select>
      <button type="submit" class="button button--small button--ghost">
        Unmonitor all wanted items
      </button>
    </form>,
  );
}

/** What a view holds, for saying that it holds nothing. */
const FILTERED: Readonly<Record<string, (plural: string) => string>> = {
  monitored: (plural) => `monitored ${plural}`,
  wanted: (plural) => `wanted ${plural}`,
  missing: (plural) => `${plural} without a file and not wanted`,
  downloading: (plural) => `downloading ${plural}`,
  available: (plural) => `available ${plural}`,
};

/** Says why a list has no rows, and where the rows are. */
function libraryEmptyState(options: LibraryListPageOptions, addLabel: string): string {
  const { module, itemLabel, itemLabelPlural: plural, filter, offset, total } = options;
  const query = options.query?.trim() ?? "";
  if (options.librarySize === 0) {
    return emptyState({
      title: `No ${plural} yet`,
      description: `${addLabel} and Cevarr will track ${plural} against your indexers.`,
      ...(options.addable === false
        ? {}
        : {
            action: {
              href: `${libraryFor(module).basePath}/add?query=${encodeURIComponent(query)}&filter=${encodeURIComponent(filter)}`,
              label: addLabel,
            },
          }),
    });
  }
  if (offset > 0 && total > 0) {
    return emptyState({
      title: `No ${plural} on this page`,
      description: "The list ends before it.",
      action: {
        href: libraryFilterUrl({ module, filter, query: options.query, offset: 0 }),
        label: "Show the first page",
      },
    });
  }
  const what = FILTERED[filter]?.(plural) ?? plural;
  return emptyState({
    title: query === "" ? `No ${what}` : `No ${what} match "${query}"`,
    description: `The library has ${countOf(options.librarySize, itemLabel, plural)}.`,
    action: { href: libraryFor(module).basePath, label: `Show all ${plural}` },
  });
}

export function selectBox(item: Pick<LibraryListPageItem, "id" | "title">, checked: boolean): string {
  return asString(
    <label class="table__check">
      <input
        name="ids"
        value={String(item.id)}
        type="checkbox"
        aria-label={`Select ${escapeHtml(item.title)}`}
        checked={checked ? true : undefined}
      />
    </label>,
  );
}

/** What stands beside a title: its status, and what needs a look. */
function itemMarks(module: LibraryModule, item: LibraryListPageItem): string {
  return asString(
    <>
      {badge(item.status)}
      {item.missing === undefined || item.missing === 0 ? undefined : (
        <span class="table__count">· {countOf(item.missing, "episode")}</span>
      )}
      {item.stopped === true ? (
        <a
          class="table__failed"
          href={itemPath(module, item.id)}
          aria-label={`${FILE_NOT_LINKED}: ${escapeHtml(item.title)}`}
        >
          {stoppedBadge()}
        </a>
      ) : undefined}
      {item.failed === true ? (
        <a
          class="table__failed"
          href={itemPath(module, item.id)}
          aria-label={`Download failed: ${escapeHtml(item.title)}`}
        >
          {badge("failed", "Download failed")}
        </a>
      ) : undefined}
    </>,
  );
}

function libraryFrames(module: LibraryModule, items: readonly LibraryListPageItem[], checked: Set<string>): string {
  return frames(
    items.map((item) => ({
      href: itemPath(module, item.id),
      title: item.title,
      picture: item.picture ?? null,
      icon: module,
      square: libraryFor(module).media === "audio",
      facts: [
        item.by ?? "",
        item.year === null ? "Year unknown" : String(item.year),
        [item.quality ?? "", ...(item.versions ?? [])].filter((part) => part !== "").join(" + "),
        item.monitor ? "" : "unmonitored",
      ],
      marks: itemMarks(module, item),
      select: selectBox(item, checked.has(String(item.id))),
    })),
  );
}

export function libraryListPage(options: LibraryListPageOptions): string {
  const {
    title,
    itemLabel,
    itemLabelPlural,
    module,
    filter,
    query,
    items,
    total,
    limit,
    offset,
    error,
    tabs,
    addLabel = `Add a ${itemLabel}`,
    addable = true,
    clients,
    selected = [],
  } = options;
  const noClient = clients !== undefined && noClientReason(clients) !== null;
  const checked = new Set(selected);

  const rows = items
    .map((item) =>
      asString(
        <tr>
          <td class="table__num">{selectBox(item, checked.has(String(item.id)))}</td>
          <td class="table__primary">
            <a href={itemPath(module, item.id)}>{escapeHtml(item.title)}</a>
            <span class="table__sub">
              {item.by === undefined ? undefined : `${escapeHtml(item.by)} · `}
              {item.year === null ? "Year unknown" : String(item.year)}
              {item.monitor ? undefined : " · unmonitored"}{" "}
            </span>
          </td>
          <td>{itemMarks(module, item)}</td>
          <td>
            {escapeHtml(item.quality ?? "—")}
            {item.versions === undefined || item.versions.length === 0 ? undefined : (
              <span class="table__sub">+ {escapeHtml(item.versions.join(", "))}</span>
            )}
          </td>
          <td class="table__num table__actions">
            <a href={itemPath(module, item.id)} class="button button--small">
              Open
            </a>
          </td>
        </tr>,
      ),
    )
    .join("");

  const itemLabelTitle = itemLabel.charAt(0).toUpperCase() + itemLabel.slice(1);

  const firstItem = items.at(0);
  const firstId = firstItem === undefined ? "" : String(firstItem.id);

  return asString(
    <article class="card bulk-list">
      {librarySectionHead(title, countOf(total, itemLabel, itemLabelPlural), {
        repeatsPageTitle: true,
      })}
      {tabs}
      {error === null ? undefined : (
        <p class="form__error" role="alert">
          {escapeHtml(error)}
        </p>
      )}
      <div class="toolbar toolbar--centered">
        {libraryFilterChips(module, filter, query)}
        {listTools({
          label: rows === "" ? "Search" : "Search and select",
          active: query === null || query.trim() === "" ? [] : [`"${query.trim()}"`],
          content: asString(
            <>
              <form method="get" action={libraryFor(module).basePath} class="form form--inline" role="search">
                <div class="form__field">
                  <label class="visually-hidden" for={`${module}-query`}>
                    Search {itemLabelPlural}
                  </label>
                  <input
                    id={`${module}-query`}
                    name="query"
                    class="form__control"
                    type="search"
                    value={query ?? ""}
                    placeholder={`Search ${itemLabelPlural}`}
                    autocomplete="off"
                  />
                  <input name="filter" value={filter} type="hidden" />
                </div>
                <button type="submit" class="button button--small">
                  Search
                </button>
              </form>
              {rows === "" ? undefined : selectionButtons("list-tools__select")}
              {filter === "wanted" && rows !== "" ? unmonitorWanted(module) : undefined}
            </>,
          ),
        })}
        <div class="toolbar__actions">
          {rows === "" ? undefined : viewSwitch(options.view, libraryFilterUrl({ module, filter, query, offset }))}
          {addable ? (
            <a
              class="button button--primary"
              href={`${libraryFor(module).basePath}/add?query=${encodeURIComponent(query ?? "")}&filter=${encodeURIComponent(filter)}`}
            >
              {addLabel}
            </a>
          ) : undefined}
        </div>
      </div>
      {rows === "" || clients === undefined || noClientReason(clients) === null ? undefined : (
        <div class="mt-4">{noDownloadClientNotice(clients, NO_CLIENT_ID)}</div>
      )}
      {/* A list that failed to load is not known to be empty. */}
      {rows === "" && error === null ? libraryEmptyState(options, addLabel) : undefined}
      {rows === ""
        ? undefined
        : asString(
            <form
              method="post"
              action={`${libraryFor(module).basePath}/${firstId}/monitor`}
              class="form form--wide mt-4"
              data-confirm-detail={UNDO_NOTE}
            >
              <input type="hidden" name="filter" value={escapeHtml(filter)} />
              {query === null ? undefined : <input type="hidden" name="query" value={escapeHtml(query)} />}
              {offset === 0 ? undefined : <input type="hidden" name="offset" value={String(offset)} />}
              <div class="toolbar__actions bulk-bar">
                <span class="selection-count">0 selected</span>
                {selectionButtons("bulk-bar__select")}
                <button
                  type="submit"
                  class="button button--small button--primary"
                  name="monitor"
                  value="true"
                  data-confirm-matching={`Monitor all ${String(total)} ${itemLabelPlural} that match?`}
                  data-confirm-label={`Monitor ${String(total)} items`}
                >
                  Monitor
                  <span class="bulk-bar__word"> selected</span>
                </button>
                <button
                  type="submit"
                  class="button button--small button--ghost"
                  name="monitor"
                  value="false"
                  data-confirm-matching={`Unmonitor all ${String(total)} ${itemLabelPlural} that match?`}
                  data-confirm-label={`Unmonitor ${String(total)} items`}
                >
                  Unmonitor
                  <span class="bulk-bar__word"> selected</span>
                </button>
                <button
                  type="submit"
                  class="button button--small"
                  formaction={`${libraryFor(module).basePath}/search-selected`}
                  data-bulk-action={noClient ? undefined : true}
                  {...withoutClient(noClient)}
                >
                  Search
                  <span class="bulk-bar__word"> selected</span>
                </button>
                <button
                  type="submit"
                  class="button button--small"
                  formaction={`${libraryFor(module).basePath}/edit-selected`}
                  data-bulk-action
                >
                  Edit
                  <span class="bulk-bar__word"> selected</span>
                </button>
                {isRenameableMedia(libraryFor(module).media) ? (
                  <button
                    type="submit"
                    class="button button--small"
                    formaction={`${libraryFor(module).basePath}/rename-selected`}
                    data-bulk-action
                  >
                    Rename
                    <span class="bulk-bar__word"> selected</span>
                  </button>
                ) : undefined}
                <button
                  type="submit"
                  class="button button--small button--danger-ghost"
                  formaction={`${libraryFor(module).basePath}/delete-files-selected`}
                  data-bulk-action
                >
                  Delete files
                </button>
                <button
                  type="submit"
                  class="button button--small button--danger-ghost"
                  formaction={`${libraryFor(module).basePath}/delete-selected`}
                  data-bulk-action
                >
                  Delete
                  <span class="bulk-bar__word"> selected</span>
                </button>
                {noClient ? undefined : searchLimitNote()}
                {selectMatching({ total, pageSize: limit })}
              </div>
              {options.view === "grid" ? (
                libraryFrames(module, items, checked)
              ) : (
                <div class="table-wrap table-wrap--library">
                  <table class="table">
                    <thead>
                      <tr>
                        <th class="table__num">Select</th>
                        <th class="table__primary">{itemLabelTitle}</th>
                        <th>Status</th>
                        <th>Quality</th>
                        <th class="table__num">Detail</th>
                      </tr>
                    </thead>
                    <tbody>{rows}</tbody>
                  </table>
                </div>
              )}
            </form>,
          )}
      {rows === "" && offset > 0 ? undefined : libraryPagination({ module, filter, query, offset, limit, total })}
    </article>,
  );
}

export function libraryAddPage(module: LibraryModule, tmdbApiKeyMasked: string, query: string | null = null): string {
  const { noun: itemLabel } = libraryFor(module);
  const itemLabelTitle = itemLabel.charAt(0).toUpperCase() + itemLabel.slice(1);
  return asString(
    <article class="card">
      {librarySectionHead(`Add ${itemLabelTitle}`, undefined, {
        repeatsPageTitle: true,
      })}
      <p class="text-muted">
        Search TMDB for a {itemLabel}. You choose the{" "}
        {holdsSeries(module) ? "root folder, quality profile and seasons" : "root folder and quality profile"} on the
        next step before anything is written to disk.
      </p>
      <form method="get" action={`${libraryFor(module).basePath}/add`} class="form form--wide mt-4" role="search">
        <div class="form__field">
          <label class="form__label" for="query">
            {itemLabelTitle} name
          </label>
          <input
            id="query"
            name="query"
            class="form__control"
            type="search"
            required
            autofocus
            autocomplete="off"
            placeholder={`e.g. ${holdsSeries(module) ? "Breaking Bad" : "The Matrix"}`}
            value={query ?? ""}
          />
          <p class="form__hint">Search is sent to TMDB only. Cevarr stores matches after you add them.</p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Search TMDB
          </button>
        </div>
      </form>
      <p class="form__hint mt-4">
        TMDB key: <span class="mono">{escapeHtml(tmdbApiKeyMasked === "" ? "not configured" : tmdbApiKeyMasked)}</span>{" "}
        · <a href="/settings?section=metadata">Configure metadata</a>
      </p>
    </article>,
  );
}

export function libraryAddErrorPage(module: LibraryModule, message: string, query: string | null = null): string {
  const { noun: itemLabel } = libraryFor(module);
  return asString(
    <article class="card">
      {librarySectionHead(`Add ${itemLabel}`, undefined, {
        repeatsPageTitle: true,
      })}
      <p class="form__error" role="alert">
        {escapeHtml(message)}
      </p>
      {query === null ? undefined : (
        <form method="get" action={`${libraryFor(module).basePath}/add`} class="form form--wide mt-4" role="search">
          <div class="form__field">
            <label class="form__label" for="query">
              {itemLabel.charAt(0).toUpperCase() + itemLabel.slice(1)} name
            </label>
            <input
              id="query"
              name="query"
              class="form__control"
              type="search"
              required
              autocomplete="off"
              value={escapeHtml(query)}
            />
          </div>
          <div class="form__actions">
            <button type="submit" class="button button--primary">
              Search again
            </button>
            <a href="/settings?section=metadata" class="button">
              Metadata settings
            </a>
          </div>
        </form>
      )}
      <div class="form__actions">
        {query === null ? (
          <a href={`${libraryFor(module).basePath}/add`} class="button button--primary">
            Try another search
          </a>
        ) : undefined}
      </div>
    </article>,
  );
}

export interface UnusedImportEntry {
  readonly key: string;
  readonly name: string;
  readonly path: string;
}

export interface LibraryImportFormPageOptions {
  readonly itemId: number;
  readonly itemTitle: string;
  readonly module: LibraryModule;
  readonly downloads: readonly {
    readonly id: number;
    readonly releaseTitle: string;
    readonly status: string;
    readonly savePath: string;
  }[];
  /** An unused download chosen from `/queue/unused` to import into this title. */
  readonly unusedEntry?: UnusedImportEntry | null;
  readonly error: string | null;
}

function importForm(options: {
  readonly action: string;
  readonly fieldId: string;
  readonly hiddenName: string;
  readonly hiddenValue: string;
  readonly label: string;
  readonly sourcePath: string;
  readonly placeholder: string;
}): string {
  const { action, fieldId, hiddenName, hiddenValue, label, sourcePath, placeholder } = options;
  return asString(
    <form method="post" action={action} class="form form--wide mt-4">
      <input name={hiddenName} value={escapeHtml(hiddenValue)} type="hidden" />
      <div class="form__field">
        <label class="form__label" for={fieldId}>
          {escapeHtml(label)}
        </label>
        <input
          id={fieldId}
          name="sourcePath"
          class="form__control"
          required
          value={escapeHtml(sourcePath)}
          aria-describedby={`${fieldId}-hint`}
          placeholder={placeholder}
        />
        <p class="form__hint" id={`${fieldId}-hint`}>
          A file or a directory, as Cevarr sees it. Directories are read with everything in them.
        </p>
      </div>
      <div class="form__actions">
        <button type="submit" class="button button--primary">
          Import
        </button>
      </div>
    </form>,
  );
}

export function libraryImportFormPage(options: LibraryImportFormPageOptions): string {
  const { itemId, itemTitle, module, downloads, unusedEntry = null, error } = options;
  const { noun } = libraryFor(module);
  const base = itemPath(module, itemId);
  const placeholder = `e.g. ${WORDS[module].path}`;
  const forms =
    unusedEntry === null
      ? downloads.map((download) =>
          importForm({
            action: `${base}/import`,
            fieldId: `source-path-${String(download.id)}`,
            hiddenName: "downloadId",
            hiddenValue: String(download.id),
            label: download.releaseTitle,
            sourcePath: download.savePath,
            placeholder,
          }),
        )
      : [
          importForm({
            action: `${base}/import`,
            fieldId: "source-path-unused",
            hiddenName: "unusedKey",
            hiddenValue: unusedEntry.key,
            label: unusedEntry.name,
            sourcePath: unusedEntry.path,
            placeholder,
          }),
        ];

  return asString(
    <article class="card">
      {librarySectionHead(`Manual import — ${itemTitle}`, undefined, { repeatsPageTitle: true })}
      {error === null ? undefined : (
        <p class="form__error" role="alert">
          {escapeHtml(error)}
        </p>
      )}
      {forms.length === 0
        ? emptyState({
            title: "Nothing to import",
            description: `No download of this ${noun} is waiting to be imported. Files that are already in the library folder are found by a scan.`,
          })
        : asString(
            <p class="text-muted">
              {unusedEntry === null
                ? `These downloads are complete. Cevarr places the files in the root folder of the ${noun} and records their quality.`
                : `Cevarr places the files from this download in the root folder of the ${noun} and records their quality.`}
            </p>,
          )}
      {forms}
    </article>,
  );
}

/** The part of an item a search was opened for. */
export interface SearchScope {
  /** The address and form field that carries it. */
  readonly field: "episode" | "season";
  readonly id: number;
  readonly label: string;
  /** What names it in the query, after the title. */
  readonly about: string;
  readonly onDisk: string;
  readonly backHref: string;
  /** The season it lies in, as a breadcrumb. */
  readonly season: Crumb;
}

/** A further version of an item. */
type NamedVersion = Pick<ItemVersion, "id" | "name">;

interface FormPart {
  readonly scope?: SearchScope | undefined;
  /** Null or absent for the item's own version. */
  readonly version?: NamedVersion | null | undefined;
}

/** The fields that carry the part of an item a search is for. */
export function partFields({ scope, version }: FormPart): [string, string][] {
  return [
    ...(scope === undefined ? [] : [[scope.field, String(scope.id)] satisfies [string, string]]),
    ...(version === undefined || version === null ? [] : [["version", String(version.id)] satisfies [string, string]]),
  ];
}

/** Names that part above a form. */
export function partLines({ scope, version }: FormPart): string {
  const lines = [
    ...(scope === undefined ? [] : [scope.label]),
    ...(version === undefined || version === null ? [] : [`Version: ${version.name}`]),
  ];
  return lines
    .map((line) =>
      asString(
        <p class="mt-4">
          <strong>{escapeHtml(line)}</strong>
        </p>,
      ),
    )
    .join("");
}

function hiddenFields(fields: readonly (readonly [string, string])[]): string {
  return fields
    .map(([name, value]) => asString(<input name={name} value={escapeHtml(value)} type="hidden" />))
    .join("");
}

export interface LibraryManualSearchPageOptions {
  readonly module: LibraryModule;
  readonly itemId: number;
  readonly itemTitle: string;
  readonly query: string | null;
  /** Fills the search field before the first search. */
  readonly suggestion: string;
  /** The indexers that did not answer this search. */
  readonly failedIndexers?: readonly string[];
  /** The indexers that were still searching when the page was shown. */
  readonly pendingIndexers?: readonly string[];
  /** No indexer answered, so nothing is known about what exists. */
  readonly unanswered?: boolean;
  /** The zone release dates are shown in. */
  readonly timezone: string;
  /** The wanted list the search was opened from. */
  readonly wantedBack?: string | null;
  /** When the shown results were found, if they are remembered from an earlier search. */
  readonly searchedAt?: Date | undefined;
  /** The release whose grab failed. */
  readonly failed?: { readonly title: string; readonly link: string } | null;
  readonly results: readonly {
    readonly title: string;
    readonly resolution: string | null;
    readonly source: string | null;
    readonly codec: string | null;
    readonly hdr: string | null;
    readonly language: string | null;
    /** The languages it is shown under. */
    readonly languageKeys: readonly string[];
    /** Languages it may have, though its title does not name them. */
    readonly maybeLanguages: readonly string[];
    readonly releaseGroup: string | null;
    readonly accepted: boolean;
    readonly reason: string | null;
    readonly customFormatScore: number;
    readonly matchedFormats: readonly string[];
    readonly seeders: number;
    readonly peers: number;
    readonly size: number;
    readonly publishDate: string | null;
    readonly indexer: string;
    readonly indexerId?: number | null;
    readonly protocol?: IndexerProtocol;
    readonly link: string | null;
    /** Whether it is grabbed already or, for a rejected release, can be grabbed anyway. */
    readonly override?: "offer" | "queued" | null;
  }[];
  /** Languages to filter the results by, best first; empty for no filter. */
  readonly languages: readonly {
    readonly key: string;
    readonly label: string;
    readonly count: number;
  }[];
  readonly error: string | null;
  /** With none enabled, nothing is offered for grabbing. */
  readonly clients: readonly Pick<DownloadClientRow, "enabled">[];
  readonly profile: {
    readonly name: string;
    readonly qualities: readonly { readonly resolution: string; readonly source: string }[];
    readonly cutoff: number;
  } | null;
  /** What the item's files are now, in a sentence. */
  readonly onDisk: string;
  readonly scope?: SearchScope;
  readonly version?: NamedVersion | null;
}

const SORT_CHOICES: readonly (readonly [string, string])[] = [
  ["", "Best match"],
  ["size:desc", "Largest first"],
  ["size:asc", "Smallest first"],
  ["published:desc", "Newest first"],
  ["published:asc", "Oldest first"],
  ["score:desc", "Highest score"],
  ["score:asc", "Lowest score"],
  ["seeders:desc", "Most seeders"],
  ["seeders:asc", "Fewest seeders"],
  ["peers:desc", "Most peers"],
  ["peers:asc", "Fewest peers"],
  ["quality:desc", "Highest quality"],
  ["quality:asc", "Lowest quality"],
  ["decision:desc", "Accepted first"],
  ["decision:asc", "Rejected first"],
];

function languageChips({
  languages,
  results,
}: Pick<LibraryManualSearchPageOptions, "languages" | "results">): string | undefined {
  if (languages.length === 0) {
    return undefined;
  }
  const chips = [{ key: "", label: "All", count: results.length }, ...languages];
  return asString(
    <div class="chips" role="group" aria-label="Filter by language">
      {chips.map(({ key, label, count }) =>
        asString(
          <button
            type="button"
            class="chip"
            data-language={escapeHtml(key)}
            aria-pressed={key === "" ? "true" : "false"}
          >
            {escapeHtml(label)} <span class="chip__count">{String(count)}</span>
          </button>,
        ),
      )}
    </div>,
  );
}

/** The profile in one sentence, with the ranked table behind a disclosure. */
function profileSummary(module: LibraryModule, profile: LibraryManualSearchPageOptions["profile"]): string {
  if (profile === null) {
    return asString(
      <p class="text-muted mt-4">No quality profile assigned to this item. Add one in settings to rank releases.</p>,
    );
  }
  const names = profile.qualities.map(({ resolution, source }) => escapeHtml(`${resolution} ${source}`));
  const cutoff = names[profile.cutoff] ?? `rank ${String(profile.cutoff + 1)}`;
  return asString(
    <div class="profile-summary mt-4">
      <p>
        Quality profile: <strong>{escapeHtml(profile.name)}</strong>. Allowed, in order: {names.join(", ")}. Quality
        cutoff: {cutoff}.
      </p>
      <details>
        <summary>Profile details</summary>
        <div class="table-wrap">
          <table class="table">
            <thead>
              <tr>
                <th class="table__num">#</th>
                <th>{libraryFor(module).qualityLabels.resolution}</th>
                <th>{libraryFor(module).qualityLabels.source}</th>
              </tr>
            </thead>
            <tbody>
              {profile.qualities.map((quality, index) =>
                asString(
                  <tr>
                    <td class="table__num table__mono">{String(index + 1)}</td>
                    <td>{escapeHtml(quality.resolution)}</td>
                    <td>{escapeHtml(quality.source)}</td>
                  </tr>,
                ),
              )}
            </tbody>
          </table>
        </div>
        <p class="form__hint">
          A release below the quality cutoff is grabbed on its own only when there is no file, after its delay if it has
          one. A file below it is replaced once a release at or above it appears.
        </p>
      </details>
    </div>,
  );
}

/** Works in the browser, as another request would ask the indexers again. */
function releaseFilters(options: Pick<LibraryManualSearchPageOptions, "languages" | "results">): string | undefined {
  if (options.results.length === 0) {
    return undefined;
  }
  return asString(
    <div data-release-controls hidden>
      {languageChips(options)}
      <div class="release-tools__fields">
        <div class="form__field">
          <label class="form__label" for="release-text">
            Filter titles
          </label>
          <input id="release-text" class="form__control" type="search" autocomplete="off" data-release-text />
        </div>
        <div class="form__field">
          <label class="form__label" for="release-sort">
            Sort by
          </label>
          <select id="release-sort" class="form__control" data-release-sort>
            {SORT_CHOICES.map(([value, label]) => asString(<option value={value}>{label}</option>))}
          </select>
        </div>
        <label class="release-tools__check">
          <input type="checkbox" data-release-hide-rejected /> Hide rejected
        </label>
      </div>
    </div>,
  );
}

function failedIndexersLine(names: readonly string[]): string {
  return indexerFailureSentence(
    names.map((name) => escapeHtml(name)),
    asString(<a href="/settings?section=indexers">Settings → Indexers</a>),
  );
}

function pendingIndexersLine(names: readonly string[]): string {
  return `Still searching ${names.join(", ")}. Search again in a moment to add their releases.`;
}

/** What stands where the releases would, when there are none. */
function noReleases({
  query,
  failedIndexers = [],
  pendingIndexers = [],
  unanswered = false,
}: LibraryManualSearchPageOptions): string {
  const asked = query?.trim() ?? "";
  if (asked === "") {
    return emptyState({
      title: "No search yet",
      description: "Search with the words above, or change them first.",
    });
  }
  const failure =
    failedIndexers.length === 0
      ? ""
      : asString(
          <p class="form__error mb-2" role="alert">
            {failedIndexersLine(failedIndexers)}
          </p>,
        );
  if (pendingIndexers.length > 0) {
    return `${failure}${emptyState({
      title: "No releases yet",
      description: pendingIndexersLine(pendingIndexers),
    })}`;
  }
  const empty = unanswered
    ? { title: "Search failed", description: "No indexer answered, so there are no releases." }
    : {
        title: "No releases found",
        description: `Nothing matched "${asked}". Try a shorter query or check indexer health.`,
      };
  return `${failure}${emptyState(empty)}`;
}

/** How many releases there are, who did not answer, and why none of them can be grabbed. */
function releaseStatus({
  results,
  clients,
  failedIndexers = [],
  pendingIndexers = [],
}: LibraryManualSearchPageOptions): string | undefined {
  if (results.length === 0) {
    return undefined;
  }
  const unable = noClientReason(clients);
  return asString(
    <div class="release-tools__status">
      <p class="form__hint" role="status" data-release-count>
        {results.length === 1 ? "1 release" : `${String(results.length)} releases`}
      </p>
      {failedIndexers.length === 0 ? undefined : (
        <p class="release-tools__reason" role="status">
          {failedIndexersLine(failedIndexers)}
        </p>
      )}
      {pendingIndexers.length === 0 ? undefined : (
        <p class="form__hint" role="status">
          {escapeHtml(pendingIndexersLine(pendingIndexers))}
        </p>
      )}
      {unable === null ? undefined : (
        <p class="release-tools__reason" id={NO_CLIENT_ID}>
          {NO_CLIENT} <a href="/settings?section=download-clients">Open download clients</a>
        </p>
      )}
    </div>,
  );
}

/** The profile and the filters in one closed disclosure, with the count under it. */
function releaseTools(options: LibraryManualSearchPageOptions): string {
  const { module, profile } = options;
  const name = profile === null ? "No quality profile" : `Quality profile: ${profile.name}`;
  return asString(
    <div class="release-tools" data-release-tools="release-details">
      <details class="release-options" data-release-options>
        <summary>
          <span data-release-lead></span>
          {escapeHtml(name)}
          <span data-release-active></span>
        </summary>
        {profileSummary(module, profile)}
        {releaseFilters(options)}
      </details>
      {releaseStatus(options)}
    </div>,
  );
}

function sortHeader(key: string, label: string, classes = "table__num"): string {
  return asString(
    <th class={classes} aria-sort="none">
      <button type="button" class="sort-button" data-sort-key={key}>
        {label}{" "}
        <span class="sort-arrow" aria-hidden="true">
          ↕
        </span>
      </button>
    </th>,
  );
}

function publishedCell(publishDate: string | null, timezone: string): string {
  const time = publishDate === null ? Number.NaN : Date.parse(publishDate);
  const known = publishDate !== null && Number.isFinite(time);
  return asString(
    <td class="table__num" data-sort-value={known ? String(time) : ""}>
      {known ? timeElement(publishDate, timezone) : "—"}
      {known ? asString(<span class="table__sub">{sinceLabel(publishDate, Date.now())}</span>) : undefined}
    </td>,
  );
}

/** Nobody seeds a usenet post: how old it is says how likely it is still there. */
function seedersCell({
  protocol,
  seeders,
  publishDate,
}: Pick<LibraryManualSearchPageOptions["results"][number], "protocol" | "seeders" | "publishDate">): string {
  return protocol === "usenet"
    ? asString(
        <td class="table__num" data-sort-value="">
          {publishDate === null ? "—" : escapeHtml(sinceLabel(publishDate, Date.now()))}
          <span class="table__sub">Usenet</span>
        </td>,
      )
    : asString(
        <td class="table__num table__mono" data-sort-value={String(seeders)}>
          {String(seeders)}
        </td>,
      );
}

function languageLine(language: string | null, maybe: readonly string[]): string | undefined {
  const parts = [
    ...(language === null ? [] : [language]),
    ...(maybe.length === 0 ? [] : [`may include ${maybe.join(" or ")}`]),
  ];
  return parts.length === 0 ? undefined : asString(<span class="table__sub">{escapeHtml(parts.join(" · "))}</span>);
}

/** What a release form carries back to the server, every value escaped. */
export function releaseFields(
  release: FormPart & {
    readonly itemId: number;
    readonly title: string;
    readonly link: string | null;
    readonly indexerId?: number | null;
  },
): string {
  const { itemId, title, link, indexerId } = release;
  return hiddenFields([
    ["itemId", String(itemId)],
    ...partFields(release),
    ["title", title],
    ["link", link ?? ""],
    ["indexerId", indexerId === undefined || indexerId === null ? "" : String(indexerId)],
  ]);
}

/** Carries the wanted list to come back to. */
export function returnField(back: string | null | undefined): string {
  return back === null || back === undefined
    ? ""
    : asString(<input type="hidden" name="return" value={escapeHtml(back)} />);
}

/** Grab for an accepted release; for a rejected one, grab anyway where that is possible. */
function releaseAction(
  { module, itemId, scope, version, query, clients, wantedBack }: LibraryManualSearchPageOptions,
  release: LibraryManualSearchPageOptions["results"][number],
): string {
  const { accepted, override } = release;
  // An accepted release that would be a step down is confirmed like a rejected one.
  const direct = accepted && override !== "offer";
  if (override === "queued") {
    return asString(<span class="text-muted">Already grabbed</span>);
  }
  if (!accepted && override !== "offer") {
    return asString(<span class="text-muted">—</span>);
  }
  const buttonClass = `button button--small ${direct ? "button--primary" : "button--ghost"}`;
  const label = direct ? "Grab" : "Grab anyway";
  if (noClientReason(clients) !== null) {
    return asString(
      <button type="button" class={buttonClass} {...withoutClient(true)}>
        {label}
      </button>,
    );
  }
  return asString(
    <form
      method="post"
      action={direct ? `${libraryFor(module).basePath}/grab` : `${libraryFor(module).basePath}/grab/anyway`}
    >
      {releaseFields({ ...release, itemId, scope, version })}
      {releaseFactFields(release)}
      {returnField(wantedBack)}
      <input name="query" value={escapeHtml(query ?? "")} type="hidden" />
      <button type="submit" class={buttonClass}>
        {label}
      </button>
    </form>,
  );
}

export function libraryManualSearchPage(options: LibraryManualSearchPageOptions): string {
  const { module, itemId, itemTitle, query, suggestion, results, error } = options;
  const { searchedAt, failed } = options;
  const failedAt = results.findIndex(({ title, link }) => failed?.title === title && failed.link === (link ?? ""));

  const rows = results
    .map((release, index) =>
      asString(
        <tr
          id={index === failedAt ? "failed-release" : undefined}
          data-languages={escapeHtml(release.languageKeys.join(" "))}
          data-title={escapeHtml(release.title)}
        >
          <td class="table__title">
            <div class="table__long">
              {escapeHtml(release.title)}
              {languageLine(release.language, release.maybeLanguages)}
              {index === failedAt ? <span class="table__sub">{badge("failed", "Grab failed")}</span> : undefined}
            </div>
          </td>
          <td data-sort-value={escapeHtml(release.resolution ?? "")}>
            {escapeHtml(release.resolution ?? "—")}
            <span class="table__sub">{escapeHtml(release.source ?? "—")}</span>
          </td>
          <td class="table__num table__mono" data-sort-value={release.size > 0 ? String(release.size) : ""}>
            {release.size > 0 ? formatBytes(release.size) : "—"}
          </td>
          {publishedCell(release.publishDate, options.timezone)}
          <td>{escapeHtml(release.indexer)}</td>
          {seedersCell(release)}
          <td data-sort-value={release.accepted ? "1" : "0"}>
            <span data-rejected={release.accepted ? undefined : ""}>
              {release.accepted ? badge("available", "Accepted") : badge("failed", "Rejected")}
            </span>
            {release.reason === null ? undefined : <span class="table__sub">{escapeHtml(release.reason)}</span>}
            {release.reason === REASON_BLOCKLISTED ? (
              <a class="table__sub" href="/settings?section=blocklist">
                Blocked releases
              </a>
            ) : undefined}
          </td>
          <td class="table__num table__mono table__detail" data-sort-value={String(release.customFormatScore)}>
            {String(release.customFormatScore)}
            {release.matchedFormats.length === 0 ? undefined : (
              <span class="table__sub">{escapeHtml(release.matchedFormats.join(", "))}</span>
            )}
          </td>
          <td
            class="table__num table__mono table__detail"
            data-sort-value={release.protocol === "usenet" ? "" : String(release.peers)}
          >
            {release.protocol === "usenet" ? "—" : String(release.peers)}
          </td>
          <td class="table__mono table__detail">
            {escapeHtml(release.codec ?? "—")}
            {release.hdr === null ? undefined : <span class="table__sub">{escapeHtml(release.hdr)}</span>}
          </td>
          <td class="table__detail">{escapeHtml(release.releaseGroup ?? "—")}</td>
          <td class="table__actions">{releaseAction(options, release)}</td>
        </tr>,
      ),
    )
    .join("");

  // With results, the reason stands beside their count.
  const notice = results.length === 0 ? noDownloadClientNotice(options.clients) : "";
  const card = asString(
    <article class="card">
      {librarySectionHead(itemTitle, undefined, { repeatsPageTitle: true })}
      {error === null ? undefined : (
        <p class="form__error" role="alert" id="search-query-error">
          {escapeHtml(error)}
        </p>
      )}
      {partLines(options)}
      <form
        method="get"
        action={`${itemPath(module, itemId)}/search`}
        class="form form--wide release-search mt-4"
        role="search"
      >
        {hiddenFields(partFields(options))}
        {returnField(options.wantedBack)}
        <div class="form__field">
          <label class="form__label" for="query">
            Search query
          </label>
          <input
            id="query"
            name="query"
            class="form__control"
            required
            aria-invalid={error === null ? undefined : "true"}
            aria-describedby={error === null ? undefined : "search-query-error"}
            type="search"
            value={escapeHtml(query ?? suggestion)}
            placeholder={`e.g. ${WORDS[module].search}`}
          />
          <p class="form__hint">Passed to every enabled indexer. Accepted releases sort first.</p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Search indexers
          </button>
        </div>
      </form>
      {searchedAt === undefined ? undefined : (
        <p class="form__hint">{`Results from ${formatTime(searchedAt, options.timezone)}`}</p>
      )}
      <p class="mt-4">{escapeHtml(options.onDisk)}</p>
      <h3 class="form__legend mt-4">Releases</h3>
      {releaseTools(options)}
      <div data-release-empty hidden>
        {emptyState({
          title: "No releases match",
          description: "The filters hide every release.",
        })}
        <button type="button" class="button button--ghost" data-release-clear>
          Clear filters
        </button>
      </div>
      {results.length === 0
        ? noReleases(options)
        : asString(
            <div class="table-wrap table-wrap--cards">
              <button
                type="button"
                class="button button--ghost button--small mb-2"
                data-details-toggle
                aria-expanded="false"
                aria-controls="release-details"
              >
                Show details
              </button>
              <table class="table" id="release-details">
                <thead>
                  <tr>
                    <th>Release</th>
                    {sortHeader("quality", "Quality")}
                    {sortHeader("size", "Size")}
                    {sortHeader("published", "Published")}
                    <th>Indexer</th>
                    {sortHeader("seeders", "Seeders")}
                    {sortHeader("decision", "Decision")}
                    {sortHeader("score", "CF score", "table__num table__detail")}
                    {sortHeader("peers", "Peers", "table__num table__detail")}
                    <th class="table__detail">Codec</th>
                    <th class="table__detail">Group</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>{rows}</tbody>
              </table>
            </div>,
          )}
      {options.wantedBack === null || options.wantedBack === undefined ? undefined : (
        <p class="form__hint mt-4">
          <a class="back-link" href={escapeHtml(options.wantedBack)}>
            Back to Wanted
          </a>
        </p>
      )}
    </article>,
  );
  return `${notice}${card}`;
}
