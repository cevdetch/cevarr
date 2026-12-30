import { itemPath, libraryFor } from "../../core/libraries";
import type { LibraryModule } from "../../core/libraries";
import type { LastSearches } from "../../core/search-outcomes";
import type { WantedEntry } from "../../core/wanted-list";
import { librarySectionHead, listTools, searchLimitNote, selectionButtons, selectMatching } from "../library-views";
import { withoutClient } from "../client-notice";
import {
  asString,
  countOf,
  cx,
  emptyState,
  episodeCode,
  episodeHref,
  escapeHtml,
  formatDate,
  manualSearchHref,
  UNDO_NOTE,
} from "../html";
import { OWN_VERSION } from "../search-part";
import { episodeSearchText, lastSearchText } from "../search-outcome";

export const WANTED_PAGE_SIZE = 25;

export type WantedSort = "date" | "title";

/** What the address of the list says. */
export interface WantedView {
  /** Null for every library. */
  readonly kind: LibraryModule | null;
  readonly query: string;
  readonly sort: WantedSort;
  readonly offset: number;
}

const KIND_LABELS: Readonly<Record<LibraryModule, string>> = {
  movies: "Movies",
  tv: "TV",
  anime: "Anime",
  music: "Music",
  ebooks: "Ebooks",
  audiobooks: "Audiobooks",
};

const ROW_KINDS: Readonly<Record<LibraryModule, string>> = {
  movies: "Movie",
  tv: "Episode",
  anime: "Anime episode",
  music: "Album",
  ebooks: "Ebook",
  audiobooks: "Audiobook",
};

function wantedHref({ kind, query, sort, offset }: WantedView): string {
  const params = new URLSearchParams();
  if (kind !== null) {
    params.set("kind", kind);
  }
  if (query !== "") {
    params.set("query", query);
  }
  if (sort !== "date") {
    params.set("sort", sort);
  }
  if (offset > 0) {
    params.set("offset", String(offset));
  }
  const search = params.toString();
  return search === "" ? "/wanted" : `/wanted?${search}`;
}

function placeName({ title, episode }: WantedEntry): string {
  return episode === null ? title : `${title} ${episodeCode(episode.seasonNumber, episode.episodeNumber)}`;
}

export function entryName(entry: WantedEntry): string {
  return entry.version === null ? placeName(entry) : `${placeName(entry)} (${entry.version.name})`;
}

/** The episode under the name of its series, which screen readers still hear. */
function shortName({ title, episode }: WantedEntry): string {
  return episode === null
    ? escapeHtml(title)
    : asString(
        <>
          <span class="visually-hidden">{escapeHtml(title)} </span>
          {episodeCode(episode.seasonNumber, episode.episodeNumber)}
        </>,
      );
}

function rowId({ itemId, episode, version }: WantedEntry): string {
  const id = episode === null ? `wanted-${String(itemId)}` : `wanted-${String(itemId)}-${String(episode.id)}`;
  return version === null ? id : `${id}-v${String(version.id)}`;
}

export function entryKey({ itemId, episode, version }: WantedEntry): string {
  const key = episode === null ? `item:${String(itemId)}` : `episode:${String(episode.id)}`;
  return version === null ? key : `${key}:${String(version.id)}`;
}

function searchCell(
  { itemId, episode }: WantedEntry,
  searches: ReadonlyMap<number, LastSearches>,
  timeZone: string,
): string {
  const found = searches.get(itemId);
  if (episode === null) {
    return lastSearchText(found?.item ?? null, timeZone);
  }
  const search = found?.episodes.get(episode.id);
  return search === undefined ? lastSearchText(null, timeZone) : episodeSearchText(search, timeZone);
}

interface RowOptions {
  /** Whether the row stands under the name of its series. */
  readonly grouped: boolean;
  readonly searches: ReadonlyMap<number, LastSearches>;
  readonly timeZone: string;
  /** The address of the list, without an anchor. */
  readonly here: string;
  readonly selected: ReadonlySet<string>;
  /** No download client is enabled, so nothing can be searched and grabbed. */
  readonly noClient: boolean;
}

