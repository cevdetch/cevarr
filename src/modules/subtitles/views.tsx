/* eslint-disable import/max-dependencies -- the pages show what every part of the module knows */
import path from "node:path";
import {
  asString,
  countOf,
  cx,
  emptyState,
  escapeHtml,
  formatDateTime,
  moduleHref,
} from "../../ui/html";
import { openSubtitlesCredit } from "../../ui/credits";
import { languageName } from "../../core/languages";
import { SUBTITLE_LANGUAGES } from "./languages";
import { candidateKey, variantOf } from "./release-match";
import type { ChoiceReason } from "./release-match";
import type { HistoryRow, MissingRow, Page, PageRequest } from "./repository";
import type { SearchResult, VideoView } from "./service";
import { RELEASE_SOURCE_ID } from "./release-files";
import type { SourceStatus } from "./sources";
import { MATCH_LEVELS, VARIANTS } from "./settings";
import type { SubtitleSettings } from "./settings";
import type { SubtitleMatchLevel, SubtitleVariant, SubtitleWish } from "./types";

const VARIANT_LABELS: Record<SubtitleVariant, string> = {
  normal: "Normal",
  sdh: "SDH",
  forced: "Forced",
};

const LEVEL_LABELS: Record<SubtitleMatchLevel, string> = {
  hash: "File hash",
  source: "Same source",
  any: "Any release",
};

const MINIMUM_LABELS: Record<SubtitleMatchLevel, string> = {
  hash: "Only made for this exact file",
  source: "Made for the same source, or better",
  any: "Any release",
};

const REASON_LABELS: Record<ChoiceReason, string> = {
  language: "Another language",
  blocklisted: "Blocked",
  aiTranslated: "AI translated",
  machineTranslated: "Machine translated",
  multipleFiles: "Several files",
  episode: "Another episode",
  forced: "Forced",
  notForced: "Not forced",
  notHearingImpaired: "Not for the hearing impaired",
  needsHash: "Needs a file hash match",
  belowMinimumMatch: "Below the minimum match",
};

/** The choice that shows the results of every language. */
export const ALL_LANGUAGES = "all";

/** Blank rows offered below the chosen languages. */
const SPARE_ROWS = 2;

function wishLabel({ language, variant }: SubtitleWish): string {
  const name = languageName(language) ?? language;
  return variant === "normal" ? name : `${name} (${VARIANT_LABELS[variant]})`;
}

function episodeLabel(episodes: MissingRow["episodes"]): string {
  return episodes
    .map(
      ({ season, episode }) =>
        `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`,
    )
    .join(" ");
}

function filePath(mediaFileId: number): string {
  return `/subtitles/files/${String(mediaFileId)}`;
}

/** Cards named like their page: the title stays for assistive technology only. */
const PAGE_TITLES = new Set(["Subtitle history", "Subtitle settings"]);

function card(title: string, meta: string | null, content: string): string {
  const titleClass = cx("card__title", PAGE_TITLES.has(title) && "visually-hidden");
  const heading = asString(<h2 class={titleClass}>{escapeHtml(title)}</h2>);
  return asString(
    <article class="card">
      {meta === null && PAGE_TITLES.has(title) ? (
        heading
      ) : (
        <div class="section-head">
          {heading}
          {meta === null ? undefined : <span class="section-head__meta">{escapeHtml(meta)}</span>}
        </div>
      )}
      {content}
    </article>,
  );
}

function table(headings: readonly string[], rows: readonly string[], empty: string): string {
  return asString(
    <div class="table-wrap table-wrap--cards">
      <table class="table mt-4">
        <thead>
          <tr>{headings.map((heading) => asString(<th>{heading}</th>)).join("")}</tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colspan={String(headings.length)} class="text-muted">
                {escapeHtml(empty)}
              </td>
            </tr>
          ) : (
            rows.join("")
          )}
        </tbody>
      </table>
    </div>,
  );
}

