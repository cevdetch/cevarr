/** The language titles are matched, searched and filed in. */
export const TITLE_LANGUAGE = "en-US";

/** Languages metadata can be shown in, by the code TMDB takes. */
export const METADATA_LANGUAGES: readonly { readonly code: string; readonly name: string }[] = [
  { code: "ar-SA", name: "Arabic" },
  { code: "bg-BG", name: "Bulgarian" },
  { code: "ca-ES", name: "Catalan" },
  { code: "zh-CN", name: "Chinese (China)" },
  { code: "zh-TW", name: "Chinese (Taiwan)" },
  { code: "hr-HR", name: "Croatian" },
  { code: "cs-CZ", name: "Czech" },
  { code: "da-DK", name: "Danish" },
  { code: "nl-NL", name: "Dutch" },
  { code: TITLE_LANGUAGE, name: "English" },
  { code: "fi-FI", name: "Finnish" },
  { code: "fr-FR", name: "French" },
  { code: "fr-CA", name: "French (Canada)" },
  { code: "de-DE", name: "German" },
  { code: "el-GR", name: "Greek" },
  { code: "he-IL", name: "Hebrew" },
  { code: "hu-HU", name: "Hungarian" },
  { code: "id-ID", name: "Indonesian" },
  { code: "it-IT", name: "Italian" },
  { code: "ja-JP", name: "Japanese" },
  { code: "ko-KR", name: "Korean" },
  { code: "ku-TR", name: "Kurdish" },
  { code: "no-NO", name: "Norwegian" },
  { code: "fa-IR", name: "Persian" },
  { code: "pl-PL", name: "Polish" },
  { code: "pt-PT", name: "Portuguese" },
  { code: "pt-BR", name: "Portuguese (Brazil)" },
  { code: "ro-RO", name: "Romanian" },
  { code: "ru-RU", name: "Russian" },
  { code: "sr-RS", name: "Serbian" },
  { code: "sk-SK", name: "Slovak" },
  { code: "es-ES", name: "Spanish" },
  { code: "es-MX", name: "Spanish (Mexico)" },
  { code: "sv-SE", name: "Swedish" },
  { code: "th-TH", name: "Thai" },
  { code: "tr-TR", name: "Turkish" },
  { code: "uk-UA", name: "Ukrainian" },
  { code: "vi-VN", name: "Vietnamese" },
];

export function isMetadataLanguage(code: string): boolean {
  return METADATA_LANGUAGES.some((language) => language.code === code);
}
