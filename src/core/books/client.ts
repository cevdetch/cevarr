import { readCoreSettings } from "../core-settings";
import { createInventaireClient } from "../metadata/inventaire";
import type { InventaireClient } from "../metadata/inventaire";
import { createOpenLibraryClient } from "../metadata/open-library";
import type { OpenLibraryClient } from "../metadata/open-library";
import { createRequestQueue } from "../metadata/request-queue";
import type { RequestQueue } from "../metadata/request-queue";
import type { SettingsService } from "../settings";

/** Open Library asks for no more than one request a second. */
const SPACING_MS = 1100;

/** The name Cevarr gives itself, with the contact the admin chose to add. */
export function bookSourceUserAgent(version: string, contact: string): string {
  // Headers take plain characters only, and a bracket would end the comment early.
  const comment = contact.replaceAll(/[^ -~]|[()\\]/gu, "").trim();
  return comment === "" ? `Cevarr/${version}` : `Cevarr/${version} ( ${comment} )`;
}

function createQueue(): RequestQueue {
  return createRequestQueue({
    spacingMs: SPACING_MS,
    now: () => performance.now(),
    sleep: async (ms) => {
      await Bun.sleep(ms);
    },
  });
}

export interface BookSources {
  readonly openLibrary: OpenLibraryClient;
  readonly inventaire: InventaireClient;
}

export function createBookSources(options: {
  readonly settings: SettingsService;
  readonly version: string;
}): BookSources {
  const { settings, version } = options;
  const userAgent = (): string =>
    bookSourceUserAgent(version, readCoreSettings(settings).openLibraryContact);
  return {
    openLibrary: createOpenLibraryClient({ userAgent, queue: createQueue() }),
    inventaire: createInventaireClient({ userAgent, queue: createQueue() }),
  };
}
