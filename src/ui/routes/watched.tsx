import { libraryFor } from "../../core/libraries";
import type { KeptWatchedTitle } from "../../core/watched/kept";
import { MAX_WATCHED_MIN_AGE_DAYS } from "../../core/watched/settings";
import type { WatchedEntry, WatchedReport } from "../../core/watched/watched-titles";
import { sinceLabel } from "../../modules/downloads/display";
import { asString, badge, countOf, cx, emptyState, escapeHtml, formatBytes, formatDateTime } from "../html";

export type WatchedView = "suggested" | "kept";

export function normalizeWatchedView(raw: string | null | undefined): WatchedView {
  return (raw ?? "").trim().toLowerCase() === "kept" ? "kept" : "suggested";
}

function viewChips(options: {
  readonly view: WatchedView;
  readonly suggestedCount: number | null;
  readonly keptCount: number;
}): string {
  const { view, suggestedCount, keptCount } = options;
  if (keptCount === 0 && view !== "kept") {
    return "";
  }
  return asString(
    <nav class="chips" aria-label="Watched views">
      <a
        class={cx("chip", view === "suggested" && "chip--current")}
        href="/watched"
        aria-current={view === "suggested" ? "page" : undefined}
      >
        Suggested
        {suggestedCount === null ? undefined : (
          <>
            {" "}
            <span class="chip__count">{String(suggestedCount)}</span>
          </>
        )}
      </a>
      <a
        class={cx("chip", view === "kept" && "chip--current")}
        href="/watched?view=kept"
        aria-current={view === "kept" ? "page" : undefined}
      >
        Kept <span class="chip__count">{String(keptCount)}</span>
      </a>
    </nav>,
  );
}

function unreachableNotice(report: WatchedReport): string {
  if (report.unreachableServers.length === 0) {
    return "";
  }
  const lines = report.unreachableServers.map((server) =>
    asString(
      <li>
        <strong>{escapeHtml(server.name)}</strong>: {escapeHtml(server.reason)}
      </li>,
    ),
  );
  return asString(
    <article class="card card--quiet" role="alert">
      <div class="section-head">
        <h2 class="card__title">A media server did not answer</h2>
      </div>
      <p class="text-muted">
        Unreachable servers count as unknown, never as watched, so nothing is suggested until every enabled media server
        answers.
      </p>
      <ul class="mt-2">{lines}</ul>
    </article>,
  );
}

function titleCell(entry: WatchedEntry): string {
  const year = entry.year === null ? "" : ` (${String(entry.year)})`;
  const kindLabel = libraryFor(entry.module).shortLabel;
  const sub =
    entry.kind === "season"
      ? `${entry.seasonLabel} · ${countOf(entry.episodeCount, "episode", "episodes")}`
      : undefined;
  return asString(
    <div class="table__long">
      <a href={escapeHtml(entry.href)}>
        <strong>
          {escapeHtml(entry.title)}
          {year}
        </strong>
      </a>
      <span class="table__sub">
        {badge("skipped", kindLabel)}
        {sub === undefined ? undefined : ` ${escapeHtml(sub)}`}
      </span>
    </div>,
  );
}

function keptTitleCell(entry: KeptWatchedTitle): string {
  const year = entry.year === null ? "" : ` (${String(entry.year)})`;
  const kindLabel = libraryFor(entry.module).shortLabel;
  return asString(
    <div class="table__long">
      <a href={escapeHtml(entry.href)}>
        <strong>
          {escapeHtml(entry.title)}
          {year}
        </strong>
      </a>
      <span class="table__sub">
        {badge("skipped", kindLabel)}
        {entry.seasonLabel === null ? undefined : ` ${escapeHtml(entry.seasonLabel)}`}
      </span>
    </div>,
  );
}

