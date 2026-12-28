import { connectionKeys, connectionSettings } from "../../core/media-servers/settings";

export const SETTING_KEYS = connectionKeys("audiobookshelf");

export const AUDIOBOOKSHELF_SETTINGS = connectionSettings("audiobookshelf");

/** Audiobookshelf's keys are tokens with dots; anything else could break out of the header. */
export function isApiKey(value: string): boolean {
  return /^[\w.-]+$/u.test(value);
}
