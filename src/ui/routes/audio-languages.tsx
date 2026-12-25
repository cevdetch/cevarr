import { LANGUAGES } from "../../core/languages";
import type { Language } from "../../core/languages";
import { libraryFor } from "../../core/libraries";
import { ORIGINAL_LANGUAGE } from "../../core/releases/audio-standing";
import type { QualityProfile } from "../../core/releases/types";
import { asString } from "../html";
import { formValue } from "./responses";

const MIN_CHOICES = 3;

/** Releases do not tell the variants of a language apart. */
const CHOICES: readonly Language[] = [
  { code: ORIGINAL_LANGUAGE, name: "Original language" },
  ...LANGUAGES.filter(({ code }) => !code.includes("-")),
];

const ORDINALS = ["First", "Second", "Third"];

/** The audio languages of a profile in order, with a free choice behind them. */
export function audioLanguageFields({ mediaType, languages }: QualityProfile): string {
  if (libraryFor(mediaType).media !== "video") {
    return "";
  }
  const count = Math.max(MIN_CHOICES, languages.length + 1);
  const fields = Array.from({ length: count }, (_, index): string => {
    const id = `audio-language-${String(index)}`;
    const options = CHOICES.map(({ code, name }): string =>
      asString(
        <option value={code} selected={code === languages[index] ? true : undefined}>
          {name}
        </option>,
      ),
    );
    return asString(
      <div class="form__field">
        <label class="form__label" for={id}>
          {`${ORDINALS[index] ?? `${String(index + 1)}th`} choice`}
        </label>
        <select id={id} name={`audioLanguage_${String(index)}`} class="form__control">
          <option value="">{index === 0 ? "Any language" : "None"}</option>
          {options}
        </select>
      </div>,
    );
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
  if (formValue(form, "audioLanguage_0") === null) {
    return languages;
  }
  const known = new Set(CHOICES.map(({ code }) => code));
  const chosen = new Set<string>();
  for (let index = 0; ; index += 1) {
    const code = formValue(form, `audioLanguage_${String(index)}`);
    if (code === null) {
      return [...chosen];
    }
    if (known.has(code)) {
      chosen.add(code);
    }
  }
}