function lastWatchedCell(lastWatchedAt: string | null, timezone: string, nowMs: number): string {
  if (lastWatchedAt === null) {
    return "—";
  }
  const exact = formatDateTime(lastWatchedAt, timezone);
  return asString(
    <time datetime={lastWatchedAt} title={escapeHtml(exact)}>
      {escapeHtml(sinceLabel(lastWatchedAt, nowMs))}
    </time>,
  );
}

function entryLabel(entry: WatchedEntry): string {
  return entry.kind === "season" ? `${entry.title} — ${entry.seasonLabel}` : entry.title;
}

function keepForm(key: string, label: string): string {
  return asString(
    <form method="post" action="/watched/keep" class="inline-form">
      <input type="hidden" name="key" value={escapeHtml(key)} />
      <button type="submit" class="button button--small button--ghost" aria-label={`Keep ${escapeHtml(label)}`}>
        Keep
      </button>
    </form>,
  );
}

function unkeepForm(key: string, label: string): string {
  return asString(
    <form method="post" action="/watched/unkeep" class="inline-form">
      <input type="hidden" name="key" value={escapeHtml(key)} />
      <button type="submit" class="button button--small" aria-label={`Show ${escapeHtml(label)} again`}>
        Show again
      </button>
    </form>,
  );
}

function watchedRow(entry: WatchedEntry, timezone: string, nowMs: number): string {
  const label = entryLabel(entry);
  return asString(
    <tr>
      <td data-label="">
        <label class="queue__select">
          <input
            type="checkbox"
            name="entries"
            value={escapeHtml(entry.key)}
            form="watched-delete-files"
            aria-label={`Select ${escapeHtml(label)}`}
          />
        </label>
      </td>
      <td data-label="Title" class="table__title table__break">
        {titleCell(entry)}
      </td>
      <td data-label="Size" class="table__num nowrap">
        {escapeHtml(formatBytes(entry.sizeBytes))}
      </td>
      <td data-label="Last watched" class="nowrap">
        {lastWatchedCell(entry.lastWatchedAt, timezone, nowMs)}
      </td>
      <td data-label="Watched by" class="table__num nowrap">
        {countOf(entry.watchedBy, "person", "people")}
      </td>
      <td data-label="">
        <div class="table__actions">{keepForm(entry.key, label)}</div>
      </td>
    </tr>,
  );
}

function keptRow(entry: KeptWatchedTitle, timezone: string, nowMs: number): string {
  const label = entry.seasonLabel === null ? entry.title : `${entry.title} — ${entry.seasonLabel}`;
  const exact = formatDateTime(entry.keptAt, timezone);
  return asString(
    <tr>
      <td data-label="Title" class="table__title table__break">
        {keptTitleCell(entry)}
      </td>
      <td data-label="Kept" class="nowrap">
        <time datetime={entry.keptAt} title={escapeHtml(exact)}>
          {escapeHtml(sinceLabel(entry.keptAt, nowMs))}
        </time>
      </td>
      <td data-label="">
        <div class="table__actions">{unkeepForm(entry.key, label)}</div>
      </td>
    </tr>,
  );
}

function controlsBar(minAgeDays: number): string {
  return asString(
    <form method="post" action="/watched/days" class="form mt-4">
      <div class="flex gap-2 flex-wrap" style="align-items: flex-end">
        <div class="form__field" style="margin-bottom: 0">
          <label class="form__label" for="watched-min-age-days">
            Days after watching
          </label>
          <input
            id="watched-min-age-days"
            name="minAgeDays"
            type="number"
            min="0"
            max={String(MAX_WATCHED_MIN_AGE_DAYS)}
            step="1"
            required
            class="form__control"
            value={String(minAgeDays)}
          />
        </div>
        <button type="submit" class="button">
          Apply
        </button>
        <a href="/media-servers" class="button button--ghost">
          Accounts &amp; servers
        </a>
      </div>
    </form>,
  );
}

