import { libraryFor } from "../../core/libraries";
import { qualitiesFor, qualityName } from "../../core/releases/known-qualities";
import type { Quality, QualityProfile } from "../../core/releases/types";
import { asString, escapeHtml } from "../html";
import { formValue } from "./responses";

interface Form {
  readonly get: (name: string) => unknown;
  readonly getAll: (name: string) => readonly unknown[];
}

/** One quality of the list, with its delay as typed. */
export interface Rung {
  readonly name: string;
  readonly delay: string;
}

/** The list and the cutoff as the form holds them, which may differ from what is stored. */
export interface Ladder {
  readonly rungs: readonly Rung[];
  /** The name of the quality, or "" when one has to be chosen. */
  readonly cutoff: string;
}

/** Which row's button was used and what to say about it. */
export interface Moved {
  readonly focus: string;
  readonly message: string;
}

export interface LadderErrors {
  readonly list?: string;
  readonly cutoff?: string;
}

function offeredFor(profile: QualityProfile): ReadonlyMap<string, Quality> {
  return new Map(
    qualitiesFor(profile.mediaType, profile.qualities).map((quality) => [
      qualityName(quality),
      quality,
    ]),
  );
}

export function storedLadder(profile: QualityProfile): Ladder {
  const rungs = profile.qualities.map((quality, index) => ({
    name: qualityName(quality),
    delay: String(profile.qualityDelays[index] ?? 0),
  }));
  return { rungs, cutoff: rungs[Math.min(profile.cutoff, rungs.length - 1)]?.name ?? "" };
}

/** The posted list without unknown and repeated qualities, which are reported. */
export function readLadder(
  form: Form,
  profile: QualityProfile,
): { readonly ladder: Ladder; readonly problem?: string } {
  const offered = offeredFor(profile);
  const delays = form.getAll("qualityDelay");
  const rungs: Rung[] = [];
  let problem: string | undefined;
  for (const [index, value] of form.getAll("quality").entries()) {
    const name = typeof value === "string" ? value : "";
    const delay = delays[index];
    if (!offered.has(name)) {
      problem = `${name} is not a quality of this library.`;
    } else if (rungs.some((rung) => rung.name === name)) {
      problem = `${name} is in the list twice.`;
    } else {
      rungs.push({ name, delay: typeof delay === "string" ? delay : "" });
    }
  }
  const asked = formValue(form, "cutoff") ?? "";
  const cutoff = rungs.some((rung) => rung.name === asked) ? asked : "";
  return { ladder: { rungs, cutoff }, problem };
}

/** What the profile stores for a list whose cutoff is chosen. */
export function ladderValues(
  { rungs, cutoff }: Ladder,
  profile: QualityProfile,
): {
  readonly qualities: readonly Quality[];
  readonly qualityDelays: readonly number[];
  readonly cutoff: number;
} {
  const offered = offeredFor(profile);
  return {
    qualities: rungs.flatMap(({ name }) => offered.get(name) ?? []),
    qualityDelays: rungs.map(({ delay }) => {
      const minutes = Math.trunc(Number(delay));
      return Number.isFinite(minutes) ? Math.max(0, minutes) : 0;
    }),
    cutoff: rungs.findIndex((rung) => rung.name === cutoff),
  };
}

function position(rungs: readonly Rung[], name: string): string {
  const index = rungs.findIndex((rung) => rung.name === name);
  return `${name} is now number ${String(index + 1)} of ${String(rungs.length)}.`;
}