function pagination(basePath: string, { limit, offset }: PageRequest, total: number): string {
  const pages = Math.max(1, Math.ceil(total / limit));
  const current = Math.min(pages, Math.floor(offset / limit) + 1);
  const first = total === 0 ? 0 : Math.min(offset, total - 1) + 1;
  const last = Math.min(offset + limit, total);
  const href = (next: number): string =>
    escapeHtml(`${basePath}?limit=${String(limit)}&offset=${String(next)}`);
  return asString(
    <div class="pagination">
      <span class="pagination__status">
        Showing {String(first)}–{String(last)} of {String(total)} · page {String(current)} of{" "}
        {String(pages)}
      </span>
      <span class="pagination__links">
        {offset > 0 ? (
          <a class="button button--small" href={href(Math.max(0, offset - limit))}>
            Previous
          </a>
        ) : undefined}
        {offset + limit < total ? (
          <a class="button button--small" href={href(offset + limit)}>
            Next
          </a>
        ) : undefined}
      </span>
    </div>,
  );
}

function postButton(action: string, label: string, fields: Record<string, string> = {}): string {
  return asString(
    <form method="post" action={escapeHtml(action)} class="inline-form">
      {Object.entries(fields)
        .map(([name, value]) =>
          asString(<input type="hidden" name={name} value={escapeHtml(value)} />),
        )
        .join("")}
      <button type="submit" class="button button--small">
        {escapeHtml(label)}
      </button>
    </form>,
  );
}

function sourceName(sources: readonly SourceStatus[], id: string): string {
  return sources.find((source) => source.id === id)?.name ?? id;
}

/** The credit OpenSubtitles asks for where its subtitles are searched or picked; it needs an account. */
function sourceCredit(sources: readonly SourceStatus[]): string | undefined {
  return sources.some(({ id, state }) => id === "opensubtitles" && state.status !== "notConfigured")
    ? openSubtitlesCredit()
    : undefined;
}

function stateLabel({ enabled, state }: SourceStatus, timezone: string): string {
  if (state.status === "notConfigured") {
    return "Not set up";
  }
  if (!enabled) {
    return "Off";
  }
  if (state.status === "ready") {
    return "Ready";
  }
  return state.until === null
    ? "Paused"
    : `Paused until ${formatDateTime(new Date(state.until).toISOString(), timezone)}`;
}

function stateDetails({ enabled, state }: SourceStatus): string {
  if (state.status === "notConfigured") {
    return "The account is optional. Add it in the subtitle settings.";
  }
  if (!enabled) {
    return "Switched off in the subtitle settings.";
  }
  if (state.status === "parked") {
    return state.until === null
      ? `${state.reason}. Paused until the account settings change.`
      : `${state.reason}.`;
  }
  return state.remaining === null ? "" : `${countOf(state.remaining, "download")} left today.`;
}

function sourceRow(source: SourceStatus, timezone: string): string {
  return asString(
    <tr>
      <td>{escapeHtml(source.name)}</td>
      <td>
        <span class="badge">{escapeHtml(stateLabel(source, timezone))}</span>
      </td>
      <td>{escapeHtml(stateDetails(source))}</td>
    </tr>,
  );
}