function listBody(report: WatchedReport, timezone: string, nowMs: number): string {
  if (report.needsAccounts) {
    return emptyState({
      title: "Choose whose watching counts",
      description:
        "No media server account is ticked yet. Pick the accounts whose watching should count under Media servers.",
      action: { href: "/media-servers", label: "Media servers" },
    });
  }
  if (report.entries.length === 0) {
    const waitWord =
      report.minAgeDays === 0
        ? "Watched titles"
        : `Titles watched at least ${countOf(report.minAgeDays, "day", "days")} ago`;
    return emptyState({
      title: "Nothing to suggest yet",
      description: `${waitWord} appear here once nobody is in the middle of them and every requesting member has watched them.`,
    });
  }
  return asString(
    <>
      <form id="watched-delete-files" method="post" action="/watched/delete-files"></form>
      <div class="table-wrap table-wrap--cards">
        <table class="table">
          <thead>
            <tr>
              <th>
                <span class="visually-hidden">Select</span>
              </th>
              <th>Title</th>
              <th class="table__num">Size</th>
              <th>Last watched</th>
              <th class="table__num">Watched by</th>
              <th>
                <span class="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>{report.entries.map((entry) => watchedRow(entry, timezone, nowMs))}</tbody>
        </table>
      </div>
    </>,
  );
}

export function keptWatchedPage(options: {
  readonly keptList: readonly KeptWatchedTitle[];
  readonly timezone: string;
  readonly nowMs?: number;
}): string {
  const { keptList, timezone, nowMs = Date.now() } = options;
  const body =
    keptList.length === 0
      ? emptyState({
          title: "No kept titles",
          description:
            "Titles or seasons you mark with Keep appear here so you can show them on the watched list again.",
        })
      : asString(
          <div class="table-wrap table-wrap--cards">
            <table class="table">
              <thead>
                <tr>
                  <th>Title</th>
                  <th>Kept</th>
                  <th>
                    <span class="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>{keptList.map((entry) => keptRow(entry, timezone, nowMs))}</tbody>
            </table>
          </div>,
        );
  return asString(
    <>
      {viewChips({ view: "kept", suggestedCount: null, keptCount: keptList.length })}
      <article class="card">
        <div class="section-head">
          <h2 class="card__title">Kept titles</h2>
          <span class="section-head__meta">{countOf(keptList.length, "kept title", "kept titles")}</span>
        </div>
        <p class="text-muted">Hidden from the watched list. Choose Show again to list a title or season again.</p>
        <div class="mt-4">{body}</div>
      </article>
    </>,
  );
}

export function watchedTitlesPage(options: {
  readonly report: WatchedReport;
  readonly keptCount?: number;
  readonly timezone: string;
  readonly nowMs?: number;
}): string {
  const { report, keptCount = 0, timezone, nowMs = Date.now() } = options;
  const suggestedCount = report.unreachableServers.length > 0 || report.needsAccounts ? null : report.entries.length;
  const chips = viewChips({ view: "suggested", suggestedCount, keptCount });
  if (report.unreachableServers.length > 0) {
    return asString(
      <>
        {chips}
        {unreachableNotice(report)}
        <div class="mt-4">{controlsBar(report.minAgeDays)}</div>
      </>,
    );
  }
  const summary =
    report.entries.length === 0
      ? "Nothing suggested"
      : `${countOf(report.entries.length, "watched title", "watched titles")} · ${formatBytes(report.totalBytes)}`;
  return asString(
    <>
      {chips}
      <article class="card">
        <div class="section-head">
          <h2 class="card__title">Watched titles</h2>
          <div class="table__actions">
            <span class="section-head__meta">{escapeHtml(summary)}</span>
            {report.entries.length === 0 ? undefined : (
              <button type="submit" form="watched-delete-files" class="button button--small button--danger">
                Delete files
              </button>
            )}
          </div>
        </div>
        <p class="text-muted">
          Largest first. Titles someone is in the middle of, seasons still incomplete, or titles a member asked for and
          has not watched are left out.
        </p>
        {controlsBar(report.minAgeDays)}
        <div class="mt-4">{listBody(report, timezone, nowMs)}</div>
      </article>
    </>,
  );
}
