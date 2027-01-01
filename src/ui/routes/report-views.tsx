import { holdsSeries, libraryFor } from "../../core/libraries";
import type { ReportRemedy } from "../../core/requests/report-remedies";
import {
  formatReportScope,
  MAX_REPORT_ANSWER_LENGTH,
  MAX_REPORT_NOTE_LENGTH,
  PROBLEM_REASONS,
  problemReasonLabel,
} from "../../core/requests/reports";
import type { AdminProblemReport, MemberProblemReport, ReportableTarget } from "../../core/requests/reports";
import { asString, badge, countOf, episodeCode, escapeHtml, formatDate } from "../html";
import { pictured, pictureShape } from "../poster";
import { titleCell } from "./request-views";

/** Parses a scope field value (`""`, `"s:1"`, `"s:1:e:2"`) into validated integers, or null if malformed. */
export function parseReportScope(
  raw: string | null | undefined,
): { readonly seasonNumber: number | null; readonly episodeNumber: number | null } | null {
  const value = (raw ?? "").trim();
  if (value === "" || value === "all") {
    return { seasonNumber: null, episodeNumber: null };
  }
  const seasonOnly = /^s:(?<season>\d{1,4})$/u.exec(value);
  if (seasonOnly?.groups?.season !== undefined) {
    return { seasonNumber: Number(seasonOnly.groups.season), episodeNumber: null };
  }
  const epMatch = /^s:(?<season>\d{1,4}):e:(?<episode>\d{1,5})$/u.exec(value);
  if (epMatch?.groups?.season !== undefined && epMatch.groups.episode !== undefined) {
    return { seasonNumber: Number(epMatch.groups.season), episodeNumber: Number(epMatch.groups.episode) };
  }
  return null;
}

function scopeField(target: ReportableTarget): string {
  if (!holdsSeries(target.library) || target.seasons.length === 0) {
    return "";
  }
  return asString(
    <div class="form__field">
      <label class="form__label" for="report-scope">
        Part of the series
      </label>
      <select id="report-scope" name="scope" class="form__control">
        <option value="all">Whole series</option>
        {target.seasons
          .map((season) => {
            const label = season.seasonNumber === 0 ? "Specials" : `Season ${String(season.seasonNumber)}`;
            return asString(
              <optgroup label={escapeHtml(label)}>
                <option value={`s:${String(season.seasonNumber)}`}>{escapeHtml(label)} (whole season)</option>
                {season.episodes
                  .map((ep) => {
                    const code = episodeCode(season.seasonNumber, ep.episodeNumber);
                    const text = ep.title === "" ? code : `${code} — ${ep.title}`;
                    return asString(
                      <option value={`s:${String(season.seasonNumber)}:e:${String(ep.episodeNumber)}`}>
                        {escapeHtml(text)}
                      </option>,
                    );
                  })
                  .join("")}
              </optgroup>,
            );
          })
          .join("")}
      </select>
    </div>,
  );
}

export function reportProblemPage(target: ReportableTarget): string {
  const { request } = target;
  const facts = [request.detail, request.year === null ? "" : String(request.year)].filter((f) => f !== "").join(" · ");
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Report a problem</h2>
        <a class="button button--small button--ghost" href="/requests">
          Back to requests
        </a>
      </div>
      <div class="mb-4">
        {pictured(
          request.picture,
          asString(
            <>
              <strong>{escapeHtml(request.title)}</strong>
              {facts === "" ? undefined : <span class="table__sub">{escapeHtml(facts)}</span>}
            </>,
          ),
          pictureShape(target.library),
        )}
      </div>
      <form method="post" action="/requests/report" class="form">
        <input type="hidden" name="requestId" value={String(request.id)} />
        {scopeField(target)}
        <div class="form__field">
          <label class="form__label" for="report-reason">
            What is wrong?
          </label>
          <select id="report-reason" name="reason" class="form__control" required>
            {PROBLEM_REASONS.map((entry) =>
              asString(<option value={entry.value}>{escapeHtml(entry.label)}</option>),
            ).join("")}
          </select>
        </div>
        <div class="form__field">
          <label class="form__label" for="report-note">
            Details (optional)
          </label>
          <textarea
            id="report-note"
            name="note"
            class="form__control"
            rows="3"
            maxlength={MAX_REPORT_NOTE_LENGTH}
            aria-describedby="report-note-hint"
          ></textarea>
          <p class="form__hint" id="report-note-hint">
            Add a short sentence to help the admin fix it. Up to {String(MAX_REPORT_NOTE_LENGTH)} characters.
          </p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Send report
          </button>
          <a class="button button--ghost" href="/requests">
            Cancel
          </a>
        </div>
      </form>
    </article>,
  );
}

