import { readCoreSettings } from "../../core/core-settings";
import { METADATA_LANGUAGES } from "../../core/metadata/languages";
import type { SettingsService } from "../../core/settings";
import { asString } from "../html";

/** The form that chooses the language of descriptions. */
export function metadataLanguageForm(settings: SettingsService): string {
  const chosen = readCoreSettings(settings).metadataLanguage;
  const options = METADATA_LANGUAGES.map(({ code, name }): string =>
    asString(
      <option value={code} selected={code === chosen ? true : undefined}>
        {name}
      </option>,
    ),
  );
  return asString(
    <form method="post" action="/settings" class="form mt-4">
      <input type="hidden" name="key" value="metadata.language" />
      <div class="form__field">
        <label class="form__label" for="metadata-language">
          Language of descriptions
        </label>
        <select id="metadata-language" name="value" class="form__control">
          {options}
        </select>
        <p class="form__hint">
          Descriptions, posters, and season and episode titles; English where TMDB has no
          translation. Movie and series titles stay English, because releases are matched by them.
          Existing items change at their next metadata refresh.
        </p>
      </div>
      <div class="form__actions">
        <button type="submit" class="button button--primary">
          Save language
        </button>
      </div>
    </form>,
  );
}