/** The list after one of its buttons, or null when the button names an unknown quality. */
export function moveQuality(
  ladder: Ladder,
  move: string,
  profile: QualityProfile,
): { readonly ladder: Ladder; readonly moved: Moved } | null {
  const split = move.indexOf(":");
  const action = move.slice(0, split);
  const name = move.slice(split + 1);
  if (!offeredFor(profile).has(name)) {
    return null;
  }
  const rungs = [...ladder.rungs];
  const index = rungs.findIndex((rung) => rung.name === name);
  if (action === "add") {
    if (index !== -1) {
      return null;
    }
    rungs.push({ name, delay: "0" });
    return {
      ladder: { ...ladder, rungs },
      moved: { focus: `up:${name}`, message: position(rungs, name) },
    };
  }
  const [rung] = index === -1 ? [] : rungs.splice(index, 1);
  if (rung === undefined) {
    return null;
  }
  if (action === "remove") {
    const next = rungs[Math.min(index, rungs.length - 1)];
    return {
      ladder: { rungs, cutoff: ladder.cutoff === name ? "" : ladder.cutoff },
      moved: {
        focus: next === undefined ? `add:${name}` : `remove:${next.name}`,
        message: `${name} removed from the list.`,
      },
    };
  }
  if (action !== "up" && action !== "down") {
    return null;
  }
  const to = action === "up" ? Math.max(0, index - 1) : Math.min(rungs.length, index + 1);
  rungs.splice(to, 0, rung);
  return { ladder: { ...ladder, rungs }, moved: { focus: move, message: position(rungs, name) } };
}

const BELOW_NOW = "Below the cutoff: grabbed on its own only when there is no file";
/** {n} stands for the minutes; the script fills it in too. */
const BELOW_WAIT = "Below the cutoff: grabbed on its own only when there is no file, after {n} min";

/** What happens to a release of a quality below the cutoff. A delay of 0 uses the general one. */
function belowNote(delay: string, globalDelay: number): string {
  const own = Math.trunc(Number(delay));
  const minutes = own > 0 ? own : globalDelay;
  return minutes > 0 ? BELOW_WAIT.replace("{n}", () => String(minutes)) : BELOW_NOW;
}

/** A button that changes the list; it sends the form back without saving. */
function moveButton(options: {
  readonly move: string;
  readonly text: string;
  readonly label: string;
  readonly focus: string | undefined;
  readonly unusable?: boolean;
  readonly quiet?: boolean;
}): string {
  return asString(
    <button
      type="submit"
      name="move"
      value={escapeHtml(options.move)}
      class={options.quiet === true ? "button button--small button--ghost" : "button button--small"}
      formnovalidate
      aria-label={escapeHtml(options.label)}
      autofocus={options.focus === options.move ? true : undefined}
      aria-disabled={options.unusable === true ? "true" : undefined}
    >
      {escapeHtml(options.text)}
    </button>,
  );
}

function listRow(options: {
  readonly rung: Rung;
  readonly index: number;
  readonly count: number;
  readonly focus: string | undefined;
  /** Where the cutoff is in the list, or -1 while none is chosen. */
  readonly cutoffIndex: number;
  readonly globalDelay: number;
}): string {
  const { rung, index, count, focus, cutoffIndex, globalDelay } = options;
  const { name } = rung;
  const below = cutoffIndex !== -1 && index > cutoffIndex;
  return asString(
    <li class="order__row">
      <span class="order__number" aria-hidden="true">
        {String(index + 1)}
      </span>
      <span class="order__name">{escapeHtml(name)}</span>
      <input type="hidden" name="quality" value={escapeHtml(name)} />
      <label class="order__delay">
        <span aria-hidden="true">Delay (min)</span>
        <input
          type="number"
          name="qualityDelay"
          min="0"
          step="1"
          class="form__control"
          aria-label={escapeHtml(`Delay of ${name} in minutes`)}
          value={escapeHtml(rung.delay)}
        />
      </label>
      <span class="order__buttons">
        {moveButton({
          move: `up:${name}`,
          text: "Up",
          label: `Move ${name} up`,
          focus,
          unusable: index === 0,
        })}
        {moveButton({
          move: `down:${name}`,
          text: "Down",
          label: `Move ${name} down`,
          focus,
          unusable: index === count - 1,
        })}
        {moveButton({ move: `remove:${name}`, text: "Remove", label: `Remove ${name}`, focus })}
      </span>
      <span class="order__note" data-below hidden={below ? undefined : true}>
        {below ? escapeHtml(belowNote(rung.delay, globalDelay)) : ""}
      </span>
      <span class="order__line" data-line hidden={index === cutoffIndex ? undefined : true}>
        Quality cutoff
      </span>
    </li>,
  );
}

