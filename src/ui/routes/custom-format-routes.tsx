/* eslint-disable typescript/no-deprecated -- trusted same-origin form parsing */
import type { AnyElysia, Elysia } from "elysia";
import type { Database } from "bun:sqlite";
import { isCustomFormatCondition } from "../../core/releases/formats";
import { readFormats } from "../../core/releases/format-import";
import type { FormatOrigin, FormatReading } from "../../core/releases/format-import";
import { storeFormats } from "../../core/releases/format-store";
import { createReleasesRepository } from "../../core/releases/repository";
import type { CustomFormatCondition } from "../../core/releases/types";
import { registerSnapshot } from "../../core/undo";
import { redirectWithFlash, undoAction } from "../flash";
import { asString, escapeHtml } from "../html";
import { customFormatFormFields, importReport, importWords } from "./custom-format-views";
import { errorPage, formValue, page } from "./responses";
import { sectionNav } from "./settings";
import { rejectedAdd, settingsTrail } from "./settings-routes";
import type { SettingsRoutesDeps } from "./settings-routes";

const LIST_PATH = "/settings?section=custom-formats";
const FORMAT_TRAIL = settingsTrail("custom-formats", "Custom formats");
/** All formats of the guides together are about 1.5 MB. */
const IMPORT_LIMIT = 10_000_000;

interface Form {
  readonly get: (name: string) => unknown;
}

interface ImportForm extends Form {
  readonly getAll: (name: string) => readonly unknown[];
  readonly entries: () => Iterable<[string, unknown]>;
}

function conditionsFromForm(form: Form): readonly CustomFormatCondition[] {
  const conditions: CustomFormatCondition[] = [];
  for (let index = 0; formValue(form, `field_${String(index)}`) !== null; index += 1) {
    const read = (name: string): string => formValue(form, `${name}_${String(index)}`) ?? "";
    const candidate: unknown = {
      field: read("field").trim(),
      operator: read("operator").trim(),
      value: read("value"),
      ...(read("need") === "one" ? { optional: true } : {}),
    };
    if (isCustomFormatCondition(candidate)) {
      conditions.push(candidate);
    }
  }
  return conditions;
}

/** Why a format cannot have the name, null when it can. */
function nameProblem(db: Database, name: string, own?: number): string | null {
  if (name === "") {
    return "Enter a name for the format.";
  }
  const taken = createReleasesRepository(db)
    .listCustomFormats()
    .some((format) => format.name === name && format.id !== own);
  return taken ? `There is already a format named ${name}.` : null;
}

function notFound(deps: SettingsRoutesDeps): Response {
  return errorPage(deps, "Custom format not found", "That format no longer exists.", 404, undefined, "/settings");
}

function editPage(
  deps: SettingsRoutesDeps,
  id: number,
  shown: { readonly name: string; readonly conditions: readonly CustomFormatCondition[]; readonly error?: string },
): Response {
  const { name, conditions, error } = shown;
  const body = asString(
    <div class="settings">
      {sectionNav("custom-formats")}
      <div class="settings__panel">
        <article class="card">
          <div class="section-head">
            <h2 class="card__title">Edit custom format</h2>
          </div>
          {error === undefined ? undefined : (
            <p class="form__error" role="alert">
              {escapeHtml(error)}
            </p>
          )}
          <form method="post" action={`/settings/custom-formats/${String(id)}/edit`} class="form form--wide">
            {customFormatFormFields(conditions, name)}
            <div class="form__actions form__actions--sticky">
              <button type="submit" class="button button--primary">
                Save format
              </button>
              <a href={LIST_PATH} class="button button--ghost">
                Cancel
              </a>
            </div>
          </form>
        </article>
      </div>
    </div>,
  );
  const status = error === undefined ? 200 : 400;
  return page(deps, body, "Edit custom format", "/settings", status, undefined, FORMAT_TRAIL);
}

function readText(text: string, origin: FormatOrigin): FormatReading | null {
  try {
    return readFormats(JSON.parse(text), origin);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return null;
    }
    throw error;
  }
}