/** The anchor is the row to come back to: one that is searched for may leave the list. */
function row(entry: WantedEntry, anchor: string, options: RowOptions): string {
  const { grouped, searches, timeZone, here, selected, noClient } = options;
  const { itemId, module, episode, version } = entry;
  const itemHref = itemPath(module, itemId);
  const href = episode === null ? itemHref : episodeHref(itemHref, episode.seasonId, episode.id);
  const search = manualSearchHref(
    itemHref,
    entry.query,
    episode === null ? undefined : ["episode", episode.id],
    version === null ? undefined : ["version", version.id],
  );
  const manual = `${search}&${new URLSearchParams({ return: `${here}#${anchor}` }).toString()}`;
  const name = entryName(entry);
  const searched = searchCell(entry, searches, timeZone);
  const never = searched === lastSearchText(null, timeZone);
  return asString(
    <tr id={rowId(entry)} class={grouped ? "table__grouped" : undefined} role="row">
      <td class="table__num" role="cell">
        <label class="table__check">
          <input
            type="checkbox"
            name="ids"
            value={entryKey(entry)}
            form="wanted-bulk"
            data-group={grouped ? String(itemId) : undefined}
            checked={selected.has(entryKey(entry))}
            aria-label={`Select ${escapeHtml(name)}`}
          />
        </label>
      </td>
      <td class="table__title" role="cell">
        <a href={href}>{grouped ? shortName(entry) : escapeHtml(placeName(entry))}</a>
        {version === null ? undefined : <span class="table__sub">Version: {escapeHtml(version.name)}</span>}
        {episode === null || episode.title === "" ? undefined : (
          <span class="table__sub">{escapeHtml(episode.title)}</span>
        )}
      </td>
      <td role="cell">{ROW_KINDS[module]}</td>
      <td class="table__mono" role="cell">
        {escapeHtml(formatDate(entry.date))}
      </td>
      <td class={cx("table__long", never && "wide-only")} role="cell">
        {escapeHtml(searched)}
      </td>
      <td class="table__actions" role="cell">
        <form method="post" action={`${itemHref}/auto-search`}>
          {episode === null ? undefined : <input type="hidden" name="episode" value={String(episode.id)} />}
          {libraryFor(module).keepsVersions ? (
            <input type="hidden" name="version" value={version === null ? OWN_VERSION : String(version.id)} />
          ) : undefined}
          <input type="hidden" name="return" value={escapeHtml(`${here}#${anchor}`)} />
          <button
            type="submit"
            class="button button--small"
            aria-label={`Search and grab ${escapeHtml(name)}`}
            {...withoutClient(noClient)}
          >
            Search and grab
          </button>
        </form>
        <a
          class="button button--small button--ghost"
          href={manual}
          aria-label={`Manual search for ${escapeHtml(name)}`}
        >
          Manual search
        </a>
      </td>
    </tr>,
  );
}

/** The heading over the episodes of one series that are on this page. */
function seriesHeading(entry: WantedEntry, shown: number, wanted: number): string {
  const { itemId, module, title } = entry;
  const episodes = countOf(wanted, "episode", "episodes");
  return asString(
    <tr class="table__group" role="row">
      <td colspan="6" role="cell">
        <div class="table__group-head">
          <h3 class="table__group-title">
            <a href={`${libraryFor(module).basePath}/${String(itemId)}`}>{escapeHtml(title)}</a>
          </h3>
          <span class="table__group-count">
            {shown < wanted ? `${String(shown)} of ${episodes} on this page` : episodes}
          </span>
          <button
            type="button"
            class="button button--small button--ghost"
            data-select-group={String(itemId)}
            aria-label={`Select the episodes shown: ${escapeHtml(title)}`}
            hidden
          >
            Select shown
          </button>
        </div>
      </td>
    </tr>,
  );
}

