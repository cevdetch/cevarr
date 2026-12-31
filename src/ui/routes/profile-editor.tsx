import { libraryFor } from "../../core/libraries";
import { needsVideo } from "../../core/releases/rules";
import type { CustomFormat, QualityProfile } from "../../core/releases/types";
import { asString, escapeHtml } from "../html";
import { audioLanguageFields } from "./audio-languages";
import { conditionList } from "./custom-format-views";
import { ladderFields } from "./quality-ladder";
import type { Ladder, LadderErrors, Moved } from "./quality-ladder";
import { sectionNav } from "./settings";
import { videoPreferenceFields } from "./video-preferences";
import type { VideoPreferences } from "./video-preferences";

/** What the editor shows: the stored profile, or what was typed and not yet saved. */
export interface ProfileDraft {
  readonly name: string;
  readonly ladder: Ladder;
  readonly languages: readonly string[];
  readonly preferences: VideoPreferences;
  /** Format scores as typed, by format id. */
  readonly scores: ReadonlyMap<number, string>;
  /** Formats whose releases are not taken. */
  readonly refused: ReadonlySet<number>;
}

export interface ProfileErrors extends LadderErrors {
  readonly name?: string;
}

type FormatDraft = Pick<ProfileDraft, "scores" | "refused">;

/** Formats only a video can match are left out elsewhere; one in use stays, so it can be taken off. */
function formatsFor(
  profile: QualityProfile,
  formats: readonly CustomFormat[],
  { scores, refused }: FormatDraft,
): readonly CustomFormat[] {
  if (libraryFor(profile.mediaType).media === "video") {
    return formats;
  }
  return formats.filter(
    ({ id, conditions }) =>
      refused.has(id) || (scores.get(id) ?? "0") !== "0" || !conditions.some((condition) => needsVideo(condition)),
  );
}

function formatRows(formats: readonly CustomFormat[], { scores, refused }: FormatDraft): readonly string[] {
  return formats.map((format) =>
    asString(
      <tr>
        <td>
          <strong>{escapeHtml(format.name)}</strong>
          <span class="table__sub format-conditions">{conditionList(format)}</span>
        </td>
        <td>
          <input
            id={`format-score-${String(format.id)}`}
            name={`formatScore_${String(format.id)}`}
            type="number"
            step="1"
            class="form__control"
            aria-label={escapeHtml(`Score of ${format.name}`)}
            value={escapeHtml(scores.get(format.id) ?? "0")}
          />
        </td>
        <td data-label="">
          <label class="checkbox" for={`format-refuse-${String(format.id)}`}>
            <input
              id={`format-refuse-${String(format.id)}`}
              name={`formatRefuse_${String(format.id)}`}
              type="checkbox"
              aria-label={escapeHtml(`Refuse ${format.name}`)}
              checked={refused.has(format.id) ? true : undefined}
            />
            <span>Refuse</span>
          </label>
        </td>
      </tr>,
    ),
  );
}

export function profileEditor(options: {
  readonly profile: QualityProfile;
  readonly formats: readonly CustomFormat[];
  readonly draft: ProfileDraft;
  readonly errors?: ProfileErrors;
  readonly moved?: Moved;
  readonly globalDelay: number;
  /** The draft differs from what is stored, so leaving the page asks first. */
  readonly unsaved?: boolean;
}): string {
  const { profile, formats, draft, errors = {}, moved, globalDelay } = options;
  const unsaved = options.unsaved === true ? true : undefined;
  const action = `/settings/quality-profiles/${String(profile.id)}`;
  const rows = formatRows(formatsFor(profile, formats, draft), draft);
  return asString(
    <div class="settings">
      {sectionNav("quality-profiles")}
      <div class="settings__panel">
        <article class="card">
          <form method="post" action={action} class="form form--wide" data-order-form data-unsaved={unsaved}>
            {/* Enter in a field uses the first button of a form. */}
            <button type="submit" class="visually-hidden" tabindex="-1" aria-hidden="true">
              Save profile
            </button>
            <div class="form__field">
              <label class="form__label" for="profile-name">
                Name
              </label>
              <input
                id="profile-name"
                name="name"
                class="form__control"
                required
                value={escapeHtml(draft.name)}
                aria-invalid={errors.name === undefined ? undefined : "true"}
                aria-describedby={errors.name === undefined ? undefined : "name-error"}
              />
              {errors.name === undefined ? undefined : (
                <p class="form__error" id="name-error">
                  {escapeHtml(errors.name)}
                </p>
              )}
            </div>
            {ladderFields({
              profile,
              ladder: draft.ladder,
              errors,
              focus: moved?.focus,
              globalDelay,
            })}
            <p class="visually-hidden" role="status" data-order-status>
              {escapeHtml(moved?.message ?? "")}
            </p>
            {audioLanguageFields({ ...profile, languages: draft.languages })}
            {videoPreferenceFields(profile, draft.preferences)}
            <h2 class="card__title">Custom format scores</h2>
            <div class="table-wrap">
              <table class="table">
                <thead>
                  <tr>
                    <th>Format</th>
                    <th>Score</th>
                    <th>Refuse</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 ? (
                    <tr>
                      <td colspan="3" class="text-muted">
                        {formats.length === 0
                          ? "No custom formats yet. Create some under Custom formats."
                          : "The custom formats are all about video."}
                      </td>
                    </tr>
                  ) : (
                    rows.join("")
                  )}
                </tbody>
              </table>
            </div>
            <p class="form__hint">
              Releases matching a format gain its score; higher totals rank first between equal qualities. A format set
              to Refuse keeps its releases from being taken, unless you grab one yourself. 0 without Refuse leaves the
              format unused.
            </p>
            <div class="form__actions form__actions--sticky">
              <button type="submit" class="button button--primary">
                Save profile
              </button>
              <a href="/settings?section=quality-profiles" class="button button--ghost">
                Cancel
              </a>
            </div>
          </form>
        </article>
      </div>
    </div>,
  );
}
