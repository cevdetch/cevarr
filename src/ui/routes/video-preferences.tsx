import { libraryFor } from "../../core/libraries";
import { HDR_FORMATS, VIDEO_CODECS } from "../../core/releases/parser";
import type { QualityProfile } from "../../core/releases/types";
import { asString, escapeHtml } from "../html";
import { formValue } from "./responses";
import { orderedChoices, readOrderedChoices } from "./ordered-choices";
import type { Choice } from "./ordered-choices";

export type VideoPreferences = Pick<
  QualityProfile,
  "codecPreference" | "hdrPreference" | "preferDualAudio" | "preferredGroups"
>;

const HDR_FIELD = "hdrPreference";
const CODEC_FIELD = "codecPreference";
const GROUPS_FIELD = "preferredGroups";
const DUAL_AUDIO_FIELD = "preferDualAudio";

/** The known names, and those a profile holds besides them. */
function choicesOf(known: readonly string[], stored: readonly string[]): readonly Choice[] {
  return [...new Set([...known, ...stored])].map((value) => ({ value, label: value }));
}

/** Group names as typed, each once whatever its capitals. */
function readGroups(typed: string): readonly string[] {
  const names = new Map<string, string>();
  for (const name of typed.split(",").map((part) => part.trim())) {
    const key = name.toLowerCase();
    if (name !== "" && !names.has(key)) {
      names.set(key, name);
    }
  }
  return [...names.values()];
}

/** What a video profile prefers between releases that are otherwise equal. */
export function videoPreferenceFields(
  profile: QualityProfile,
  { hdrPreference, codecPreference, preferDualAudio, preferredGroups }: VideoPreferences,
): string {
  if (libraryFor(profile.mediaType).media !== "video") {
    return "";
  }
  const hdr = orderedChoices({
    field: HDR_FIELD,
    id: "hdr-preference",
    noun: "HDR format",
    nothing: "No preference",
    choices: choicesOf(HDR_FORMATS, profile.hdrPreference),
    chosen: hdrPreference,
  });
  const codecs = orderedChoices({
    field: CODEC_FIELD,
    id: "codec-preference",
    noun: "codec",
    nothing: "No preference",
    choices: choicesOf(VIDEO_CODECS, profile.codecPreference),
    chosen: codecPreference,
  });
  return asString(
    <>
      <h2 class="card__title">Preferences between equal releases</h2>
      <p class="form__hint">
        These decide between releases of the same quality with the same custom format score, in the order they stand
        here. No release is refused for them, and no file is replaced for them.
      </p>
      <label class="checkbox">
        <input name={DUAL_AUDIO_FIELD} type="checkbox" checked={preferDualAudio ? true : undefined} />
        <span>Prefer dual audio, a release with more than one language to hear</span>
      </label>
      <div class="form__field">
        <label class="form__label" for="preferred-groups">
          Preferred release groups
        </label>
        <input
          id="preferred-groups"
          name={GROUPS_FIELD}
          class="form__control"
          autocomplete="off"
          spellcheck="false"
          value={escapeHtml(preferredGroups.join(", "))}
          aria-describedby="preferred-groups-hint"
        />
        <p class="form__hint" id="preferred-groups-hint">
          Best first, separated by commas.
        </p>
      </div>
      <p class="form__hint">
        Choose Dolby Vision only if your screen supports it: without an HDR10 layer it shows wrong colours elsewhere.
        SDR also stands for releases that name no HDR format.
      </p>
      {hdr}
      {codecs}
    </>,
  );
}

/** The chosen preferences. A form without them keeps those of the profile. */
export function readVideoPreferences(
  form: { readonly get: (name: string) => unknown },
  { hdrPreference, codecPreference, preferDualAudio, preferredGroups }: QualityProfile,
): VideoPreferences {
  const groups = formValue(form, GROUPS_FIELD);
  return {
    preferredGroups: groups === null ? preferredGroups : readGroups(groups),
    // An unticked box sends nothing, so the field beside it tells whether it was there.
    preferDualAudio: groups === null ? preferDualAudio : formValue(form, DUAL_AUDIO_FIELD) !== null,
    hdrPreference: readOrderedChoices(form, {
      field: HDR_FIELD,
      choices: choicesOf(HDR_FORMATS, hdrPreference),
      stored: hdrPreference,
    }),
    codecPreference: readOrderedChoices(form, {
      field: CODEC_FIELD,
      choices: choicesOf(VIDEO_CODECS, codecPreference),
      stored: codecPreference,
    }),
  };
}