function chips(view: WantedView, counts: ReadonlyMap<LibraryModule, number>): string {
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
  const options = [
    { kind: null, label: "All", count: total },
    ...[...counts].map(([kind, count]) => ({ kind, label: KIND_LABELS[kind], count })),
  ];
  return asString(
    <nav class="chips" aria-label="Kind">
      {options.map(({ kind, label, count }) =>
        asString(
          <a
            class={cx("chip", kind === view.kind && "chip--current")}
            href={escapeHtml(wantedHref({ ...view, kind, offset: 0 }))}
            aria-current={kind === view.kind ? "page" : undefined}
          >
            {label} <span class="chip__count">{String(count)}</span>
          </a>,
        ),
      )}
    </nav>,
  );
}

function filterForm({ kind, query, sort }: WantedView): string {
  return asString(
    <form method="get" action="/wanted" class="form form--inline" role="search">
      <div class="form__field">
        <label class="visually-hidden" for="wanted-query">
          Filter by title
        </label>
        <input
          id="wanted-query"
          name="query"
          class="form__control"
          type="search"
          value={escapeHtml(query)}
          placeholder="Filter by title"
          autocomplete="off"
        />
        {kind === null ? undefined : <input type="hidden" name="kind" value={kind} />}
      </div>
      <div class="form__field">
        <label class="visually-hidden" for="wanted-sort">
          Sort by
        </label>
        <select id="wanted-sort" name="sort" class="form__control">
          <option value="date" selected={sort === "date"}>
            Newest first
          </option>
          <option value="title" selected={sort === "title"}>
            Title
          </option>
        </select>
      </div>
      <button type="submit" class="button button--small">
        Apply
      </button>
    </form>,
  );
}

function bulkForm(
  here: string,
  { total, searchable, noClient }: Pick<WantedListOptions, "total" | "searchable" | "noClient">,
): string {
  return asString(
    <form
      id="wanted-bulk"
      method="post"
      action="/wanted/unmonitor"
      data-bulk
      data-confirm-detail={UNDO_NOTE}
      class="bulk-bar mt-4"
    >
      <input type="hidden" name="return" value={escapeHtml(here)} />
      <div class="toolbar__actions">
        <span class="selection-count">0 selected</span>
        {selectionButtons("bulk-bar__select")}
        {searchable ? (
          <button
            type="submit"
            class="button button--small"
            formaction="/wanted/search"
            data-bulk-action={noClient ? undefined : true}
            {...withoutClient(noClient)}
          >
            Search selected
          </button>
        ) : undefined}
        {searchable && !noClient ? searchLimitNote() : undefined}
        <button
          type="submit"
          class="button button--small button--ghost"
          data-bulk-action
          data-confirm-matching={`Unmonitor all ${String(total)} wanted items that match?`}
          data-confirm-label={`Unmonitor ${String(total)} items`}
        >
          Unmonitor selected
        </button>
        {selectMatching({ total, pageSize: WANTED_PAGE_SIZE })}
      </div>
    </form>,
  );
}

function pagination(view: WantedView, total: number): string {
  const { offset } = view;
  const pages = Math.max(1, Math.ceil(total / WANTED_PAGE_SIZE));
  const current = Math.floor(offset / WANTED_PAGE_SIZE) + 1;
  const last = Math.min(offset + WANTED_PAGE_SIZE, total);
  const link = (to: number, label: string): string =>
    asString(
      <a class="button button--small" href={escapeHtml(wantedHref({ ...view, offset: to }))}>
        {label}
      </a>,
    );
  return asString(
    <div class="pagination">
      <span class="pagination__status">
        Showing {String(offset + 1)}–{String(last)} of {String(total)} · page {String(current)} of {String(pages)}
      </span>
      <span class="pagination__links">
        {current > 1 ? link(Math.max(0, offset - WANTED_PAGE_SIZE), "Previous") : undefined}
        {current < pages ? link(offset + WANTED_PAGE_SIZE, "Next") : undefined}
      </span>
    </div>,
  );
}

