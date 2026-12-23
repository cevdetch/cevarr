import type { Logger } from "../../core/logging";
import { createSourceHttp, MAX_REDIRECTS, readLimited } from "./http";
import {
  type ProviderState,
  type SubtitleDownload,
  type SubtitleProvider,
  SubtitleProviderError,
  type SubtitleSearchRequest,
} from "./provider";
import type { SubtitleCandidate } from "./types";

const PROVIDER = "gestdown";
const NAME = "Gestdown";
const BASE_URL = "https://api.gestdown.info";
const BLOCKED_PARK_MS = 6 * 60 * 60 * 1000;
const SHOW_LIFETIME_MS = 24 * 60 * 60 * 1000;
const MAX_SHOWS = 500;
const SUBTITLE_ID = /^[\w-]+$/u;

/** The names the service knows each language by. */
const LANGUAGES: Readonly<Record<string, readonly string[]>> = {
  ar: ["Arabic"],
  az: ["Azerbaijani"],
  bg: ["Bulgarian"],
  bn: ["Bengali"],
  bs: ["Bosnian"],
  ca: ["Català"],
  cs: ["Czech"],
  da: ["Danish"],
  de: ["German"],
  el: ["Greek"],
  en: ["English"],
  es: ["Spanish", "Spanish (Spain)", "Spanish (Latin America)"],
  eu: ["Euskera"],
  fa: ["Persian"],
  fi: ["Finnish"],
  fr: ["French", "French (Canadian)"],
  gl: ["Galego"],
  he: ["Hebrew"],
  hr: ["Croatian"],
  hu: ["Hungarian"],
  hy: ["Armenian"],
  id: ["Indonesian"],
  it: ["Italian"],
  ja: ["Japanese"],
  ko: ["Korean"],
  mk: ["Macedonian"],
  ms: ["Malay"],
  nl: ["Dutch"],
  no: ["Norwegian"],
  pl: ["Polish"],
  "pt-br": ["Portuguese (Brazilian)"],
  "pt-pt": ["Portuguese"],
  ro: ["Romanian"],
  ru: ["Russian"],
  sk: ["Slovak"],
  sl: ["Slovenian"],
  sq: ["Albanian"],
  sr: ["Serbian (Latin)", "Serbian (Cyrillic)"],
  sv: ["Swedish"],
  th: ["Thai"],
  tr: ["Turkish"],
  uk: ["Ukrainian"],
  vi: ["Vietnamese"],
  "zh-cn": ["Chinese (Simplified)"],
  "zh-tw": ["Chinese (Traditional)"],
};

export interface GestdownClientOptions {
  readonly enabled: () => boolean;
  readonly version: string;
  readonly logger: Logger;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly fetch?: typeof globalThis.fetch;
  readonly baseUrl?: string;
  readonly resolveHost?: (hostname: string) => Promise<readonly string[]>;
  readonly allowLoopbackDownloads?: boolean;
}