function memberReportRow(report: MemberProblemReport, timezone: string): string {
  const closed = report.closedAt !== null;
  const scope = formatReportScope(report);
  return asString(
    <tr>
      {titleCell(report.library, {
        providerId: String(report.id),
        title: report.title,
        year: report.year,
        detail: scope === "Whole title" ? report.detail : scope,
        picture: report.picture,
      })}
      <td class="table__break">
        <span>{escapeHtml(problemReasonLabel(report.reason))}</span>
        {report.note === "" ? undefined : <span class="table__sub">{escapeHtml(report.note)}</span>}
      </td>
      <td class="table__break">
        {closed ? badge("skipped", "closed") : badge("pending", "open")}
        {closed && report.answer !== "" ? <span class="table__sub">{escapeHtml(report.answer)}</span> : undefined}
      </td>
      <td>{escapeHtml(formatDate(report.createdAt, timezone))}</td>
    </tr>,
  );
}

export function memberReportsCard(reports: readonly MemberProblemReport[], timezone: string): string {
  if (reports.length === 0) {
    return "";
  }
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Your problem reports</h2>
      </div>
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>Title</th>
              <th>Problem</th>
              <th>State</th>
              <th>Reported</th>
            </tr>
          </thead>
          <tbody>{reports.map((report) => memberReportRow(report, timezone)).join("")}</tbody>
        </table>
      </div>
    </article>,
  );
}

const EMPTY_REMEDY: ReportRemedy = {
  titleHref: null,
  titleLinkLabel: "Open title",
  replaceHref: null,
  subtitleFiles: [],
  totalSubtitleFiles: 0,
};

function adminTitleCell(report: AdminProblemReport, remedy: ReportRemedy): string {
  const scope = formatReportScope(report);
  const sub = [scope === "Whole title" ? report.detail : scope, report.year === null ? "" : String(report.year)]
    .filter((fact) => fact !== "")
    .join(" · ");
  const label =
    remedy.titleHref === null ? (
      <strong>{escapeHtml(report.title)}</strong>
    ) : (
      <a href={escapeHtml(remedy.titleHref)}>
        <strong>{escapeHtml(report.title)}</strong>
      </a>
    );
  return asString(
    <td class="table__break" data-label="">
      {pictured(
        report.picture,
        asString(
          <>
            {label}
            {sub === "" ? undefined : <span class="table__sub">{escapeHtml(sub)}</span>}
          </>,
        ),
        pictureShape(report.library),
      )}
    </td>,
  );
}

