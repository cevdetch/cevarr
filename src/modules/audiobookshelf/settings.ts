import type { SettingDefinition, SettingsService } from "../../core/settings";
import type { AudiobookshelfConnection } from "./client";

const PREFIX = "audiobookshelf";

export const SETTING_KEYS = {
  baseUrl: `${PREFIX}.baseUrl`,
  apiKey: `${PREFIX}.apiKey`,
} as const;

export const AUDIOBOOKSHELF_SETTINGS: readonly SettingDefinition[] = [
  { key: SETTING_KEYS.baseUrl, default: "" },
  { key: SETTING_KEYS.apiKey, default: "", secret: true },
];

/** Null until both the address and the key are set. */
export function readConnection(settings: SettingsService): AudiobookshelfConnection | null {
  const baseUrl = settings.get(SETTING_KEYS.baseUrl) ?? "";
  const apiKey = settings.getSecret(SETTING_KEYS.apiKey) ?? "";
  return baseUrl === "" || apiKey === "" ? null : { baseUrl, apiKey };
}

/** Audiobookshelf's keys are tokens with dots; anything else could break out of the header. */
export function isApiKey(value: string): boolean {
  return /^[\w.-]+$/u.test(value);
}