export interface WantedListOptions {
  readonly view: WantedView;
  /** Wanted per library that is on. */
  readonly counts: ReadonlyMap<LibraryModule, number>;
  /** The rows of this page. */
  readonly entries: readonly WantedEntry[];
  /** How many match the filter. */
  readonly total: number;
  /** Matching episodes of each series, on every page. */
  readonly episodeTotals: ReadonlyMap<number, number>;
  readonly searches: ReadonlyMap<number, LastSearches>;
  readonly timeZone: string;
  /** Rows to show as selected. */
  readonly selected: ReadonlySet<string>;
  /** Whether the selected rows can be searched for. */
  readonly searchable: boolean;
  /** No download client is enabled, so nothing can be searched and grabbed. */
  readonly noClient: boolean;
}

function table(options: WantedListOptions): string {
  const { view, entries, total, episodeTotals, searches, timeZone, selected, noClient } = options;
  const here = wantedHref(view);
  // Episodes of one series stand together, where the first of them was listed.
  const byKey = new Map<string, WantedEntry[]>();
  for (const entry of entries) {
    const key = entry.episode === null ? entryKey(entry) : `series:${String(entry.itemId)}`;
    const group = byKey.get(key);
    if (group === undefined) {
      byKey.set(key, [entry]);
    } else {
      group.push(entry);
    }
  }
  const groups = [...byKey.values()];
  const listed = groups.flat();
  const rows = groups
    .flatMap((group) => {
      const grouped = group.length > 1;
      const shared = { grouped, searches, timeZone, here, selected, noClient };
      const lines = group.map((entry) => {
        const previous = listed[listed.indexOf(entry) - 1];
        const anchor = previous === undefined ? "wanted-list" : rowId(previous);
        return row(entry, anchor, shared);
      });
      const [first] = group;
      if (grouped && first !== undefined) {
        const wanted = episodeTotals.get(first.itemId) ?? group.length;
        const shown = new Set(group.map(({ episode }) => episode?.id)).size;
        lines.unshift(seriesHeading(first, shown, wanted));
      }
      return lines;
    })
    .join("");
  return asString(
    <>
      {bulkForm(here, options)}
      <div class="table-wrap table-wrap--cards table-wrap--wanted mt-4">
        <table class="table" role="table">
          <thead role="rowgroup">
            <tr role="row">
              <th class="table__num" role="columnheader">
                Select
              </th>
              <th class="table__primary" role="columnheader">
                Title
              </th>
              <th role="columnheader">Kind</th>
              <th role="columnheader">Date</th>
              <th role="columnheader">Last search</th>
              <th role="columnheader">Actions</th>
            </tr>
          </thead>
          <tbody role="rowgroup">{rows}</tbody>
        </table>
      </div>
      {pagination(view, total)}
    </>,
  );
}

/** The chips, the filter and the rows, when anything at all is wanted. */
export function wantedList(options: WantedListOptions): string {
  const { view, counts, total } = options;
  const active = [...(view.query === "" ? [] : [`"${view.query}"`]), ...(view.sort === "title" ? ["by title"] : [])];
  return asString(
    <article class="card bulk-list" id="wanted-list">
      {librarySectionHead("Wanted items", countOf(total, "item", "items"), {
        repeatsPageTitle: true,
      })}
      <div class="toolbar toolbar--centered">
        {chips(view, counts)}
        {listTools({
          label: total === 0 ? "Filter" : "Filter and select",
          active,
          content: `${filterForm(view)}${total === 0 ? "" : selectionButtons("list-tools__select")}`,
        })}
      </div>
      {total === 0
        ? emptyState({
            title: "No wanted items match",
            description: "Nothing wanted matches this filter.",
            action: { href: "/wanted", label: "Show everything wanted" },
          })
        : table(options)}
    </article>,
  );
}