export function overviewPage(options: {
  readonly settings: SubtitleSettings;
  readonly sources: readonly SourceStatus[];
  readonly missing: Page<MissingRow>;
  readonly request: PageRequest;
  readonly timezone: string;
}): string {
  const { settings, sources, missing, request, timezone } = options;
  // Files in the download are only read during an import, so a run cannot search them.
  const usable = sources.some(
    (source) =>
      source.id !== RELEASE_SOURCE_ID && source.enabled && source.state.status === "ready",
  );
  const noAccount = sources.some((source) => source.state.status === "notConfigured");
  const overview = card(
    "Subtitle sources",
    null,
    asString(
      <>
        {table(
          ["Source", "State", "Details"],
          sources.map((source) => sourceRow(source, timezone)),
          "None.",
        )}
        {sourceCredit(sources)}
        <div class="form__actions mt-3">
          {usable && settings.languages.length > 0
            ? postButton("/subtitles/search", "Search now")
            : undefined}
          {noAccount ? (
            <a class="button button--small" href="/subtitles/settings">
              Set up account
            </a>
          ) : undefined}
          <a class="button button--small button--ghost" href="/subtitles/history">
            Subtitle history
          </a>
          <a class="button button--small button--ghost" href="/subtitles/settings">
            Subtitle settings
          </a>
        </div>
      </>,
    ),
  );
  if (settings.languages.length === 0) {
    return (
      overview +
      emptyState({
        title: "No languages chosen",
        description: "Nothing is searched until you choose the subtitle languages you want.",
        action: { href: "/subtitles/settings", label: "Choose languages" },
      })
    );
  }
  const rank = (wish: SubtitleWish): number =>
    settings.languages.findIndex(
      (entry) => entry.language === wish.language && entry.variant === wish.variant,
    );
  const rows = missing.rows.map((row) => {
    const href = moduleHref(row.module, row.itemId);
    const episodes = episodeLabel(row.episodes);
    return asString(
      <tr>
        <td>
          {href === null ? escapeHtml(row.title) : <a href={href}>{escapeHtml(row.title)}</a>}{" "}
          {episodes}
        </td>
        <td class="table__mono">
          <div class="table__long">{escapeHtml(row.relativePath)}</div>
        </td>
        <td>
          {escapeHtml(
            row.wishes
              .toSorted((left, right) => rank(left) - rank(right))
              .map((wish) => wishLabel(wish))
              .join(", "),
          )}
        </td>
        <td>{escapeHtml(formatDateTime(row.lastSearchedAt, timezone))}</td>
        <td class="table__actions">
          <a
            class="button button--small"
            href={filePath(row.mediaFileId)}
            aria-label={escapeHtml(`Open subtitles of ${row.title} ${episodes}`.trim())}
          >
            Open
          </a>
        </td>
      </tr>,
    );
  });
  return (
    overview +
    card(
      "Missing subtitles",
      countOf(missing.total, "file"),
      asString(
        <>
          <p class="form__hint">Files are checked after each import and every six hours.</p>
          {table(
            ["Title", "File", "Missing", "Last searched", "Actions"],
            rows,
            "Nothing missing.",
          )}
          {pagination("/subtitles", request, missing.total)}
        </>,
      ),
    )
  );
}

function existingRows(view: VideoView, sources: readonly SourceStatus[]): string[] {
  const action = filePath(view.video.mediaFileId);
  return view.existing.map((found) => {
    const own = found.embedded
      ? undefined
      : view.own.find((row) => path.basename(row.path) === found.name);
    const language =
      found.language === null ? "Unknown" : (languageName(found.language) ?? found.language);
    return asString(
      <tr>
        <td>{escapeHtml(language)}</td>
        <td>{VARIANT_LABELS[found.variant]}</td>
        <td>{found.embedded ? "Inside the video" : "File beside the video"}</td>
        <td class="table__mono">
          <div class="table__long">{escapeHtml(found.name ?? "—")}</div>
        </td>
        <td>{own === undefined ? "—" : escapeHtml(sourceName(sources, own.provider))}</td>
        <td class="table__actions">
          {own === undefined
            ? undefined
            : postButton(`${action}/remove`, "Remove and block", { id: String(own.id) })}
        </td>
      </tr>,
    );
  });
}

/** Results a wanted language cannot take as they are, listed apart from the rest. */
function isUnsuitable({ choice }: SearchResult): boolean {
  return (
    choice.reason !== null &&
    choice.reason !== "needsHash" &&
    choice.reason !== "belowMinimumMatch" &&
    choice.reason !== "blocklisted"
  );
}

function languageLabel(language: string): string {
  return languageName(language) ?? language;
}

interface ResultList {
  readonly view: VideoView;
  readonly sources: readonly SourceStatus[];
  /** The language shown, or `ALL_LANGUAGES`. */
  readonly shown: string;
}

