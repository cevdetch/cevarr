import type { SettingDefinition, SettingsService } from "../../core/settings";
import type { JellyfinConnection } from "./client";

const PREFIX = "jellyfin";

export const SETTING_KEYS = {
  baseUrl: `${PREFIX}.baseUrl`,
  apiKey: `${PREFIX}.apiKey`,
} as const;

export const JELLYFIN_SETTINGS: readonly SettingDefinition[] = [
  { key: SETTING_KEYS.baseUrl, default: "" },
  { key: SETTING_KEYS.apiKey, default: "", secret: true },
];

/** Null until both the address and the key are set. */
export function readConnection(settings: SettingsService): JellyfinConnection | null {
  const baseUrl = settings.get(SETTING_KEYS.baseUrl) ?? "";
  const apiKey = settings.getSecret(SETTING_KEYS.apiKey) ?? "";
  return baseUrl === "" || apiKey === "" ? null : { baseUrl, apiKey };
}

/** The address as it is stored; null when it is not a usable one. */
export function parseBaseUrl(value: string): string | null {
  const url = URL.parse(value.trim());
  if (
    url === null ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    return null;
  }
  return url.href.replace(/\/+$/u, "");
}

/** Jellyfin's keys are letters and digits; anything else could break out of the header. */
export function isApiKey(value: string): boolean {
  return /^[\w-]+$/u.test(value);
}
