import { libraryFor } from "../../core/libraries";
import { HDR_FORMATS, VIDEO_CODECS } from "../../core/releases/parser";
import type { QualityProfile } from "../../core/releases/types";
import { asString } from "../html";
import { orderedChoices, readOrderedChoices } from "./ordered-choices";
import type { Choice } from "./ordered-choices";

export type VideoPreferences = Pick<QualityProfile, "codecPreference" | "hdrPreference">;

const HDR_FIELD = "hdrPreference";
const CODEC_FIELD = "codecPreference";

/** The known names, and those a profile holds besides them. */
function choicesOf(known: readonly string[], stored: readonly string[]): readonly Choice[] {
  return [...new Set([...known, ...stored])].map((value) => ({ value, label: value }));
}

/** The HDR formats and codecs a video profile prefers, in order. */
export function videoPreferenceFields(
  profile: QualityProfile,
  { hdrPreference, codecPreference }: VideoPreferences,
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
      <h2 class="card__title">HDR and codec</h2>
      <p class="form__hint">
        These decide between releases of the same quality with the same custom format score, HDR
        first. No release is refused for them, and no file is replaced for them. Choose Dolby Vision
        only if your screen supports it: without an HDR10 layer it shows wrong colours elsewhere.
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
  { hdrPreference, codecPreference }: QualityProfile,
): VideoPreferences {
  return {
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