function resultRow(
  { view, sources, shown }: ResultList,
  { wish, choice }: SearchResult,
  { rank, best }: { readonly rank: number; readonly best: boolean },
): string {
  const { candidate } = choice;
  const saved = view.own.some(
    (row) => row.provider === candidate.provider && row.providerFileId === candidate.fileId,
  );
  const { language } = wish;
  const variant = variantOf(choice);
  // One file per language and variant, so another result takes the place of that one.
  const replaces = view.own.some((row) => row.language === language && row.variant === variant);
  let [action, label] = ["download", replaces ? "Replace" : "Download"];
  if (choice.reason === "blocklisted") {
    [action, label] = ["allow", "Allow again"];
  }
  const flags = [
    candidate.hearingImpaired ? "SDH" : null,
    candidate.forced ? "Forced: foreign parts only" : null,
    choice.reason === null || choice.reason === "forced" ? null : REASON_LABELS[choice.reason],
  ].filter((flag) => flag !== null);
  const url = candidate.url?.startsWith("https://") === true ? candidate.url : null;
  const source = sourceName(sources, candidate.provider);
  return asString(
    <tr>
      {shown === ALL_LANGUAGES ? <td>{escapeHtml(languageLabel(wish.language))}</td> : undefined}
      <td class="table__mono">
        <div class="table__long">
          <span data-sort-value={escapeHtml(candidate.releaseName)}>
            {url === null ? (
              escapeHtml(candidate.releaseName)
            ) : (
              <a href={escapeHtml(url)} rel="noreferrer noopener">
                {escapeHtml(candidate.releaseName)}
              </a>
            )}
          </span>
        </div>
      </td>
      <td class="nowrap">{escapeHtml(source)}</td>
      <td class="nowrap">
        <span data-sort-value={String(rank)}>
          {LEVEL_LABELS[choice.level]}{" "}
          {best ? <span class="badge badge--success">Best match</span> : undefined}
        </span>
      </td>
      <td>{escapeHtml(flags.join(", "))}</td>
      <td class="table__actions">
        {saved ? (
          <span class="badge badge--info">Saved</span>
        ) : (
          postButton(`${filePath(view.video.mediaFileId)}/${action}`, label, {
            key: candidateKey(candidate),
            shown,
            ...(label === "Replace" ? { replace: "true" } : {}),
          })
        )}
      </td>
    </tr>,
  );
}

function sortHeading(
  key: string,
  label: string,
  { text = true, sorted = false }: { readonly text?: boolean; readonly sorted?: boolean } = {},
): string {
  return asString(
    <th aria-sort={sorted ? "descending" : "none"}>
      <button
        type="button"
        class="sort-button"
        data-sort-key={key}
        data-sort-type={text ? "text" : undefined}
      >
        {label}{" "}
        <span class="sort-arrow" aria-hidden="true">
          {sorted ? "↓" : "↕"}
        </span>
      </button>
    </th>,
  );
}

/** A table of results in the order given, best first. */
function resultTable(list: ResultList, results: readonly SearchResult[]): string {
  const praised = new Set<string>();
  const rows = results.map((result, index) => {
    const { language, variant } = result.wish;
    const key = `${language}:${variant}`;
    const best = result.choice.automatic && !praised.has(key);
    if (best) {
      praised.add(key);
    }
    return resultRow(list, result, { rank: results.length - index, best });
  });
  return asString(
    <div class="table-wrap table-wrap--cards">
      <table class="table mt-4">
        <thead>
          <tr>
            {list.shown === ALL_LANGUAGES ? sortHeading("language", "Language") : undefined}
            {sortHeading("release", "Release")}
            {sortHeading("source", "Source")}
            {sortHeading("match", "Match", { text: false, sorted: true })}
            <th>Notes</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>{rows.join("")}</tbody>
      </table>
    </div>,
  );
}

/** The languages to pick from: the missing ones first, then the others found. */
function languageChips(
  { view, shown }: ResultList,
  results: readonly SearchResult[],
  languages: readonly string[],
): string {
  const chip = (value: string, label: string, count: number): string =>
    asString(
      <a
        class={value === shown ? "chip chip--current" : "chip"}
        href={escapeHtml(
          `${filePath(view.video.mediaFileId)}?language=${encodeURIComponent(value)}#results`,
        )}
        aria-current={value === shown ? "page" : undefined}
      >
        {escapeHtml(label)} <span class="chip__count">{String(count)}</span>
      </a>,
    );
  return asString(
    <nav id="results" class="chips mt-4" aria-label="Result languages">
      {languages
        .map((language) =>
          chip(
            language,
            languageLabel(language),
            results.filter(({ wish }) => wish.language === language).length,
          ),
        )
        .join("")}
      {languages.length > 1 ? chip(ALL_LANGUAGES, "All", results.length) : undefined}
    </nav>,
  );
}

