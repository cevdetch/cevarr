import type { SettingDefinition, SettingsService } from "../../core/settings";

export const SETTING_KEYS = { defaultLanguage: "books.defaultLanguage" } as const;

/** The default language that means each book's own. */
export const ORIGINAL_LANGUAGE = "original";

export const BOOKS_SETTINGS: readonly SettingDefinition[] = [
  { key: SETTING_KEYS.defaultLanguage, default: ORIGINAL_LANGUAGE },
];

/** "original" or a language code. */
export function defaultLanguage(settings: SettingsService): string {
  const value = settings.get(SETTING_KEYS.defaultLanguage) ?? "";
  return value === "" ? ORIGINAL_LANGUAGE : value;
}
