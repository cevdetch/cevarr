import { readCoreSettings } from "../../core/core-settings";
import { LANGUAGES } from "../../core/languages";
import type { SettingsService } from "../../core/settings";
import { defaultLanguage, ORIGINAL_LANGUAGE, SETTING_KEYS } from "../../modules/books/settings";
import { asString, escapeHtml } from "../html";

export function isBookLanguage(value: string): boolean {
  return value === ORIGINAL_LANGUAGE || LANGUAGES.some(({ code }) => code === value);
}

/** The settings of the books module, with those of the metadata. */
export function bookSettings(settings: SettingsService): string {
  const chosen = defaultLanguage(settings);
  const choices = [{ code: ORIGINAL_LANGUAGE, name: "Original language" }, ...LANGUAGES];
  return asString(
    <>
      <h3 class="card__title mt-4">Open Library (books)</h3>
      <p class="text-muted">
        Books are read from Open Library and Inventaire, which need no key. They ask applications
        for a way to reach their maintainer; leave this empty and Cevarr sends only its own name and
        version.
      </p>
      <form method="post" action="/settings" class="form mt-4">
        <input type="hidden" name="key" value="metadata.openLibraryContact" />
        <div class="form__field">
          <label class="form__label" for="open-library-contact">
            Contact sent to Open Library
          </label>
          <input
            id="open-library-contact"
            name="value"
            class="form__control"
            type="text"
            value={escapeHtml(readCoreSettings(settings).openLibraryContact)}
            placeholder="Nothing is sent"
          />
          <p class="form__hint">
            A web address or an e-mail address. It is sent with every request to Open Library, and
            also to Inventaire.
          </p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Save contact
          </button>
        </div>
      </form>
      <form method="post" action="/settings" class="form mt-4">
        <input type="hidden" name="key" value={SETTING_KEYS.defaultLanguage} />
        <div class="form__field">
          <label class="form__label" for="book-language">
            Default book language
          </label>
          <select id="book-language" name="value" class="form__control">
            {choices.map(({ code, name }) =>
              asString(
                <option value={code} selected={code === chosen ? true : undefined}>
                  {escapeHtml(name)}
                </option>,
              ),
            )}
          </select>
          <p class="form__hint">
            Preselected when a book is added. Books already added keep their language.
          </p>
        </div>
        <div class="form__actions">
          <button type="submit" class="button button--primary">
            Save book language
          </button>
        </div>
      </form>
    </>,
  );
}
