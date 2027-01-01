import { libraryFor } from "../../core/libraries";
import { MAX_WATCHED_MIN_AGE_DAYS } from "../../core/watched/settings";
import type { WatchedEntry, WatchedReport } from "../../core/watched/watched-titles";
import { sinceLabel } from "../../modules/downloads/display";
import { asString, badge, countOf, emptyState, escapeHtml, formatBytes, formatDateTime } from "../html";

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

function watchedRow(entry: WatchedEntry, timezone: string, nowMs: number): string {
  return asString(
    <tr>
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
    <div class="table-wrap table-wrap--cards">
      <table class="table">
        <thead>
          <tr>
            <th>Title</th>
            <th class="table__num">Size</th>
            <th>Last watched</th>
            <th class="table__num">Watched by</th>
          </tr>
        </thead>
        <tbody>{report.entries.map((entry) => watchedRow(entry, timezone, nowMs))}</tbody>
      </table>
    </div>,
  );
}

export function watchedTitlesPage(options: {
  readonly report: WatchedReport;
  readonly timezone: string;
  readonly nowMs?: number;
}): string {
  const { report, timezone, nowMs = Date.now() } = options;
  if (report.unreachableServers.length > 0) {
    return asString(
      <>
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
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Watched titles</h2>
        <span class="section-head__meta">{escapeHtml(summary)}</span>
      </div>
      <p class="text-muted">
        Largest first. Titles someone is in the middle of, seasons still incomplete, or titles a member asked for and
        has not watched are left out.
      </p>
      {controlsBar(report.minAgeDays)}
      <div class="mt-4">{listBody(report, timezone, nowMs)}</div>
    </article>,
  );
}
