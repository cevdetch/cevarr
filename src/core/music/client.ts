import { readCoreSettings } from "../core-settings";
import { createMusicBrainzClient } from "../metadata/musicbrainz";
import type { MusicBrainzClient } from "../metadata/musicbrainz";
import { createRequestQueue } from "../metadata/request-queue";
import type { SettingsService } from "../settings";

/** MusicBrainz allows one request a second on average. */
const SPACING_MS = 1100;

/** The name Cevarr gives itself, with the contact the admin chose to add. */
export function musicBrainzUserAgent(version: string, contact: string): string {
  // Headers take plain characters only, and a bracket would end the comment early.
  const comment = contact.replaceAll(/[^ -~]|[()\\]/gu, "").trim();
  return comment === "" ? `Cevarr/${version}` : `Cevarr/${version} ( ${comment} )`;
}

export function createMusicBrainz(options: {
  readonly settings: SettingsService;
  readonly version: string;
}): MusicBrainzClient {
  const { settings, version } = options;
  return createMusicBrainzClient({
    userAgent: () => musicBrainzUserAgent(version, readCoreSettings(settings).musicbrainzContact),
    queue: createRequestQueue({
      spacingMs: SPACING_MS,
      now: () => performance.now(),
      sleep: async (ms) => {
        await Bun.sleep(ms);
      },
    }),
  });
}
