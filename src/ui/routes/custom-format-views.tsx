import type { Database } from "bun:sqlite";
import { libraryFor } from "../../core/libraries";
import type { FormatImportResult } from "../../core/releases/format-store";
import type { LeftOutFormat } from "../../core/releases/format-import";
import { createReleasesRepository } from "../../core/releases/repository";
import type { CustomFormat, QualityProfile } from "../../core/releases/types";
import { conditionLines, FIELD_WORDS, OPERATOR_WORDS } from "../format-words";
import { asString, escapeHtml } from "../html";
import { addPanel, typed } from "./add-panel";
import type { AddAttempt } from "./add-panel";

interface ConditionRow {
  readonly field: string;
  readonly operator: string;
  readonly value: string;
  readonly optional?: boolean;
}

/** Rows a form has at least, and blank ones below the filled ones. */
const LEAST_ROWS = 4;
const SPARE_ROWS = 2;
const BLANK: ConditionRow = { field: "", operator: "is", value: "" };

function options(words: Readonly<Record<string, string>>, selected: string): string[] {
  return Object.entries(words).map(([value, label]) =>
    asString(
      <option value={value} selected={value === selected ? true : undefined}>
        {escapeHtml(label)}
      </option>,
    ),
  );
}

function conditionRow(row: ConditionRow, index: number): string {
  const number = String(index);
  return asString(
    <tr>
      <td>
        <select name={`field_${number}`} class="form__control" aria-label={`Field of condition ${String(index + 1)}`}>
          <option value="" selected={row.field === "" ? true : undefined}>
            Not used
          </option>
          {options(FIELD_WORDS, row.field)}
        </select>
      </td>
      <td>
        <select
          name={`operator_${number}`}
          class="form__control"
          aria-label={`Operator of condition ${String(index + 1)}`}
        >
          {options(OPERATOR_WORDS, row.operator)}
        </select>
      </td>
      <td>
        <input
          name={`value_${number}`}
          class="form__control"
          value={escapeHtml(row.value)}
          placeholder="e.g. BluRay"
          aria-label={`Value of condition ${String(index + 1)}`}
        />
      </td>
      <td>
        <select
          name={`need_${number}`}
          class="form__control condition-need"
          aria-label={`Whether condition ${String(index + 1)} must hold`}
        >
          {options({ must: "Must hold", one: "Any one" }, row.optional === true ? "one" : "must")}
        </select>
      </td>
    </tr>,
  );
}

/** The condition rows typed into a rejected add. */
function attemptedConditions(attempt: AddAttempt | undefined): ConditionRow[] {
  const rows: ConditionRow[] = [];
  for (let index = 0; attempt?.values[`field_${String(index)}`] !== undefined; index += 1) {
    const read = (name: string): string => attempt.values[`${name}_${String(index)}`] ?? "";
    if (read("field") !== "" || read("value") !== "") {
      rows.push({
        field: read("field"),
        operator: read("operator"),
        value: read("value"),
        optional: read("need") === "one",
      });
    }
  }
  return rows;
}

/** Name and condition rows, shared by the create form and the edit page. */
export function customFormatFormFields(rows: readonly ConditionRow[], name: string): string {
  const rowCount = rows.length === 0 ? LEAST_ROWS : Math.max(LEAST_ROWS, rows.length + SPARE_ROWS);
  const conditionRows = Array.from({ length: rowCount }, (_, index) => conditionRow(rows[index] ?? BLANK, index)).join(
    "",
  );
  return asString(
    <>
      <div class="form__field">
        <label class="form__label" for="custom-format-name">
          Name
        </label>
        <input
          id="custom-format-name"
          name="name"
          class="form__control"
          required
          placeholder="e.g. REMUX"
          value={escapeHtml(name)}
        />
      </div>
      <h3 class="card__title">Conditions</h3>
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>Field</th>
              <th>Operator</th>
              <th>Value</th>
              <th>Needed</th>
            </tr>
          </thead>
          <tbody>{conditionRows}</tbody>
        </table>
      </div>
      <p class="form__hint">
        A release matches when every condition marked Must hold is true and, for each field with conditions marked Any
        one, at least one of those. Audio language takes a name such as French, or Original for the language of the
        title. Leave unused rows blank; saving adds new ones.
      </p>
    </>,
  );
}