/** The results of the last search, for the requested language or else a missing one. */
function resultsCard(
  view: VideoView,
  results: readonly SearchResult[],
  { sources, requested }: { sources: readonly SourceStatus[]; requested: string | null },
): string {
  const languages = [
    ...new Set([...view.missing, ...results.map(({ wish }) => wish)].map((wish) => wish.language)),
  ];
  const known =
    requested !== null && (requested === ALL_LANGUAGES || languages.includes(requested));
  const shown = known ? requested : (view.missing[0]?.language ?? ALL_LANGUAGES);
  const list: ResultList = { view, sources, shown };
  const listed = results.filter(({ wish }) => shown === ALL_LANGUAGES || wish.language === shown);
  const suitable = listed.filter((result) => !isUnsuitable(result));
  const unsuitable = listed.filter((result) => isUnsuitable(result));
  const what = shown === ALL_LANGUAGES ? "" : `${languageLabel(shown)} `;
  return card(
    "Search results",
    String(listed.length),
    asString(
      <>
        {languages.length > 0 ? languageChips(list, results, languages) : undefined}
        {suitable.length > 0 ? (
          resultTable(list, suitable)
        ) : (
          <p class="text-muted mt-4">
            {listed.length === 0
              ? escapeHtml(`No ${what}subtitles were found.`)
              : escapeHtml(`No ${what}subtitle fits what you chose.`)}
          </p>
        )}
        {unsuitable.length === 0 ? undefined : (
          <details class="mt-4" open={suitable.length === 0}>
            <summary>
              Other results, such as forced or machine translated ({String(unsuitable.length)})
            </summary>
            {resultTable(list, unsuitable)}
          </details>
        )}
      </>,
    ),
  );
}

function exclusionForm(view: VideoView): string {
  return asString(
    <form method="post" action={`${filePath(view.video.mediaFileId)}/exclude`} class="form mt-4">
      <div class="form__field">
        <label class="form__label">
          <input type="checkbox" name="excluded" value="true" checked={view.video.excluded} /> No
          subtitles for this title
        </label>
        <p class="form__hint">Cevarr then searches nothing for any file of this title.</p>
      </div>
      <div class="form__actions">
        <button type="submit" class="button">
          Save
        </button>
      </div>
    </form>,
  );
}

export function videoPage(options: {
  readonly view: VideoView;
  readonly sources: readonly SourceStatus[];
  readonly timezone: string;
  /** The language whose results are asked for; null picks one that is missing. */
  readonly requested: string | null;
}): string {
  const { view, sources, timezone } = options;
  const { video } = view;
  const href = moduleHref(video.module, video.itemId);
  const episodes = episodeLabel(video.episodes);
  let notice: string | null = null;
  if (!view.configured) {
    notice = "Choose subtitle languages in the subtitle settings first.";
  } else if (!view.onDisk) {
    notice = "The video is not on disk.";
  }
  const header = card(
    `${video.title} ${episodes}`.trim(),
    null,
    asString(
      <>
        <p class="table__mono">{escapeHtml(video.relativePath)}</p>
        {href === null ? undefined : (
          <p>
            <a href={href}>Back to the title</a>
          </p>
        )}
        {notice === null ? undefined : <p class="text-muted">{notice}</p>}
        {exclusionForm(view)}
      </>,
    ),
  );
  if (notice !== null) {
    return header;
  }
  const existing = card(
    "Subtitles present",
    String(view.existing.length),
    table(
      ["Language", "Variant", "Where", "Name", "Source", "Actions"],
      existingRows(view, sources),
      "None.",
    ),
  );
  const missing = card(
    "Missing",
    String(view.missing.length),
    asString(
      <>
        <p>
          {view.missing.length === 0
            ? "Nothing missing."
            : escapeHtml(view.missing.map((wish) => wishLabel(wish)).join(", "))}
        </p>
        {view.writable ? undefined : (
          <p class="text-muted">The video's folder is not writable, so it is not searched.</p>
        )}
        {view.waitUntil === null ? undefined : (
          <p class="text-muted">
            A download gave no subtitle, so automatic searches skip this file until{" "}
            {escapeHtml(formatDateTime(view.waitUntil, timezone))}. A search or download here ends
            the wait.
          </p>
        )}
        {view.searchBlocked === null ? (
          <div class="form__actions mt-3">
            {postButton(`${filePath(video.mediaFileId)}/search`, "Search")}
          </div>
        ) : (
          <p class="text-muted">{view.searchBlocked}</p>
        )}
        {sourceCredit(sources)}
      </>,
    ),
  );
  const stale = view.staleResults
    ? card(
        "Search results",
        null,
        asString(<p>The file has changed since the last search. Search again.</p>),
      )
    : "";
  const results =
    view.results === null
      ? stale
      : resultsCard(view, view.results, { sources, requested: options.requested });
  return header + existing + missing + results;
}