interface Shows {
  readonly ids: readonly string[];
  readonly until: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Puts the hyphen of a release name between a source and the group run into it. */
function releaseName(version: string): string {
  return version
    .trim()
    .replace(/blueray/iu, "BluRay")
    .replace(
      /^(?<source>blu-?ray|web-?dl|web-?rip|web|hdtv|dvd-?rip|bd-?rip|br-?rip)[ ._]?(?!(?:rip|dl|hd|remux|proper|repack|\d{3,4}[pi]|[xh]26[45])\b)(?<group>[a-z0-9]+)$/iu,
      "$<source>-$<group>",
    );
}

function parseCandidate(
  record: unknown,
  language: string,
  episode: { readonly season: number; readonly episode: number },
): SubtitleCandidate | null {
  if (!isObject(record) || record.completed !== true) {
    return null;
  }
  const { subtitleId, version, downloadCount } = record;
  if (typeof subtitleId !== "string" || !SUBTITLE_ID.test(subtitleId)) {
    return null;
  }
  const releaseNames = (typeof version === "string" ? version : "")
    .split(",")
    .map((entry) => releaseName(entry))
    .filter((entry) => entry !== "");
  return {
    provider: PROVIDER,
    fileId: subtitleId,
    language,
    forced: false,
    hearingImpaired: record.hearingImpaired === true,
    aiTranslated: false,
    machineTranslated: false,
    fileCount: 1,
    season: episode.season,
    episode: episode.episode,
    releaseName: releaseNames[0] ?? "",
    releaseNames,
    hashMatch: false,
    downloadCount: typeof downloadCount === "number" ? downloadCount : 0,
    url: null,
  };
}

// eslint-disable-next-line eslint/max-lines-per-function -- the requests share the client state
export function createGestdownClient(options: GestdownClientOptions): SubtitleProvider {
  const now = options.now ?? Date.now;
  const baseUrl = options.baseUrl ?? BASE_URL;
  const http = createSourceHttp({ ...options, name: NAME });
  const shows = new Map<number, Shows>();

  /** A 403 or a challenge is not worked around: the source is left alone. */
  function refusal(response: Response): SubtitleProviderError | null {
    // A challenge page can also come as a plain web page with a success status.
    const challenged =
      response.headers.get("cf-mitigated") === "challenge" ||
      (response.ok && response.headers.get("content-type")?.startsWith("text/html") === true);
    if (response.status === 403 || challenged) {
      return http.pause({
        kind: "blocked",
        reason: `${NAME} refused the request (${response.status})`,
        until: now() + BLOCKED_PARK_MS,
      });
    }
    // Answered for one show while it is being refreshed.
    return response.status === 423
      ? new SubtitleProviderError("badResponse", `${NAME} is still refreshing this show`)
      : null;
  }

  function failure(response: Response): SubtitleProviderError {
    if (response.status === 429) {
      return http.rateLimited(response);
    }
    if (response.status >= 500) {
      return http.unavailable(`${NAME} is not available (${response.status})`);
    }
    options.logger.warn("subtitle provider request failed", { status: response.status });
    return new SubtitleProviderError(
      "badResponse",
      `${NAME} refused the request (${response.status})`,
    );
  }

  /** The JSON answer; null when the service has nothing under this address. */
  async function get(path: string): Promise<Record<string, unknown> | null> {
    let url = new URL(`${baseUrl}${path}`);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      // eslint-disable-next-line eslint/no-await-in-loop -- each redirect depends on the answer before it
      const response = await http.send(url, {
        headers: { "User-Agent": http.userAgent, Accept: "application/json" },
      });
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location !== null) {
        const next = URL.parse(location, url.href);
        if (next?.origin !== url.origin) {
          break;
        }
        url = next;
        continue;
      }
      const refused = refusal(response);
      if (refused !== null) {
        throw refused;
      }
      if (response.status === 404) {
        return null;
      }
      if (!response.ok) {
        throw failure(response);
      }
      let payload: unknown = null;
      try {
        // eslint-disable-next-line eslint/no-await-in-loop -- the last pass of the loop
        const bytes = await readLimited(response);
        payload = JSON.parse(new TextDecoder().decode(bytes ?? new Uint8Array()));
      } catch {
        // Broken off, over the limit or not JSON: reported below.
      }
      if (!isObject(payload)) {
        throw new SubtitleProviderError("badResponse", `${NAME} sent an unreadable answer`);
      }
      return payload;
    }
    throw new SubtitleProviderError("badResponse", `${NAME} redirected the request`);
  }

  async function showIds(tvdbId: number): Promise<readonly string[]> {
    const known = shows.get(tvdbId);
    if (known !== undefined && known.until > now()) {
      return known.ids;
    }
    const payload = await get(`/shows/external/tvdb/${tvdbId}`);
    const list = Array.isArray(payload?.shows) ? payload.shows : [];
    const ids = list.flatMap((show: unknown) =>
      isObject(show) && show.tvDbId === tvdbId && typeof show.id === "string" ? [show.id] : [],
    );
    shows.delete(tvdbId);
    shows.set(tvdbId, { ids, until: now() + SHOW_LIFETIME_MS });
    if (shows.size > MAX_SHOWS) {
      shows.delete(shows.keys().next().value ?? tvdbId);
    }
    return ids;
  }

  async function search(request: SubtitleSearchRequest): Promise<SubtitleCandidate[] | null> {
    const { episode, tvdbId = null } = request;
    const wanted = request.languages
      .map((language) => language.toLowerCase())
      .flatMap((language) => (LANGUAGES[language] ?? []).map((name) => ({ language, name })));
    if (episode === null || tvdbId === null || wanted.length === 0) {
      return null;
    }
    const candidates: SubtitleCandidate[] = [];
    for (const show of await showIds(tvdbId)) {
      for (const { language, name } of wanted) {
        const where = [show, episode.season, episode.episode, name]
          .map((part) => encodeURIComponent(part))
          .join("/");
        // eslint-disable-next-line eslint/no-await-in-loop -- requests to one source go one at a time
        const payload = await get(`/subtitles/get/${where}`);
        const records = payload === null ? [] : payload.matchingSubtitles;
        if (!Array.isArray(records)) {
          throw new SubtitleProviderError("badResponse", `${NAME} sent no search results`);
        }
        for (const record of records) {
          const candidate = parseCandidate(record, language, episode);
          if (candidate !== null) {
            candidates.push(candidate);
          }
        }
      }
    }
    return candidates;
  }

  async function download(fileId: string, sending?: () => void): Promise<SubtitleDownload> {
    if (!SUBTITLE_ID.test(fileId)) {
      throw new SubtitleProviderError("notFound", `Not a ${NAME} subtitle id`);
    }
    const park = http.linkPark();
    if (park !== null) {
      throw new SubtitleProviderError(park.kind, park.reason);
    }
    const bytes = await http.fetchFile(`${baseUrl}/subtitles/download/${fileId}`, {
      sending,
      inspect: refusal,
    });
    return { bytes, remaining: null, resetAt: null };
  }

  function state(): ProviderState {
    const park = http.requestPark() ?? http.linkPark();
    return park === null
      ? { status: "ready", remaining: null }
      : { status: "parked", ...park, remaining: null };
  }

  return { id: PROVIDER, name: NAME, enabled: options.enabled, state, search, download };
}