function cutoffField(
  { rungs, cutoff }: Ladder,
  profile: QualityProfile,
  error: string | undefined,
): string {
  const audio =
    libraryFor(profile.mediaType).media === "video"
      ? " Only a better audio language still replaces it."
      : "";
  return asString(
    <div class="form__field">
      <label class="form__label" for="profile-cutoff">
        Quality cutoff
      </label>
      <select
        id="profile-cutoff"
        name="cutoff"
        class="form__control"
        required
        aria-invalid={error === undefined ? undefined : "true"}
        aria-describedby={error === undefined ? "cutoff-hint" : "cutoff-error cutoff-hint"}
      >
        {cutoff === "" ? (
          <option value="" selected>
            Choose a quality
          </option>
        ) : undefined}
        {rungs.map(({ name }) =>
          asString(
            <option value={escapeHtml(name)} selected={name === cutoff ? true : undefined}>
              {escapeHtml(name)}
            </option>,
          ),
        )}
      </select>
      {error === undefined ? undefined : (
        <p class="form__error" id="cutoff-error">
          {escapeHtml(error)}
        </p>
      )}
      <p class="form__hint" id="cutoff-hint">
        {`Once a file is this quality or better, a better quality no longer replaces it.${audio}`}
      </p>
    </div>,
  );
}

/** The ordered list of qualities, the ones left out, and the cutoff among those listed. */
export function ladderFields(options: {
  readonly profile: QualityProfile;
  readonly ladder: Ladder;
  readonly errors: LadderErrors;
  readonly focus?: string;
  /** The delay set under Download clients, in minutes. */
  readonly globalDelay: number;
}): string {
  const { profile, ladder, errors, focus, globalDelay } = options;
  const cutoffIndex = ladder.rungs.findIndex((rung) => rung.name === ladder.cutoff);
  const listed = new Set(ladder.rungs.map((rung) => rung.name));
  const others = [...offeredFor(profile).keys()].filter((name) => !listed.has(name));
  return asString(
    <div
      class="order"
      data-order
      data-global-delay={String(globalDelay)}
      data-below-wait={BELOW_WAIT}
      data-below-now={BELOW_NOW}
    >
      <h3 class="card__title" id="qualities-title">
        Qualities
      </h3>
      <p class="form__hint">
        Best first. A quality that is not in the list is never taken. A release below the quality
        cutoff is grabbed on its own only when there is no file. A delay holds it until it has been
        seen that long; 0 uses the delay set under Download clients.
      </p>
      {errors.list === undefined ? undefined : (
        <p class="form__error" role="alert">
          {escapeHtml(errors.list)}
        </p>
      )}
      {ladder.rungs.length === 0 ? (
        <p class="text-muted">No quality in the list.</p>
      ) : (
        <ol class="order__list" aria-labelledby="qualities-title">
          {ladder.rungs.map((rung, index) =>
            listRow({
              rung,
              index,
              count: ladder.rungs.length,
              focus,
              cutoffIndex,
              globalDelay,
            }),
          )}
        </ol>
      )}
      <h4 class="form__label" id="other-qualities-title">
        Not in the list
      </h4>
      {others.length === 0 ? (
        <p class="text-muted">Every quality is in the list.</p>
      ) : (
        <ul class="order__others" aria-labelledby="other-qualities-title">
          {others.map((name) =>
            asString(
              <li>
                {moveButton({
                  move: `add:${name}`,
                  text: `Add ${name}`,
                  label: `Add ${name}`,
                  focus,
                  quiet: true,
                })}
              </li>,
            ),
          )}
        </ul>
      )}
      {cutoffField(ladder, profile, errors.cutoff)}
    </div>,
  );
}