function subtitleRemedyControl(report: AdminProblemReport, remedy: ReportRemedy): string {
  const { subtitleFiles, totalSubtitleFiles, titleHref } = remedy;
  const [only] = subtitleFiles;
  if (only === undefined) {
    return "";
  }
  const scope = formatReportScope(report);
  const target = scope === "Whole title" ? report.title : `${report.title} (${scope})`;
  if (subtitleFiles.length === 1 && totalSubtitleFiles === 1) {
    return asString(
      <form method="post" action={`/subtitles/files/${String(only.id)}/search`}>
        <button type="submit" class="button button--small" aria-label={`Search subtitles for ${escapeHtml(target)}`}>
          Subtitle search
        </button>
      </form>,
    );
  }
  return asString(
    <details class="request-decision__refuse">
      <summary class="button button--small" aria-label={`Search subtitles for ${escapeHtml(target)}`}>
        Subtitle search
      </summary>
      <div class="mt-3">
        <ul class="renames">
          {subtitleFiles
            .map((file) =>
              asString(
                <li class="rename">
                  <span class="rename__file">{escapeHtml(file.label)}</span>
                  <form method="post" action={`/subtitles/files/${String(file.id)}/search`}>
                    <button
                      type="submit"
                      class="button button--small"
                      aria-label={`Search subtitles for ${escapeHtml(file.label)}`}
                    >
                      Search
                    </button>
                  </form>
                </li>,
              ),
            )
            .join("")}
        </ul>
        {totalSubtitleFiles > subtitleFiles.length ? (
          <p class="form__hint mt-2">
            Showing {String(subtitleFiles.length)} of {countOf(totalSubtitleFiles, "file")}.{" "}
            {titleHref === null ? undefined : <a href={escapeHtml(titleHref)}>Open the title page for the rest.</a>}
          </p>
        ) : undefined}
      </div>
    </details>,
  );
}

function closeReportForm(report: AdminProblemReport): string {
  const field = `report-answer-${String(report.id)}`;
  return asString(
    <details class="request-decision__refuse">
      <summary class="button button--small" aria-label={`Close report for ${escapeHtml(report.title)}`}>
        Close
      </summary>
      <form method="post" action={`/requests/reports/${String(report.id)}/close`} class="request-decision__reason mt-4">
        <div class="form__field">
          <label class="form__label" for={field}>
            Answer for {escapeHtml(report.member)} (optional)
          </label>
          <input
            id={field}
            name="answer"
            class="form__control"
            autocomplete="off"
            maxlength={MAX_REPORT_ANSWER_LENGTH}
          />
        </div>
        <button type="submit" class="button button--small button--primary">
          Close report
        </button>
      </form>
    </details>,
  );
}

function openReportRow(report: AdminProblemReport, timezone: string, remedy: ReportRemedy): string {
  const scope = formatReportScope(report);
  const target = scope === "Whole title" ? report.title : `${report.title} (${scope})`;
  return asString(
    <tr>
      {adminTitleCell(report, remedy)}
      <td data-label="Kind">{libraryFor(report.library).shortLabel}</td>
      <td data-label="Problem" class="table__break">
        {badge("warning", problemReasonLabel(report.reason))}
        {report.note === "" ? undefined : <span class="table__sub">{escapeHtml(report.note)}</span>}
      </td>
      <td data-label="Reported by" class="table__break">
        {escapeHtml(report.member)}
        <span class="table__sub">{escapeHtml(formatDate(report.createdAt, timezone))}</span>
      </td>
      <td data-label="">
        <div class="request-decision">
          {remedy.replaceHref === null ? undefined : (
            <a
              class="button button--small"
              href={escapeHtml(remedy.replaceHref)}
              aria-label={`Get another release for ${escapeHtml(target)}`}
            >
              Get another release
            </a>
          )}
          {subtitleRemedyControl(report, remedy)}
          {remedy.titleHref === null ? undefined : (
            <a class="button button--small button--ghost" href={escapeHtml(remedy.titleHref)}>
              {remedy.titleLinkLabel}
            </a>
          )}
          {closeReportForm(report)}
        </div>
      </td>
    </tr>,
  );
}

export function openReportsCard(
  reports: readonly AdminProblemReport[],
  timezone: string,
  remedies: ReadonlyMap<number, ReportRemedy>,
): string {
  if (reports.length === 0) {
    return "";
  }
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Problem reports</h2>
      </div>
      <div class="table-wrap table-wrap--cards">
        <table class="table">
          <thead>
            <tr>
              <th>Title</th>
              <th>Kind</th>
              <th>Problem</th>
              <th>Reported by</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {reports.map((report) => openReportRow(report, timezone, remedies.get(report.id) ?? EMPTY_REMEDY)).join("")}
          </tbody>
        </table>
      </div>
    </article>,
  );
}
