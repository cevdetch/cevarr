import { LANGUAGES } from "../../core/languages";
import { libraryFor } from "../../core/libraries";
import { ORIGINAL_LANGUAGE } from "../../core/releases/audio-standing";
import type { QualityProfile } from "../../core/releases/types";
import { asString } from "../html";
import { orderedChoices, readOrderedChoices } from "./ordered-choices";
import type { Choice } from "./ordered-choices";

const FIELD = "audioLanguage";

/** Releases do not tell the variants of a language apart. */
const CHOICES: readonly Choice[] = [
  { value: ORIGINAL_LANGUAGE, label: "Original language" },
  ...LANGUAGES.filter(({ code }) => !code.includes("-")).map(({ code, name }) => ({
    value: code,
    label: name,
  })),
];

/** The audio languages of a profile in order, with a free choice behind them. */
export function audioLanguageFields({ mediaType, languages }: QualityProfile): string {
  if (libraryFor(mediaType).media !== "video") {
    return "";
  }
  const fields = orderedChoices({
    field: FIELD,
    id: "audio-language",
    noun: "choice",
    nothing: "Any language",
    choices: CHOICES,
    chosen: languages,
  });
  return asString(
    <>
      <h2 class="card__title">Audio languages</h2>
      <p class="form__hint">
        For dubbed movies and series, choose the dub first and Original language second: the
        original is taken when there is no dub yet, and replaced once one appears. A language that
        is not chosen is never taken. A better language counts more than a better quality, as long
        as the quality is within the cutoff. Releases are also searched for by the title in these
        languages.
      </p>
      {fields}
    </>,
  );
}

/** The chosen languages, best first. A form without them keeps those of the profile. */
export function readAudioLanguages(
  form: { readonly get: (name: string) => unknown },
  { languages }: QualityProfile,
): readonly string[] {
  return readOrderedChoices(form, { field: FIELD, choices: CHOICES, stored: languages });
}