/** The conditions of a format in words. */
export function conditionList({ conditions }: Pick<CustomFormat, "conditions">): string {
  return conditions.length === 0
    ? "No conditions"
    : conditionLines(conditions)
        .map((line) => escapeHtml(line))
        .join("<br>");
}

/** What the profiles make of a format, such as "Movie Standard: refused". */
function usesOf(formatId: number, profiles: readonly QualityProfile[]): string {
  return profiles
    .flatMap(({ name, formatScores }) => {
      const entry = formatScores.find((candidate) => candidate.formatId === formatId);
      if (entry === undefined) {
        return [];
      }
      const { score, refuses } = entry;
      return [`${name}: ${refuses === true ? "refused" : `${score > 0 ? "+" : ""}${String(score)}`}`];
    })
    .map((use) => escapeHtml(use))
    .join("<br>");
}

function formatActions(format: CustomFormat): string {
  return asString(
    <div class="flex gap-2">
      <a class="button button--small" href={`/settings/custom-formats/${String(format.id)}/edit`}>
        Edit
      </a>
      <form
        method="post"
        action={`/settings/custom-formats/${String(format.id)}/delete`}
        data-confirm={`Delete custom format ${escapeHtml(format.name)}? Scores using it will be removed.`}
      >
        <button type="submit" class="button button--small button--danger-ghost">
          Delete
        </button>
      </form>
    </div>,
  );
}

function formatRow(format: CustomFormat, profiles: readonly QualityProfile[]): string {
  const uses = usesOf(format.id, profiles) || "Not used";
  return asString(
    <tr>
      <td>
        <strong>{escapeHtml(format.name)}</strong>
      </td>
      <td class="format-conditions">{conditionList(format)}</td>
      <td>{uses}</td>
      <td class="table__actions">{formatActions(format)}</td>
    </tr>,
  );
}

function profileChoices(profiles: readonly QualityProfile[], attempt: AddAttempt | undefined): string {
  return asString(
    <fieldset class="form__field">
      <legend class="form__label">Use the suggested scores in</legend>
      {profiles.map(({ id, name, mediaType }) => {
        const field = `profile_${String(id)}`;
        return asString(
          <label class="checkbox" for={`format-${field}`}>
            <input
              id={`format-${field}`}
              name={field}
              type="checkbox"
              checked={attempt?.values[field] === undefined ? undefined : true}
            />
            <span>
              {escapeHtml(name)} <span class="text-muted">({libraryFor(mediaType).longLabel})</span>
            </span>
          </label>,
        );
      })}
      <p class="form__hint">
        A format suggested at -10000 or lower is refused there. With no profile chosen, the formats are only added to
        the list.
      </p>
    </fieldset>,
  );
}

function importForm(profiles: readonly QualityProfile[], attempt: AddAttempt | undefined): string {
  const origin = attempt?.values.origin;
  return asString(
    <form
      method="post"
      action="/settings/custom-formats/import"
      enctype="multipart/form-data"
      class="form form--wide mt-4"
    >
      <p class="text-muted">
        Takes the JSON files of{" "}
        <a href="https://trash-guides.info/" rel="noreferrer noopener">
          TRaSH Guides
        </a>{" "}
        and what Radarr and Sonarr export. Choose files, paste one, or both.
      </p>
      <div class="form__field">
        <label class="form__label" for="format-origin">
          Written for
        </label>
        <select id="format-origin" name="origin" class="form__control" required>
          <option value="">Choose…</option>
          <option value="radarr" selected={origin === "radarr" ? true : undefined}>
            Radarr
          </option>
          <option value="sonarr" selected={origin === "sonarr" ? true : undefined}>
            Sonarr
          </option>
        </select>
        <p class="form__hint">They number sources and languages differently. The formats work for any video library.</p>
      </div>
      <div class="form__field">
        <label class="form__label" for="format-files">
          Files
        </label>
        <input id="format-files" name="files" class="form__control" type="file" accept=".json" multiple />
      </div>
      <div class="form__field">
        <label class="form__label" for="format-json">
          JSON
        </label>
        <textarea id="format-json" name="json" class="form__control" rows="6" spellcheck="false">
          {typed(attempt, "json")}
        </textarea>
      </div>
      {profileChoices(profiles, attempt)}
      <label class="checkbox" for="format-replace">
        <input
          id="format-replace"
          name="replace"
          type="checkbox"
          checked={attempt?.values.replace === undefined ? undefined : true}
        />
        <span>Replace formats that have the same name</span>
      </label>
      <div class="form__actions">
        <button type="submit" class="button button--primary">
          Import
        </button>
      </div>
    </form>,
  );
}

