import { connectionKeys, connectionSettings } from "../../core/media-servers/settings";

export const SETTING_KEYS = connectionKeys("jellyfin");

export const JELLYFIN_SETTINGS = connectionSettings("jellyfin");

/** Jellyfin's keys are letters and digits; anything else could break out of the header. */
export function isApiKey(value: string): boolean {
  return /^[\w-]+$/u.test(value);
}