export function historyView(options: {
  readonly history: Page<HistoryRow>;
  readonly sources: readonly SourceStatus[];
  readonly request: PageRequest;
  readonly timezone: string;
}): string {
  const { history, sources, request, timezone } = options;
  const rows = history.rows.map((row) => {
    const href = moduleHref(row.module, row.itemId);
    return asString(
      <tr>
        <td>{escapeHtml(formatDateTime(row.createdAt, timezone))}</td>
        <td>
          <span class="badge">{row.event}</span>
        </td>
        <td>
          {href === null ? escapeHtml(row.title) : <a href={href}>{escapeHtml(row.title)}</a>}
        </td>
        <td>{escapeHtml(wishLabel(row))}</td>
        <td class="table__mono">
          <div class="table__long">{escapeHtml(row.releaseName)}</div>
        </td>
        <td class="nowrap">{escapeHtml(sourceName(sources, row.provider))}</td>
        <td class="table__actions">
          {row.mediaFileId === null ? undefined : (
            <a
              class="button button--small"
              href={filePath(row.mediaFileId)}
              aria-label={escapeHtml(`Open subtitles of ${row.title}`)}
            >
              Open
            </a>
          )}
        </td>
      </tr>,
    );
  });
  return card(
    "Subtitle history",
    `${String(history.total)} ${history.total === 1 ? "event" : "events"}`,
    asString(
      <>
        {table(
          ["When", "Event", "Item", "Language", "Release", "Source", "Actions"],
          rows,
          "No history events recorded.",
        )}
        {pagination("/subtitles/history", request, history.total)}
      </>,
    ),
  );
}

function selectOptions(entries: readonly (readonly [string, string])[], selected: string): string {
  return entries
    .map(([value, label]) =>
      asString(
        <option value={value} selected={value === selected}>
          {escapeHtml(label)}
        </option>,
      ),
    )
    .join("");
}

function wishRow(wish: SubtitleWish | null, index: number): string {
  const position = String(index + 1);
  const languages: (readonly [string, string])[] = [
    ["", "None"],
    ...SUBTITLE_LANGUAGES.map((language) => [language.code, language.name] as const),
  ];
  return asString(
    <div class="form__pair">
      <div class="form__field">
        <label class="form__label" for={`subtitle-language-${position}`}>
          Language {position}
        </label>
        <select
          id={`subtitle-language-${position}`}
          name={`language_${position}`}
          class="form__control"
        >
          {selectOptions(languages, wish?.language ?? "")}
        </select>
      </div>
      <div class="form__field">
        <label class="form__label" for={`subtitle-variant-${position}`}>
          Variant {position}
        </label>
        <select
          id={`subtitle-variant-${position}`}
          name={`variant_${position}`}
          class="form__control"
        >
          {selectOptions(
            VARIANTS.map((variant) => [variant, VARIANT_LABELS[variant]]),
            wish?.variant ?? "normal",
          )}
        </select>
      </div>
    </div>,
  );
}

function checkbox(options: {
  readonly name: string;
  readonly label: string;
  readonly checked: boolean;
  readonly hint: string;
}): string {
  return asString(
    <div class="form__field">
      <label class="form__label">
        <input type="checkbox" name={options.name} value="true" checked={options.checked} />{" "}
        {escapeHtml(options.label)}
      </label>
      <p class="form__hint">{escapeHtml(options.hint)}</p>
    </div>,
  );
}