export function customFormatsSettings(db: Database, attempt?: AddAttempt): string {
  const repository = createReleasesRepository(db);
  const formats = repository.listCustomFormats();
  const profiles = repository.listQualityProfiles();
  const importing = attempt?.values.origin !== undefined;
  const rows = formats.map((format) => formatRow(format, profiles)).join("");
  return asString(
    <article class="card">
      <div class="section-head">
        <h2 class="card__title">Custom formats</h2>
      </div>
      <p class="text-muted">
        A custom format is a set of conditions on a release, such as its source, group or audio language. A{" "}
        <a href="/settings?section=quality-profiles">quality profile</a> gives it a score, which decides between
        releases of the same quality, or refuses the releases that match.
      </p>
      <div class="table-wrap">
        <table class="table mt-4">
          <thead>
            <tr>
              <th>Format</th>
              <th>Conditions</th>
              <th>Used by</th>
              <th>
                <span class="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows === "" ? (
              <tr>
                <td colspan="4" class="text-muted">
                  No custom formats yet.
                </td>
              </tr>
            ) : (
              rows
            )}
          </tbody>
        </table>
      </div>
      {addPanel({
        label: "Import from TRaSH Guides",
        empty: false,
        attempt: importing ? attempt : undefined,
        form: importForm(
          profiles.filter(({ mediaType }) => libraryFor(mediaType).media === "video"),
          importing ? attempt : undefined,
        ),
      })}
      {addPanel({
        label: "Add a custom format",
        empty: formats.length === 0 && !importing,
        attempt: importing ? undefined : attempt,
        form: asString(
          <form method="post" action="/settings/custom-formats" class="form form--wide mt-4">
            {customFormatFormFields(
              attemptedConditions(importing ? undefined : attempt),
              importing ? "" : (attempt?.values.name ?? ""),
            )}
            <div class="form__actions">
              <button type="submit" class="button button--primary">
                Create format
              </button>
            </div>
          </form>,
        ),
      })}
    </article>,
  );
}

function count(number: number): string {
  return `${String(number)} ${number === 1 ? "format" : "formats"}`;
}

/** What an import did, in a sentence. */
export function importWords({ added, replaced }: FormatImportResult): string {
  const parts = [
    ...(added > 0 ? [`${count(added)} added`] : []),
    ...(replaced > 0 ? [`${count(replaced)} replaced`] : []),
  ];
  return parts.length === 0 ? "No format was added." : `${parts.join(", ")}.`;
}

/** Shown when some of the formats did not come in. */
export function importReport(result: FormatImportResult, leftOut: readonly LeftOutFormat[]): string {
  const missing = [
    ...leftOut,
    ...result.kept.map((name) => ({ name, reason: "There is a format with this name already." })),
  ];
  return asString(
    <article class="card">
      <h2 class="card__title">{importWords(result)}</h2>
      <p class="text-muted">{count(missing.length)} left out:</p>
      <div class="table-wrap">
        <table class="table mt-4">
          <thead>
            <tr>
              <th>Format</th>
              <th>Reason</th>
            </tr>
          </thead>
          <tbody>
            {missing.map(({ name, reason }) =>
              asString(
                <tr>
                  <td>
                    <strong>{escapeHtml(name)}</strong>
                  </td>
                  <td class="format-conditions">{escapeHtml(reason)}</td>
                </tr>,
              ),
            )}
          </tbody>
        </table>
      </div>
      <div class="form__actions mt-4">
        <a class="button button--primary" href="/settings?section=custom-formats">
          Back to custom formats
        </a>
      </div>
    </article>,
  );
}