/** The pasted text and the chosen files, or why they cannot be read. */
async function readImport(form: ImportForm, origin: FormatOrigin): Promise<FormatReading | string> {
  const pasted = formValue(form, "json")?.trim() ?? "";
  const files = form
    .getAll("files")
    .filter((entry) => entry instanceof File)
    .filter((entry) => entry.size > 0);
  const size = files.reduce((sum, file) => sum + file.size, pasted.length);
  if (size === 0) {
    return "Choose a file or paste the JSON of a format.";
  }
  if (size > IMPORT_LIMIT) {
    return "That is more than 10 MB. Import fewer files at once.";
  }
  const texts = await Promise.all(files.map(async (file) => ({ name: file.name, text: await file.text() })));
  const parts = [...(pasted === "" ? [] : [{ name: "The pasted text", text: pasted }]), ...texts].map(
    ({ name, text }): FormatReading =>
      readText(text, origin) ?? { formats: [], leftOut: [{ name, reason: "This is not JSON." }] },
  );
  const reading = {
    formats: parts.flatMap(({ formats }) => formats),
    leftOut: parts.flatMap(({ leftOut }) => leftOut),
  };
  const [only] = reading.leftOut;
  return reading.formats.length === 0 && reading.leftOut.length === 1 && only !== undefined
    ? `${only.name}: ${only.reason}`
    : reading;
}

async function importFormats(deps: SettingsRoutesDeps, form: ImportForm): Promise<Response> {
  const origin = formValue(form, "origin");
  if (origin !== "radarr" && origin !== "sonarr") {
    return rejectedAdd(deps, "custom-formats", form, "Choose whether the formats were written for Radarr or Sonarr.");
  }
  const reading = await readImport(form, origin);
  if (typeof reading === "string") {
    return rejectedAdd(deps, "custom-formats", form, reading);
  }
  const profiles = createReleasesRepository(deps.db).listQualityProfiles();
  const result = storeFormats(deps.db, {
    formats: reading.formats,
    profileIds: profiles.map(({ id }) => id).filter((id) => formValue(form, `profile_${String(id)}`) !== null),
    replace: formValue(form, "replace") !== null,
  });
  deps.logger.info("custom formats imported", {
    added: result.added,
    replaced: result.replaced,
    leftOut: reading.leftOut.length + result.kept.length,
  });
  if (reading.leftOut.length === 0 && result.kept.length === 0) {
    return redirectWithFlash(LIST_PATH, { type: "success", message: importWords(result) });
  }
  const body = asString(
    <div class="settings">
      {sectionNav("custom-formats")}
      <div class="settings__panel">{importReport(result, reading.leftOut)}</div>
    </div>,
  );
  return page(deps, body, "Import custom formats", "/settings", 200, undefined, FORMAT_TRAIL);
}

export function withCustomFormatRoutes(app: AnyElysia, deps: SettingsRoutesDeps): AnyElysia {
  const repository = createReleasesRepository(deps.db);
  return (app as Elysia)
    .post("/settings/custom-formats", async ({ request }): Promise<Response> => {
      const form = await request.formData();
      const name = formValue(form, "name")?.trim() ?? "";
      const problem = nameProblem(deps.db, name);
      if (problem !== null) {
        return rejectedAdd(deps, "custom-formats", form, problem);
      }
      repository.createCustomFormat({ name, conditions: conditionsFromForm(form) });
      deps.logger.info("custom format created", { name });
      return redirectWithFlash(LIST_PATH, { type: "success", message: `Custom format "${name}" created.` });
    })
    .post("/settings/custom-formats/import", async ({ request }): Promise<Response> => {
      const response = await importFormats(deps, await request.formData());
      return response;
    })
    .get("/settings/custom-formats/:id/edit", ({ params }): Response => {
      const format = repository.findCustomFormat(Number(params.id));
      return format === null ? notFound(deps) : editPage(deps, format.id, format);
    })
    .post("/settings/custom-formats/:id/edit", async ({ params, request }): Promise<Response> => {
      const id = Number(params.id);
      const form = await request.formData();
      if (repository.findCustomFormat(id) === null) {
        return notFound(deps);
      }
      const name = formValue(form, "name")?.trim() ?? "";
      const conditions = conditionsFromForm(form);
      const problem = nameProblem(deps.db, name, id);
      if (problem !== null) {
        return editPage(deps, id, { name, conditions, error: problem });
      }
      repository.updateCustomFormat(id, { name, conditions });
      deps.logger.info("custom format updated", { id });
      return redirectWithFlash(LIST_PATH, { type: "success", message: `Custom format "${name}" saved.` });
    })
    .post("/settings/custom-formats/:id/delete", ({ params }): Response => {
      const id = Number(params.id);
      const format = repository.findCustomFormat(id);
      const removed = repository.deleteCustomFormat(id);
      if (format === null || removed === null) {
        return notFound(deps);
      }
      const token = registerSnapshot({ kind: "customFormat", name: format.name, removed });
      deps.logger.info("custom format deleted", { id });
      return redirectWithFlash(LIST_PATH, {
        type: "success",
        message: "Custom format deleted.",
        ...undoAction(token),
      });
    });
}