function secretField(name: string, label: string, masked: string | null): string {
  return asString(
    <>
      <div class="form__field">
        <label class="form__label" for={`subtitle-${name}-saved`}>
          Saved {label}
        </label>
        <input
          id={`subtitle-${name}-saved`}
          class="form__control"
          type="text"
          value={escapeHtml(masked ?? "")}
          placeholder="Nothing saved"
          readonly
        />
      </div>
      <div class="form__field">
        <label class="form__label" for={`subtitle-${name}`}>
          New {label}
        </label>
        <input
          id={`subtitle-${name}`}
          name={name}
          class="form__control"
          type="password"
          autocomplete="off"
        />
        <p class="form__hint">Leave blank to keep the current one.</p>
      </div>
    </>,
  );
}

export function settingsView(options: {
  readonly settings: SubtitleSettings;
  readonly username: string;
  readonly maskedPassword: string | null;
  readonly gestdown: boolean;
  readonly subf2m: boolean;
  readonly release: boolean;
}): string {
  const { settings, username, maskedPassword, gestdown, subf2m, release } = options;
  const rows = [...settings.languages, ...Array.from<null>({ length: SPARE_ROWS }).fill(null)].map(
    (wish, index) => wishRow(wish, index),
  );
  const form = asString(
    <form method="post" action="/subtitles/settings" class="form">
      <fieldset class="form__field">
        <legend class="form__label">Languages, most preferred first</legend>
        {rows.join("")}
        <p class="form__hint">
          SDH is for the deaf and hard of hearing and describes sounds too. Forced covers only the
          parts in another language. Save to get more empty rows.
        </p>
      </fieldset>
      {checkbox({
        name: "onlyFirst",
        label: "One language is enough",
        checked: settings.onlyFirst,
        hint: "Stop as soon as a video has any one of the languages.",
      })}
      {checkbox({
        name: "useEmbedded",
        label: "Count subtitles inside the video",
        checked: settings.useEmbedded,
        hint: "Text tracks in Matroska and WebM files then count as present.",
      })}
      <div class="form__field">
        <label class="form__label" for="subtitle-minimum-match">
          Minimum match for automatic downloads
        </label>
        <select id="subtitle-minimum-match" name="minimumMatch" class="form__control">
          {selectOptions(
            MATCH_LEVELS.map((level) => [level, MINIMUM_LABELS[level]]),
            settings.minimumMatch,
          )}
        </select>
      </div>
      <fieldset class="form__field">
        <legend class="form__label">Sources</legend>
        {checkbox({
          name: "release",
          label: "Files in the download",
          checked: release,
          hint: "Subtitle files that come from the release itself. They are read as it is imported.",
        })}
        {checkbox({
          name: "gestdown",
          label: "Gestdown",
          checked: gestdown,
          hint: "A community service with subtitles for TV episodes. It needs no account.",
        })}
        {checkbox({
          name: "subf2m",
          label: "Subf2m",
          checked: subf2m,
          hint: "A community site with subtitles for movies and TV. It needs no account.",
        })}
      </fieldset>
      <h3>OpenSubtitles account (optional)</h3>
      <div class="form__field">
        <label class="form__label" for="subtitle-username">
          OpenSubtitles username
        </label>
        <input
          id="subtitle-username"
          name="username"
          class="form__control"
          value={escapeHtml(username)}
          autocomplete="off"
        />
        <p class="form__hint">
          An account from{" "}
          <a href="https://www.opensubtitles.com" rel="noreferrer noopener">
            opensubtitles.com
          </a>
          . Downloads count against its daily quota.
        </p>
      </div>
      {secretField("password", "password", maskedPassword)}
      <div class="form__actions">
        <button type="submit" class="button button--primary">
          Save changes
        </button>
      </div>
    </form>,
  );
  const test = asString(
    <>
      <p class="form__hint">Uses the saved account. Save changes first.</p>
      <div class="form__actions mt-3">
        {postButton("/subtitles/settings/test", "Test connection")}
      </div>
    </>,
  );
  return card("Subtitle settings", null, form) + card("Account check", null, test);
}
